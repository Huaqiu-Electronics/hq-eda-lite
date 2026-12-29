/**
 * @file DrcDiffCheck.js
 * @brief JS 版导体间距 DRC：Different / Same net clearance。
 *
 * Different net（对齐 V5 DrcDiffCheck）：
 *   Track / Via / Pin / Copper 异网对；RTree 按包络框+最大间距取邻域，几何精算分批多线程。
 *
 * Same net（仅热焊盘处；辐条本身不参与检查）：
 *   仅检查铜皮与「产生热焊盘」的同网焊盘/过孔之间的环带间距，是否满足约束中的同网络间距；
 *   不检查走线-走线等其它同网导体对。剔除辐条区域后量铜皮与焊盘之间的隔离间距（见 DrcThermalGap.js）。
 *
 * 用法：
 *   const { runDrcDiffNet, runDrcSameNet } = require("./drc/DrcDiffCheck");
 *   const result = runDrcDiffNet(db);
 */

"use strict";

const { ConstraintsService } = require("../ConstraintsService");
const { DesignRuleService, DesignRuleObjectType } = require("../DesignRuleService");
const { ObjectService } = require("../ObjectService");
const { ObjectRuleService } = require("../ObjectRuleService");
const { thermalSpacingResolver } = require("../copper/gapRules");
const { pinGeometry } = require("../../board/pinGeometry");
const { arcPoints, arcThroughPoints, shapeBox } = require("./drcGeometry");
const {
  DBU_PER_MM,
  DEFAULT_SETTINGS,
  hasTable,
  safeAll,
  num,
  round4,
  levelText,
  loadNames,
  ConnGraph,
  finishItem: finishWithBox,
} = require("./drcCommon");
const { thermalRuleResolver } = require("./DrcThermalGap");
const { buildRTree, queryNeighbors, pairKey } = require("./drcRtree");
const { runParallelJobs } = require("./drcParallel");

const TYPE_NAME = "Different net clearance";
const SAME_TYPE_NAME = "Same net clearance";
const ClearanceMode = Object.freeze({ DifferentNet: "DifferentNet", SameNet: "SameNet" });
const MAX_PAIRS = 50000000;
const MAX_ISSUES = 200000;

const PIN_RULE_TYPES = new Set([
  DesignRuleObjectType.eSmdPin,
  DesignRuleObjectType.eThroughPin,
  DesignRuleObjectType.eTestPin,
]);
const VIA_RULE_TYPES = new Set([
  DesignRuleObjectType.eThroughVia,
  DesignRuleObjectType.eBBVia,
  DesignRuleObjectType.eMicroVia,
  DesignRuleObjectType.eTestVia,
]);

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

