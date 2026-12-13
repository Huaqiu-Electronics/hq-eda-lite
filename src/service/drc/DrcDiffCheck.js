/**
 * @file DrcDiffCheck.js
 * @brief JS 版「异网络导体间距」DRC（Different net clearance），对齐 PCB_V5
 *        Services/PCB/Service/src/service/DrcDiffCheck.cpp + DrcDiffLoad.cpp。
 *
 * 流程与 V5 一致：
 *   1. 读取 Track / Via / Pin / Copper 四类导体（含网络、层跨度、规则对象类型、精确铜区形状）；
 *   2. R-tree 的替代：按 minX 排序的扫描线 + AABB 外扩「全局最大间距」取邻域；
 *   3. 仅检查双方均有网络且网络不同、且存在公共导体层（含 Conductor1 = 0）的对象对；
 *   4. 间距规则：同差分对走线 → 对内 Gap（mingap 优先，否则 defaultgap）；
 *      否则 ObjectRuleService.getRuleSpaceOfConductors；仍无则回退 0.2 mm；
 *   5. 精确几何最小距离；实际值与规则值按 4 位小数取整后比较，相等不报；
 *   6. 等级 High / Medium / Low 取自 DrcSettings 阈值（10 / 5 / 0）。
 *
 * 与 V5 的差异（本工程数据库没有对应表/索引）：
 *   - 无 rule_area 表：不解析 Rule Area 局部规则；
 *   - 无 object_rtree / object_catalog：引脚焊盘由 pinGeometry 求真实形状（含旋转、镜像、自由焊盘轮廓），
 *     网络取 trace_path → 走线 JSON 回退；
 *   - 铺铜只读取当前有效（ACTUAL）填充结果；尚无填充结果的铺铜直接跳过，不以索引矩形兜底。
 *
 * 用法：
 *   const { runDrcDiffNet } = require("./drc/DrcDiffCheck");
 *   const result = runDrcDiffNet(db);   // db: node:sqlite DatabaseSync（工程草稿连接，只读使用）
 *   result.rows  // DrcCheckReportRow[]
 */

"use strict";

const { ConstraintsService } = require("../ConstraintsService");
const { DesignRuleService, DesignRuleObjectType } = require("../DesignRuleService");
const { ObjectService } = require("../ObjectService");
const { ObjectRuleService } = require("../ObjectRuleService");
const { pinGeometry } = require("../../board/pinGeometry");
const { shapeDistance, arcPoints, arcThroughPoints, shapeBox } = require("./drcGeometry");

const DBU_PER_MM = 1000000;
const TYPE_NAME = "Different net clearance";
const MAX_PAIRS = 50000000;
const MAX_ISSUES = 200000;

/** 与 V5 DrcSettings 默认等级阈值一致。 */
const DEFAULT_SETTINGS = Object.freeze({ highLevel: 10, mediumLevel: 5, lowLevel: 0 });

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

/** @param {import("node:sqlite").DatabaseSync} db @param {string} name */
function hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

/** 读出所有行；失败（表不存在等）返回空数组。 */
function safeAll(db, sql, params = []) {
  try {
    return db.prepare(sql).all(...params);
  } catch {
    return [];
  }
}