function finishItem(item) {
  return finishWithBox(item, shapeBox);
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
function padTransform(p, clockwise) {
  const theta = (num(p.angle) * (clockwise ? -1 : 1) * Math.PI) / 180;
  const cos = Math.cos(theta);
  const sin = Math.sin(theta);
  const sign = p.mirrored ? -1 : 1;
  const cx = num(p.x);
  const cy = num(p.y);
  return (lx, ly) => ({ x: cx + sign * lx * cos - ly * sin, y: cy + sign * lx * sin + ly * cos });
}

/** 焊盘 → 形状；尺寸无效返回 null。 */
function padShape(p, isKicad) {
  if (Array.isArray(p.outline) && p.outline.length >= 3) {
    return polyShape([p.outline.map((pt) => ({ x: pt.x, y: pt.y }))]);
  }
  if (Array.isArray(p.customPts) && p.customPts.length >= 3) {
    // 自定义轮廓保留原有局部坐标变换，不套用标准焊盘的角度约定。
    const tf = padTransform(p, false);
    return polyShape([p.customPts.map((pt) => tf(pt.x, pt.y))]);
  }
  // KiCad 导入已翻转 Y 和角度。标准焊盘与铺铜及 Gerber 一致，在板坐标中顺时针旋转。
  // FPT 使用编辑器的逆时针角度，世界坐标轮廓在上方直接使用。
  const tf = padTransform(p, isKicad && !p.isFpt);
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
  if (shape === "octagon" || shape === "octagonal") {
    // 与 Gerber 导出一致：先在局部坐标中对四角做等长切角，再旋转到板坐标。
    const hw = w / 2;
    const hh = h / 2;
    const cut = Math.min(hw, hh) / 2;
    const octTf = padTransform(p, !p.isFpt);
    return polyShape([[
      [-hw + cut, -hh],
      [hw - cut, -hh],
      [hw, -hh + cut],
      [hw, hh - cut],
      [hw - cut, hh],
      [-hw + cut, hh],
      [-hw, hh - cut],
      [-hw, -hh + cut],
    ].map(([x, y]) => octTf(x, y))]);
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
      const pts = arcPoints(x1, y1, num(s.x2), num(s.y2), num(s.cx), num(s.cy), num(s.sweepAngleDeg ?? s.sweep_angle_deg) < 0);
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
        connKey: `track:${seg.oid}`,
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
        connKey: `via:${v.oid}`,
        shape: capShape(num(v.x_mm), num(v.y_mm), num(v.x_mm), num(v.y_mm), radius),
        frame: { x: num(v.x_mm), y: num(v.y_mm), angle: 0, w: radius * 2, h: radius * 2, rectangular: false },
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
      const shape = padShape(p, projected.isKicad);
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
          connKey: `pin:${pin.id}`,
          shape,
          // 热焊盘辐条方向的基准，与铺铜引擎一致。
          frame: {
            x: num(p.x),
            y: num(p.y),
            angle: (-num(p.angle) * Math.PI) / 180,
            w: num(p.w),
            h: num(p.h),
            rectangular: ["rect", "square", "oval", "rounded_rectangle"].includes(p.shape),
          },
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
        connKey: `copper:${pour.oid}`,
        shape: { parts },
      }),
    );
  }
}

/** 装载四类导体；供其它 DRC 条目复用。 */
function loadConductors(db) {
  const names = loadNames(db);
  /** @type {any[]} */
  const items = [];
  loadTracks(db, names, items);
  loadVias(db, names, items);
  loadPins(db, names, items);
  loadCopper(db, names, items);
  return { names, items };
}

/* ------------------------------------------------------------------ */
/* 规则                                                                */
/* ------------------------------------------------------------------ */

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

/** 两对象共同覆盖的最低导体层；无交集 -1。 */
function sharedLayer(a, b) {
  const lo = Math.max(Math.min(a.layerFrom, a.layerTo), Math.min(b.layerFrom, b.layerTo));
  const hi = Math.min(Math.max(a.layerFrom, a.layerTo), Math.max(b.layerFrom, b.layerTo));
  return lo <= hi ? lo : -1;
}

/* ------------------------------------------------------------------ */
/* Same net：铜皮热焊盘                                                 */
/* ------------------------------------------------------------------ */

function makeIssueRow(typeName, a, b, layer, actualMm, ruleMm, gap, settings) {
  const pt = (x, y) => `(${(x / DBU_PER_MM).toFixed(4)},${(y / DBU_PER_MM).toFixed(4)})`;
  return {
    type: typeName,
    object: `${a.objectType}:${a.objectId} / ${b.objectType}:${b.objectId}`,
    netA: a.netName,
    netB: b.netName,
    refDesA: a.refDes || "",
    refDesB: b.refDes || "",
    layer: a.layerName || b.layerName,
    actualValue: actualMm.toFixed(4),
    level: levelText(settings, actualMm, ruleMm),
    ruleValue: ruleMm.toFixed(4),
    coordinate: `${pt(gap.ax, gap.ay)}-${pt(gap.bx, gap.by)}`,
    status: "Unmodified",
    objectIdA: a.objectId,
    objectIdB: b.objectId,
    objectTypeA: a.objectType,
    objectTypeB: b.objectType,
    layerId: layer,
    pointA: pt(gap.ax, gap.ay),
    pointB: pt(gap.bx, gap.by),
    ax: gap.ax / DBU_PER_MM,
    ay: gap.ay / DBU_PER_MM,
    bx: gap.bx / DBU_PER_MM,
    by: gap.by / DBU_PER_MM,
  };
}

/* ------------------------------------------------------------------ */
/* 检查入口                                                            */
/* ------------------------------------------------------------------ */

/**
 * 执行导体间距检查（Different / Same net）。
 *
 * @param {import("node:sqlite").DatabaseSync} db 工程数据库（只读使用）
 * @param {{
 *   fallbackMm?: number,
 *   settings?: Partial<typeof DEFAULT_SETTINGS>,
 *   maxIssues?: number,
 *   mode?: typeof ClearanceMode[keyof typeof ClearanceMode],
 *   items?: any[],
 * }} [options]
 */
function runDrcClearance(db, options = {}) {
  const started = Date.now();
  const settings = { ...DEFAULT_SETTINGS, ...(options.settings || {}) };
  const fallbackMm = options.fallbackMm > 0 ? options.fallbackMm : 0.2;
  const maxIssues = options.maxIssues > 0 ? options.maxIssues : MAX_ISSUES;
  const mode = options.mode === ClearanceMode.SameNet ? ClearanceMode.SameNet : ClearanceMode.DifferentNet;
  const typeName = mode === ClearanceMode.SameNet ? SAME_TYPE_NAME : TYPE_NAME;

  const items = Array.isArray(options.items) ? options.items.slice() : loadConductors(db).items;

  const constraints = new ConstraintsService(db);
  const rules = new ObjectRuleService({
    db,
    constraintsService: constraints,
    designRuleService: new DesignRuleService(db),
    objectService: new ObjectService(db),
  });

  const connGraph = new ConnGraph();
  if (mode === ClearanceMode.SameNet) connGraph.load(db, items);

  const maxSpaceMm = maxSpacingMm(db, fallbackMm);
  const maxSpaceDbu = maxSpaceMm * DBU_PER_MM;
  const tree = buildRTree(items);

  const ruleCache = new Map();
  const ruleOf = (a, b, layer) => {
    const key = `${Math.min(a.ruleType, b.ruleType)}|${Math.max(a.ruleType, b.ruleType)}|${Math.min(a.netId, b.netId)}|${Math.max(a.netId, b.netId)}|${layer}`;
    if (ruleCache.has(key)) return ruleCache.get(key);
    let rule = fallbackMm;
    try {
      const r = rules.getRuleSpaceOfConductors(a.ruleType, a.netId, layer, b.ruleType, b.netId, layer, db);
      // 铜相关矩阵中的显式零间距有效，不能被 DRC 的缺省值重新放大。
      const copper = a.ruleType === DesignRuleObjectType.eCopper || b.ruleType === DesignRuleObjectType.eCopper;
      if (r && (r.space > 0 || (copper && r.space === 0))) rule = r.space;
    } catch {
      /* 规则读取失败走回退 */
    }
    ruleCache.set(key, rule);
    return rule;
  };

  /** @type {Map<string, any>} 同一对象对只保留最低公共层（V5 每对仅一行）。 */
  const found = new Map();
  const seen = new Set();
  const jobs = [];
  let pairs = 0;
  let truncated = false;
  for (let i = 0; i < items.length; i++) {
    const a = items[i];
    if (a.netId <= 0) continue;
    const neighbors = queryNeighbors(tree, a, maxSpaceDbu);
    for (const j of neighbors) {
      if (j === i) continue;
      const key = pairKey(i, j);
      if (seen.has(key)) continue;
      seen.add(key);
      const b = items[j];
      if (b.netId <= 0) continue;
      const sameNet = a.netId === b.netId;
      if (mode === ClearanceMode.SameNet ? !sameNet : sameNet) continue;
      const layer = sharedLayer(a, b);
      if (layer < 0) continue;
      if (mode === ClearanceMode.SameNet && connGraph.isConn(a, b)) continue;
      const ruleMm = ruleOf(a, b, layer);
      const ruleDbu = ruleMm * DBU_PER_MM;
      if (a.maxX + ruleDbu < b.minX || b.maxX + ruleDbu < a.minX || a.maxY + ruleDbu < b.minY || b.maxY + ruleDbu < a.minY) continue;
      if (++pairs > MAX_PAIRS) {
        truncated = true;
        break;
      }
      jobs.push({ i: Math.min(i, j), j: Math.max(i, j), layer, ruleMm, ruleDbu });
    }
    if (truncated) break;
  }

  const hits = truncated && jobs.length === 0 ? [] : runParallelJobs("diff", items, [], jobs, options);
  const pt = (x, y) => `(${(x / DBU_PER_MM).toFixed(4)},${(y / DBU_PER_MM).toFixed(4)})`;
  for (const hit of hits) {
    const a = items[hit.i];
    const b = items[hit.j];
    const gap = hit.gap;
    const row = {
      type: typeName,
      object: `${a.objectType}:${a.objectId} / ${b.objectType}:${b.objectId}`,
      netA: a.netName,
      netB: b.netName,
      refDesA: a.refDes || "",
      refDesB: b.refDes || "",
      layer: a.layerName || b.layerName,
      actualValue: hit.actualMm.toFixed(4),
      level: levelText(settings, hit.actualMm, hit.ruleMm),
      ruleValue: hit.ruleMm.toFixed(4),
      coordinate: `${pt(gap.ax, gap.ay)}-${pt(gap.bx, gap.by)}`,
      status: "Unmodified",
      objectIdA: a.objectId,
      objectIdB: b.objectId,
      objectTypeA: a.objectType,
      objectTypeB: b.objectType,
      layerId: hit.layer,
      pointA: pt(gap.ax, gap.ay),
      pointB: pt(gap.bx, gap.by),
      ax: gap.ax / DBU_PER_MM,
      ay: gap.ay / DBU_PER_MM,
      bx: gap.bx / DBU_PER_MM,
      by: gap.by / DBU_PER_MM,
    };
    const key = `${a.objectType}:${a.objectId}|${b.objectType}:${b.objectId}`;
    const prev = found.get(key);
    if (!prev || row.layerId < prev.layerId) found.set(key, row);
    if (found.size >= maxIssues) {
      truncated = true;
      break;
    }
  }

  const rows = [...found.values()];
  return {
    ok: true,
    type: typeName,
    rows,
    conductors: items.length,
    pairs,
    truncated,
    maxSpaceMm,
    elapsedMs: Date.now() - started,
  };
}