function num(v, fallback = 0) {
  if (v == null || v === "") return fallback;
  const n = typeof v === "bigint" ? Number(v) : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function round4(mm) {
  return Math.round(mm * 10000) / 10000;
}

/** 数据库行适配成 pinGeometry 需要的 `{ rows(name) }`（全部单元格转字符串，与 .hqpcbx 一致）。 */
function dbProject(db) {
  const cache = new Map();
  return {
    rows(name) {
      if (cache.has(name)) return cache.get(name);
      let rows = [];
      try {
        const st = db.prepare(`SELECT * FROM ${name}`);
        st.setReadBigInts(true);
        rows = st.all().map((r) => {
          const o = {};
          for (const [k, v] of Object.entries(r)) o[k] = v == null ? "" : v instanceof Uint8Array ? "" : String(v);
          return o;
        });
      } catch {
        rows = [];
      }
      cache.set(name, rows);
      return rows;
    },
  };
}

/* ------------------------------------------------------------------ */
/* 形状构造                                                            */
/* ------------------------------------------------------------------ */

function capShape(ax, ay, bx, by, r) {
  return { parts: [{ t: "cap", ax, ay, bx, by, r }] };
}

function polyShape(rings, holes = []) {
  return { parts: [{ t: "poly", rings, holes }] };
}

/** 走线段 → 胶囊并集（直线 1 个；圆弧采样成折线）。无效返回 null。 */
function trackShape(seg) {
  const width = num(seg.width_mm);
  if (!(width > 0)) return null;
  const x1 = num(seg.x1_mm);
  const y1 = num(seg.y1_mm);
  const x2 = num(seg.x2_mm);
  const y2 = num(seg.y2_mm);
  if (x1 === x2 && y1 === y2) return null;
  const half = width / 2;
  if (num(seg.segment_type) === 2 && num(seg.radius_mm) > 0) {
    // 走线圆弧：cx_mm/cy_mm 是圆弧中间点（不是圆心），三点定弧。
    const pts = arcThroughPoints(x1, y1, num(seg.cx_mm), num(seg.cy_mm), x2, y2);
    const parts = [];
    for (let i = 0; i + 1 < pts.length; i++) {
      parts.push({ t: "cap", ax: pts[i].x, ay: pts[i].y, bx: pts[i + 1].x, by: pts[i + 1].y, r: half });
    }
    return { parts };
  }
  return capShape(x1, y1, x2, y2, half);
}

/** 焊盘局部坐标 → 世界坐标（与 pinGeometry 轮廓变换一致：x 先镜像再旋转）。 */
function padTransform(p) {
  const theta = (num(p.angle) * Math.PI) / 180;
  const cos = Math.cos(theta);
  const sin = Math.sin(theta);
  const sign = p.mirrored ? -1 : 1;
  const cx = num(p.x);
  const cy = num(p.y);
  return (lx, ly) => ({ x: cx + sign * lx * cos - ly * sin, y: cy + sign * lx * sin + ly * cos });
}

/** 焊盘 → 形状；尺寸无效返回 null。 */
function padShape(p) {
  const tf = padTransform(p);
  if (Array.isArray(p.outline) && p.outline.length >= 3) {
    return polyShape([p.outline.map((pt) => ({ x: pt.x, y: pt.y }))]);
  }
  if (Array.isArray(p.customPts) && p.customPts.length >= 3) {
    return polyShape([p.customPts.map((pt) => tf(pt.x, pt.y))]);
  }
  const w = num(p.w);
  const h = num(p.h);
  if (!(w > 0) || !(h > 0)) return null;
  const shape = String(p.shape || "rect");
  const cx = num(p.x);
  const cy = num(p.y);
  if (shape === "circle" && Math.abs(w - h) < 1) return capShape(cx, cy, cx, cy, Math.max(w, h) / 2);
  if (shape === "circle" || shape === "ellipse") {
    const ring = [];
    for (let i = 0; i < 48; i++) {
      const a = (i / 48) * Math.PI * 2;
      ring.push(tf((w / 2) * Math.cos(a), (h / 2) * Math.sin(a)));
    }
    return polyShape([ring]);
  }
  if (shape === "oval") {
    // 长圆（stadium）：沿长轴一条中心线 + 半短边半径。
    if (Math.abs(w - h) < 1) return capShape(cx, cy, cx, cy, Math.max(w, h) / 2);
    if (w > h) {
      const a = tf(-(w - h) / 2, 0);
      const b = tf((w - h) / 2, 0);
      return capShape(a.x, a.y, b.x, b.y, h / 2);
    }
    const a = tf(0, -(h - w) / 2);
    const b = tf(0, (h - w) / 2);
    return capShape(a.x, a.y, b.x, b.y, w / 2);
  }
  if (shape === "rounded_rectangle" || shape === "roundrect") {
    const r = Math.max(0, Math.min(num(p.radius), w / 2, h / 2));
    if (r > 0) {
      const ring = [];
      const corners = [
        [w / 2 - r, h / 2 - r, 0],
        [-(w / 2 - r), h / 2 - r, Math.PI / 2],
        [-(w / 2 - r), -(h / 2 - r), Math.PI],
        [w / 2 - r, -(h / 2 - r), (Math.PI * 3) / 2],
      ];
      for (const [ox, oy, a0] of corners) {
        for (let i = 0; i <= 8; i++) {
          const a = a0 + (i / 8) * (Math.PI / 2);
          ring.push(tf(ox + r * Math.cos(a), oy + r * Math.sin(a)));
        }
      }
      return polyShape([ring]);
    }
  }
  // rect / square / 未知：矩形四角。
  return polyShape([[tf(-w / 2, -h / 2), tf(w / 2, -h / 2), tf(w / 2, h / 2), tf(-w / 2, h / 2)]]);
}

/** 铜区轮廓段 → 点环（圆弧密化）。 */
function segmentsToRing(segments) {
  const ring = [];
  for (const s of segments) {
    const st = num(s.segmentType ?? s.segment_type, 1);
    const x1 = num(s.x1);
    const y1 = num(s.y1);
    if (st !== 1 && num(s.radius) > 0) {
      const pts = arcPoints(x1, y1, num(s.x2), num(s.y2), num(s.cx), num(s.cy), !!num(s.clockwise));
      for (let i = 0; i < pts.length - 1; i++) ring.push(pts[i]);
    } else {
      ring.push({ x: x1, y: y1 });
    }
  }
  return ring.length >= 3 ? ring : null;
}

/* ------------------------------------------------------------------ */
/* 导体装载                                                            */
/* ------------------------------------------------------------------ */

function finishItem(item) {
  const b = shapeBox(item.shape);
  item.minX = b.minX;
  item.minY = b.minY;
  item.maxX = b.maxX;
  item.maxY = b.maxY;
  return item;
}

/** 网络 / 层名查找表。 */
function loadNames(db) {
  const nets = new Map();
  for (const r of safeAll(db, "SELECT id, netname FROM constraint_net")) nets.set(num(r.id), String(r.netname ?? ""));
  const layers = new Map();
  for (const r of safeAll(db, "SELECT layer_id, logical_layer_name, cad_layer_name FROM layer")) {
    layers.set(num(r.layer_id), String(r.logical_layer_name || r.cad_layer_name || ""));
  }
  return { nets, layers };
}

/** 走线：网络 = trace_path.net_id(>0) → raw_geom_json.netId。 */
function loadTracks(db, names, items) {
  // object_node 对象 → 父对象；trace_path 对象 → net_id。
  const nodeOfObject = new Map();
  const objectOfNode = new Map();
  for (const n of safeAll(db, "SELECT CAST(id AS TEXT) id, CAST(object_id AS TEXT) object_id, CAST(parent_node_id AS TEXT) parent_node_id FROM object_node")) {
    objectOfNode.set(n.id, n.object_id);
    nodeOfObject.set(n.object_id, n.parent_node_id);
  }
  const pathNet = new Map();
  for (const p of safeAll(db, "SELECT CAST(id AS TEXT) id, net_id FROM trace_path")) pathNet.set(p.id, num(p.net_id));

  const rows = safeAll(
    db,
    "SELECT CAST(id AS TEXT) AS oid, layer_id, segment_type, x1_mm, y1_mm, x2_mm, y2_mm, width_mm, cx_mm, cy_mm, radius_mm, clockwise, raw_geom_json FROM trace_segment WHERE COALESCE(width_mm,0) > 0",
  );
  for (const seg of rows) {
    const shape = trackShape(seg);
    if (!shape) continue;
    let netId = 0;
    const parentNode = nodeOfObject.get(seg.oid);
    const pathObject = parentNode ? objectOfNode.get(parentNode) : undefined;
    const pn = pathObject ? pathNet.get(pathObject) : 0;
    if (pn > 0) netId = pn;
    let jsonNet = "";
    if (!netId && seg.raw_geom_json) {
      try {
        const j = JSON.parse(seg.raw_geom_json);
        netId = num(j?.netId);
        jsonNet = String(j?.net ?? "");
      } catch {
        /* 非法 JSON：视为未联网，几何仍参与其它对象的检查 */
      }
    }
    const layer = num(seg.layer_id);
    items.push(
      finishItem({
        objectId: seg.oid,
        netId,
        netName: names.nets.get(netId) ?? jsonNet,
        layerFrom: layer,
        layerTo: layer,
        layerName: names.layers.get(layer) ?? "",
        ruleType: DesignRuleObjectType.eTrack,
        objectType: "Track",
        refDes: "",
        shape,
      }),
    );
  }
}

/** 过孔：铜盘外径取 bbox 较大边（无 bbox 时 0.3 mm）。 */
function loadVias(db, names, items) {
  const rows = safeAll(
    db,
    "SELECT CAST(id AS TEXT) AS oid, net_id, layer_from_id, layer_to_id, bbox_min_x, bbox_min_y, bbox_max_x, bbox_max_y, x_mm, y_mm, " +
      "COALESCE(is_blind_buried,0) AS bb, COALESCE(is_test_point,0) AS tp, COALESCE(ismicro,0) AS micro, COALESCE(via_name,'') AS via_name " +
      "FROM via WHERE COALESCE(is_mechanical,0)=0 AND (COALESCE(layer_from_id,0)!=0 OR COALESCE(layer_to_id,0)!=0)",
  );
  for (const v of rows) {
    let from = num(v.layer_from_id);
    let to = num(v.layer_to_id);
    if (from > to) [from, to] = [to, from];
    const w = Math.abs(num(v.bbox_max_x) - num(v.bbox_min_x));
    const h = Math.abs(num(v.bbox_max_y) - num(v.bbox_min_y));
    const hasBox = num(v.bbox_min_x) !== 0 || num(v.bbox_min_y) !== 0 || num(v.bbox_max_x) !== 0 || num(v.bbox_max_y) !== 0;
    const diameter = hasBox ? Math.max(w, h) : 300000;
    const radius = Math.max(1, diameter / 2);
    let ruleType = DesignRuleObjectType.eThroughVia;
    let objectType = "Through Via";
    if (num(v.bb)) {
      ruleType = DesignRuleObjectType.eBBVia;
      objectType = "BB Via";
    } else if (num(v.tp)) {
      ruleType = DesignRuleObjectType.eTestVia;
      objectType = "Test Via";
    } else if (num(v.micro) || /micro/i.test(String(v.via_name))) {
      ruleType = DesignRuleObjectType.eMicroVia;
      objectType = "Micro Via";
    }
    const netId = num(v.net_id);
    const fromName = names.layers.get(from) ?? "";
    const toName = names.layers.get(to) ?? "";
    items.push(
      finishItem({
        objectId: v.oid,
        netId,
        netName: names.nets.get(netId) ?? "",
        layerFrom: from,
        layerTo: to,
        layerName: fromName === toName || !toName ? fromName : `${fromName}-${toName}`,
        ruleType,
        objectType,
        refDes: "",
        shape: capShape(num(v.x_mm), num(v.y_mm), num(v.x_mm), num(v.y_mm), radius),
      }),
    );
  }
}

/** 引脚：按焊盘真实几何（每层一块）。 */
function loadPins(db, names, items) {
  if (!hasTable(db, "component_pin")) return;
  const project = dbProject(db);
  const pins = pinGeometry(project);
  const conductor = new Set(
    project
      .rows("layer")
      .filter((r) => Number(r.is_conductor))
      .map((r) => String(r.layer_id || "0")),
  );
  for (const pin of project.rows("component_pin")) {
    if (Number(pin.is_mechanical) === 1) continue;
    const owner = pins.owners.get(pin.id);
    if (owner && Number(owner.placed_flag) === 0) continue;
    let projected;
    try {
      projected = pins.projectPin(pin);
    } catch {
      continue;
    }
    const def = projected.def;
    if (Number(def?.is_mechanical) === 1) continue;
    const netId = num(pin.net_id);
    const testPoint = Number(pin.is_test_point) === 1;
    const smd = num(def?.padstack_object_type) === 1;
    const ruleType = testPoint ? DesignRuleObjectType.eTestPin : smd ? DesignRuleObjectType.eSmdPin : DesignRuleObjectType.eThroughPin;
    const objectType = testPoint ? "Test Pin" : smd ? "SMD Pin" : "Through Pin";
    for (const p of projected.pads) {
      const layerKey = String(p.layer === "" || p.layer == null ? "0" : p.layer);
      if (conductor.size && !conductor.has(layerKey)) continue;
      const shape = padShape(p);
      if (!shape) continue;
      const layer = num(layerKey);
      items.push(
        finishItem({
          objectId: pin.id,
          netId,
          netName: names.nets.get(netId) ?? "",
          layerFrom: layer,
          layerTo: layer,
          layerName: names.layers.get(layer) ?? "",
          ruleType,
          objectType,
          refDes: String(owner?.refdes ?? ""),
          shape,
        }),
      );
    }
  }
}

/** 铺铜：当前有效结果的全部外环与孔。 */
function loadCopper(db, names, items) {
  if (!hasTable(db, "copper_pour")) return;
  const objects = new ObjectService(db);
  for (const pour of safeAll(db, "SELECT CAST(id AS TEXT) AS oid, net_id, layer_id FROM copper_pour")) {
    let regions;
    try {
      regions = objects.getPtOfCopperId(pour.oid, db);
    } catch {
      continue;
    }
    // 每个独立区域（外环 + 其孔）一个部件，孤岛落在别的区域孔内时仍按铜面处理。
    const parts = [];
    for (const region of regions || []) {
      const outer = segmentsToRing(region.vecOutlines || []);
      if (!outer) continue;
      const holes = [];
      for (const h of region.vecHoles || []) {
        const ring = segmentsToRing(h);
        if (ring) holes.push(ring);
      }
      parts.push({ t: "poly", rings: [outer], holes });
    }
    if (!parts.length) continue;
    const netId = num(pour.net_id);
    const layer = num(pour.layer_id);
    items.push(
      finishItem({
        objectId: pour.oid,
        netId,
        netName: names.nets.get(netId) ?? "",
        layerFrom: layer,
        layerTo: layer,
        layerName: names.layers.get(layer) ?? "",
        ruleType: DesignRuleObjectType.eCopper,
        objectType: "Copper",
        refDes: "",
        shape: { parts },
      }),
    );
  }
}

/* ------------------------------------------------------------------ */
/* 规则                                                                */
/* ------------------------------------------------------------------ */

/** 同差分对走线的对内 Gap（mm）；不适用返回 -1。 */
function diffPairGapMm(db, net1, net2, layer) {
  if (net1 <= 0 || net2 <= 0 || net1 === net2 || layer < 0) return -1;
  try {
    const pair = db
      .prepare(
        "SELECT a.diffpair AS name FROM constraint_net a INNER JOIN constraint_net b ON b.id=? AND a.diffpair=b.diffpair WHERE a.id=? AND a.diffpair<>'' LIMIT 1",
      )
      .get(net2, net1);
    const dpName = String(pair?.name ?? "").trim();
    if (!dpName) return -1;
    let ruleName = "";
    const bound = db.prepare("SELECT trim(difftrackwidthrule) AS rule FROM constraint_diff_pair WHERE name=? LIMIT 1").get(dpName);
    if (bound) ruleName = String(bound.rule ?? "").trim();
    if (!ruleName) {
      const any = db
        .prepare("SELECT widthrulename AS rule FROM designrule_diff_track_width WHERE length(trim(widthrulename))>0 LIMIT 1")
        .get();
      ruleName = String(any?.rule ?? "").trim();
    }
    if (!ruleName) return -1;
    const gap = db.prepare("SELECT mingap, defaultgap FROM designrule_diff_track_width WHERE widthrulename=? AND layer=? LIMIT 1").get(ruleName, layer);
    if (!gap) return -1;
    const minGap = num(gap.mingap);
    const defGap = num(gap.defaultgap);
    if (minGap > 0) return minGap;
    if (defGap > 0) return defGap;
  } catch {
    /* 缺表按不适用处理 */
  }
  return -1;
}

/** 全局最大间距（mm），用于邻域扩框。 */
function maxSpacingMm(db, fallbackMm) {
  let max = fallbackMm > 0 ? fallbackMm : 0.2;
  const take = (v) => {
    const n = num(v, NaN);
    if (Number.isFinite(n) && n > max) max = n;
  };
  const sp = safeAll(db, "SELECT MAX(space) AS m FROM designrule_space WHERE space>=0")[0];
  if (sp) take(sp.m);
  const gp = safeAll(db, "SELECT MAX(mingap) AS a, MAX(defaultgap) AS b FROM designrule_diff_track_width")[0];
  if (gp) {
    take(gp.a);
    take(gp.b);
  }
  return max;
}

function levelText(settings, actualMm, ruleMm) {
  const ratio = ruleMm > 1e-12 ? ((ruleMm - actualMm) / ruleMm) * 10 : 10;
  if (ratio >= settings.highLevel) return "High";
  if (ratio >= settings.mediumLevel) return "Medium";
  if (ratio >= settings.lowLevel) return "Low";
  return "";
}

/** 两对象共同覆盖的最低导体层；无交集 -1。 */
function sharedLayer(a, b) {
  const lo = Math.max(Math.min(a.layerFrom, a.layerTo), Math.min(b.layerFrom, b.layerTo));
  const hi = Math.min(Math.max(a.layerFrom, a.layerTo), Math.max(b.layerFrom, b.layerTo));
  return lo <= hi ? lo : -1;
}

/* ------------------------------------------------------------------ */
/* 检查入口                                                            */
/* ------------------------------------------------------------------ */

/**
 * 执行异网导体间距检查。
 *
 * @param {import("node:sqlite").DatabaseSync} db 工程数据库（只读使用）
 * @param {{ fallbackMm?: number, settings?: Partial<typeof DEFAULT_SETTINGS>, maxIssues?: number }} [options]
 * @returns {{
 *   ok: true, type: string, rows: object[], conductors: number, pairs: number, truncated: boolean,
 *   maxSpaceMm: number, elapsedMs: number
 * }}
 */
function runDrcDiffNet(db, options = {}) {
  const started = Date.now();
  const settings = { ...DEFAULT_SETTINGS, ...(options.settings || {}) };
  const fallbackMm = options.fallbackMm > 0 ? options.fallbackMm : 0.2;
  const maxIssues = options.maxIssues > 0 ? options.maxIssues : MAX_ISSUES;

  const names = loadNames(db);
  /** @type {any[]} */
  const items = [];
  loadTracks(db, names, items);
  loadVias(db, names, items);
  loadPins(db, names, items);
  loadCopper(db, names, items);

  const constraints = new ConstraintsService(db);
  const rules = new ObjectRuleService({
    db,
    constraintsService: constraints,
    designRuleService: new DesignRuleService(db),
    objectService: new ObjectService(db),
  });

  const maxSpaceMm = maxSpacingMm(db, fallbackMm);
  const maxSpaceDbu = maxSpaceMm * DBU_PER_MM;

  // 扫描线：按 minX 排序，仅向后看，保证每对只处理一次。
  items.sort((a, b) => a.minX - b.minX);

  const ruleCache = new Map();
  const gapCache = new Map();
  const ruleOf = (a, b, layer) => {
    const key = `${Math.min(a.ruleType, b.ruleType)}|${Math.max(a.ruleType, b.ruleType)}|${Math.min(a.netId, b.netId)}|${Math.max(a.netId, b.netId)}|${layer}`;
    if (ruleCache.has(key)) return ruleCache.get(key);
    let rule = 0;
    if (a.ruleType === DesignRuleObjectType.eTrack && b.ruleType === DesignRuleObjectType.eTrack) {
      const gkey = `${Math.min(a.netId, b.netId)}|${Math.max(a.netId, b.netId)}|${layer}`;
      let gap = gapCache.get(gkey);
      if (gap === undefined) {
        gap = diffPairGapMm(db, a.netId, b.netId, layer);
        gapCache.set(gkey, gap);
      }
      if (gap > 0) rule = gap;
    }
    if (!(rule > 0)) {
      try {
        const r = rules.getRuleSpaceOfConductors(a.ruleType, a.netId, layer, b.ruleType, b.netId, layer, db);
        if (r && r.space > 0) rule = r.space;
      } catch {
        /* 规则读取失败走回退 */
      }
    }
    if (!(rule > 0)) rule = fallbackMm;
    ruleCache.set(key, rule);
    return rule;
  };

  /** @type {Map<string, any>} 同一对象对只保留最低公共层（V5 每对仅一行）。 */
  const found = new Map();
  let pairs = 0;
  let truncated = false;
  outer: for (let i = 0; i < items.length; i++) {
    const a = items[i];
    if (a.netId <= 0) continue;
    for (let j = i + 1; j < items.length; j++) {
      const b = items[j];
      if (b.minX > a.maxX + maxSpaceDbu) break;
      if (b.netId <= 0 || a.netId === b.netId) continue;
      if (b.minY > a.maxY + maxSpaceDbu || b.maxY < a.minY - maxSpaceDbu) continue;
      const layer = sharedLayer(a, b);
      if (layer < 0) continue;
      const ruleMm = ruleOf(a, b, layer);
      const ruleDbu = ruleMm * DBU_PER_MM;
      if (a.maxX + ruleDbu < b.minX || b.maxX + ruleDbu < a.minX || a.maxY + ruleDbu < b.minY || b.maxY + ruleDbu < a.minY) continue;
      if (++pairs > MAX_PAIRS) {
        truncated = true;
        break outer;
      }
      const gap = shapeDistance(a.shape, b.shape, ruleDbu);
      if (!gap.ok) continue;
      const actualMm = gap.d / DBU_PER_MM;
      if (round4(actualMm) + 1e-12 >= round4(ruleMm)) continue;

      const pt = (x, y) => `(${(x / DBU_PER_MM).toFixed(4)},${(y / DBU_PER_MM).toFixed(4)})`;
      const first = a;
      const second = b;
      const row = {
        type: TYPE_NAME,
        object: `${first.objectType}:${first.objectId} / ${second.objectType}:${second.objectId}`,
        netA: first.netName,
        netB: second.netName,
        refDesA: first.refDes || "",
        refDesB: second.refDes || "",
        layer: first.layerName || second.layerName,
        actualValue: actualMm.toFixed(4),
        level: levelText(settings, actualMm, ruleMm),
        ruleValue: ruleMm.toFixed(4),
        coordinate: `${pt(gap.ax, gap.ay)}-${pt(gap.bx, gap.by)}`,
        status: "Unmodified",
        objectIdA: first.objectId,
        objectIdB: second.objectId,
        objectTypeA: first.objectType,
        objectTypeB: second.objectType,
        layerId: layer,
        pointA: pt(gap.ax, gap.ay),
        pointB: pt(gap.bx, gap.by),
        // 画布标记使用的毫米坐标（与场景坐标系一致）。
        ax: gap.ax / DBU_PER_MM,
        ay: gap.ay / DBU_PER_MM,
        bx: gap.bx / DBU_PER_MM,
        by: gap.by / DBU_PER_MM,
      };
      const key = `${first.objectType}:${first.objectId}|${second.objectType}:${second.objectId}`;
      const prev = found.get(key);
      if (!prev || row.layerId < prev.layerId) found.set(key, row);
      if (found.size >= maxIssues) {
        truncated = true;
        break outer;
      }
    }
  }

  const rows = [...found.values()];
  return {
    ok: true,
    type: TYPE_NAME,
    rows,
    conductors: items.length,
    pairs,
    truncated,
    maxSpaceMm,
    elapsedMs: Date.now() - started,
  };
}

module.exports = { runDrcDiffNet, DEFAULT_SETTINGS, TYPE_NAME };