/** 异网络导体间距。 */
function runDrcDiffNet(db, options = {}) {
  return runDrcClearance(db, { ...options, mode: ClearanceMode.DifferentNet });
}

/**
 * 同网络间距：仅检查铜皮热焊盘处，铜皮与产生热焊盘的焊盘/过孔环带是否满足同网络间距。
 *
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {{
 *   fallbackMm?: number,
 *   settings?: Partial<typeof DEFAULT_SETTINGS>,
 *   maxIssues?: number,
 *   items?: any[],
 * }} [options]
 */
function runDrcSameNet(db, options = {}) {
  const started = Date.now();
  const settings = { ...DEFAULT_SETTINGS, ...(options.settings || {}) };
  const fallbackMm = options.fallbackMm > 0 ? options.fallbackMm : 0.2;
  const maxIssues = options.maxIssues > 0 ? options.maxIssues : MAX_ISSUES;
  const items = Array.isArray(options.items) ? options.items : loadConductors(db).items;

  const thermalOf = thermalRuleResolver(db);
  const coppers = items.filter((it) => it.ruleType === DesignRuleObjectType.eCopper && it.netId > 0);
  const pads = items.filter(
    (it) => it.netId > 0 && (PIN_RULE_TYPES.has(it.ruleType) || VIA_RULE_TYPES.has(it.ruleType)),
  );

  // 和重铺共用网络→网类→全局的同网矩阵；缓存仅在本次检查内有效。
  const ruleCache = new Map();
  const ruleOf = (copper, pad, layer) => {
    const key = `${copper.netId}|${layer}`;
    if (!ruleCache.has(key)) ruleCache.set(key, thermalSpacingResolver(db, copper.netId, layer, fallbackMm));
    return ruleCache.get(key)(pad.ruleType).clearanceDbu / DBU_PER_MM;
  };

  /** @type {Map<string, any>} */
  const found = new Map();
  const seen = new Set();
  const jobs = [];
  let pairs = 0;
  let truncated = false;
  const indexOf = new Map(items.map((it, idx) => [it, idx]));
  const padTree = buildRTree(pads);
  const maxSpaceDbu = maxSpacingMm(db, fallbackMm) * DBU_PER_MM;

  for (const copper of coppers) {
    const neighbors = queryNeighbors(padTree, copper, maxSpaceDbu);
    for (const padIdx of neighbors) {
      const pad = pads[padIdx];
      const i = indexOf.get(copper);
      const j = indexOf.get(pad);
      if (i == null || j == null) continue;
      const key = pairKey(i, j);
      if (seen.has(key)) continue;
      seen.add(key);
      if (pad.netId !== copper.netId) continue;
      const layer = sharedLayer(copper, pad);
      if (layer < 0) continue;
      const kind = VIA_RULE_TYPES.has(pad.ruleType)
        ? "via"
        : pad.ruleType === DesignRuleObjectType.eSmdPin ? "smd" : "through";
      const thermal = thermalOf(copper.objectId, pad.objectId, kind);
      if (!thermal) continue;

      const ruleMm = ruleOf(copper, pad, layer);
      const ruleDbu = ruleMm * DBU_PER_MM;
      if (
        copper.maxX + ruleDbu < pad.minX ||
        pad.maxX + ruleDbu < copper.minX ||
        copper.maxY + ruleDbu < pad.minY ||
        pad.maxY + ruleDbu < copper.minY
      ) {
        continue;
      }

      if (++pairs > MAX_PAIRS) {
        truncated = true;
        break;
      }
      jobs.push({ i, j, layer, ruleMm, ruleDbu, thermal });
    }
    if (truncated) break;
  }

  const hits = runParallelJobs("same", items, [], jobs, options);
  for (const hit of hits) {
    const copper = items[hit.i];
    const pad = items[hit.j];
    const row = makeIssueRow(SAME_TYPE_NAME, copper, pad, hit.layer, hit.actualMm, hit.ruleMm, hit.gap, settings);
    const key = `${copper.objectType}:${copper.objectId}|${pad.objectType}:${pad.objectId}`;
    const prev = found.get(key);
    if (!prev || row.layerId < prev.layerId) found.set(key, row);
    if (found.size >= maxIssues) {
      truncated = true;
      break;
    }
  }

  return {
    ok: true,
    type: SAME_TYPE_NAME,
    rows: [...found.values()],
    conductors: items.length,
    pairs,
    truncated,
    maxSpaceMm: maxSpacingMm(db, fallbackMm),
    elapsedMs: Date.now() - started,
  };
}

module.exports = {
  runDrcDiffNet,
  runDrcSameNet,
  runDrcClearance,
  loadConductors,
  loadCopper,
  loadTracks,
  loadVias,
  loadPins,
  segmentsToRing,
  capShape,
  polyShape,
  ClearanceMode,
  DEFAULT_SETTINGS,
  TYPE_NAME,
  SAME_TYPE_NAME,
};
