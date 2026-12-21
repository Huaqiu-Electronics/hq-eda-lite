/**
 * @file DrcDiffCheck.js
 * @brief JS 版导体间距 DRC：Different / Same net clearance。
 *
 * Different net（对齐 V5 DrcDiffCheck）：
 *   Track / Via / Pin / Copper 全量异网对，扫描线邻域 + 同网矩阵间距。
 *
 * Same net（铜皮热焊盘专用，对齐铺铜同网间距语义）：
 *   仅检查铜皮与「产生热焊盘」的同网焊盘/过孔之间的环带间距，是否满足约束中的同网络间距；
 *   不检查走线-走线等其它同网导体对。环带沿热焊盘辐条间隙方向射线采样，避免辐条搭接把距离算成 0。
 *
 * 用法：
 *   const { runDrcDiffNet, runDrcSameNet } = require("./drc/DrcDiffCheck");
 *   const result = runDrcDiffNet(db);
 */

"use strict";

const { ConstraintsService, GlobalKeyType } = require("../ConstraintsService");
const { DesignRuleService, DesignRuleObjectType } = require("../DesignRuleService");
const { ObjectService } = require("../ObjectService");
const { ObjectRuleService } = require("../ObjectRuleService");
const { pinGeometry } = require("../../board/pinGeometry");
const { shapeDistance, arcPoints, arcThroughPoints, shapeBox, inPoly, pointSeg } = require("./drcGeometry");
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
const THERMAL_PATTERNS = new Set(["ortho", "diag", "eight"]);
const CONNECTION_MODES = new Set(["none", "thermal", "solid", "tht_thermal"]);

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

/** @param {unknown} text */
function parseJsonObject(text) {
  if (text == null || text === "") return null;
  if (typeof text === "object" && !Array.isArray(text)) return text;
  try {
    const value = JSON.parse(String(text));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** 读取铜区热焊盘样式；无热焊盘目标时返回 null（对齐 copper/thermalRules 遗留 KiCad 判定）。 */
function readPourThermalConfig(rawGeomJson) {
  const raw = parseJsonObject(rawGeomJson);
  if (!raw) return null;
  let values = raw;
  if (raw.fill_options_json != null) values = parseJsonObject(raw.fill_options_json) || {};
  else if (raw.fill_options != null) values = parseJsonObject(raw.fill_options) || raw.fill_options || {};
  const legacy = values.pad_connection == null && values.thermal_relief == null;
  const connection = String(values.pad_connection ?? (values.thermal_relief ? "thermal" : "solid")).toLowerCase();
  // 显式 thermal，或旧 KiCad 仅写 thermal 对象时，才进入热焊盘检查。
  if (connection !== "thermal" && !(legacy && values.thermal != null)) return null;
  const thermal = values.thermal && typeof values.thermal === "object" ? values.thermal : {};
  const count = num(values.thermal_spoke_count ?? values.spoke_count, 4);
  const defaultPattern = (kind) => {
    // 对齐 readThermalRules：KiCad 遗留 via 默认 full；其它按辐条数/种类。
    if (legacy && kind === "via" && values.source_kicad) return "";
    if (legacy && thermal.enabled === false) return "";
    if (count === 8) return "eight";
    return kind === "smd" ? "ortho" : "diag";
  };
  const row = (kind) => {
    const item = (legacy || kind === "via" ? thermal[kind] : undefined);
    const local = item && typeof item === "object" && !Array.isArray(item) ? item : {};
    const key = String(local.pattern ?? "").trim().toLowerCase();
    const map = {
      ortho: "ortho",
      orthogonal: "ortho",
      diag: "diag",
      diagonal: "diag",
      eight: "eight",
      "8way": "eight",
      "8_way": "eight",
      "8 way contact": "eight",
      full: "",
      "full contact": "",
      full_contact: "",
      none: "",
    };
    const pattern = local.pattern == null ? defaultPattern(kind) : Object.prototype.hasOwnProperty.call(map, key) ? map[key] : "";
    return THERMAL_PATTERNS.has(pattern) ? pattern : "";
  };
  const config = { through: row("through"), smd: row("smd"), via: row("via") };
  if (!config.through && !config.smd && !config.via) return null;
  return config;
}

/**
 * 解析焊盘/过孔局部 zoneConnection 覆盖后的热焊盘样式。
 * @returns {""|"ortho"|"diag"|"eight"}
 */
function resolveThermalPattern(rawOverride, fallbackPattern, kind) {
  let pattern = THERMAL_PATTERNS.has(fallbackPattern) ? fallbackPattern : "";
  const rule = parseJsonObject(rawOverride);
  if (!rule) return pattern;
  let mode = rule.zoneConnection;
  if (typeof mode === "number") {
    if (mode === -1) mode = undefined;
    else mode = ["none", "thermal", "solid", "tht_thermal"][mode];
  }
  if (mode == null || mode === "") return pattern;
  const normalized = String(mode).trim().toLowerCase();
  if (!CONNECTION_MODES.has(normalized)) return pattern;
  if (normalized === "solid") return "";
  if (normalized === "none") return "";
  if (normalized === "tht_thermal") return kind === "smd" ? "" : "diag";
  return kind === "smd" ? "ortho" : kind === "via" ? (pattern || "diag") : "diag";
}

/** 铜区 raw_geom_json：pourId → thermal patterns | null。 */
function loadPourThermalMap(db) {
  /** @type {Map<string, {through:string,smd:string,via:string}|null>} */
  const map = new Map();
  if (!hasTable(db, "copper_pour")) return map;
  for (const row of safeAll(db, "SELECT CAST(id AS TEXT) AS oid, raw_geom_json FROM copper_pour")) {
    map.set(row.oid, readPourThermalConfig(row.raw_geom_json));
  }
  return map;
}

/** pinId → raw_pin_obj 文本。 */
function loadPinThermalRaw(db) {
  /** @type {Map<string, string>} */
  const map = new Map();
  if (!hasTable(db, "component_pin") || !hasTable(db, "symbol_pin_def")) return map;
  for (const row of safeAll(
    db,
    "SELECT CAST(p.id AS TEXT) AS pid, d.raw_pin_obj AS raw FROM component_pin p " +
      "LEFT JOIN symbol_pin_def d ON CAST(d.id AS TEXT)=CAST(p.symbol_pin_def_id AS TEXT)",
  )) {
    if (row.raw) map.set(row.pid, String(row.raw));
  }
  return map;
}

/** viaId → 实例连接覆盖对象。 */
function loadViaThermalRaw(db) {
  /** @type {Map<string, object>} */
  const map = new Map();
  if (!hasTable(db, "global")) return map;
  for (const row of safeAll(db, `SELECT value FROM global WHERE id=${Number(GlobalKeyType.eCopperRuleData)} LIMIT 1`)) {
    const root = parseJsonObject(row.value);
    if (!root || root.version !== 1) continue;
    const connections = root.via_connections;
    if (!connections || typeof connections !== "object") continue;
    for (const [id, value] of Object.entries(connections)) {
      const rule = parseJsonObject(value);
      if (rule) map.set(String(id), rule);
    }
  }
  return map;
}

/** 点是否落在导体形状铜区内。 */
function pointInShape(shape, x, y) {
  for (const p of shape.parts || []) {
    if (p.t === "poly") {
      if (inPoly(x, y, p)) return true;
      continue;
    }
    if (p.t === "cap") {
      const hit = pointSeg(x, y, p.ax, p.ay, p.bx, p.by);
      if (hit.d <= p.r + 1e-6) return true;
    }
  }
  return false;
}

/** 热焊盘环带采样角：取辐条夹角中线，测量铜皮到焊盘的空气间距。 */
function thermalGapAngles(pattern) {
  if (pattern === "eight") {
    const out = [];
    for (let i = 0; i < 8; i++) out.push(Math.PI / 8 + (i * Math.PI) / 4);
    return out;
  }
  if (pattern === "ortho") {
    return [Math.PI / 4, (3 * Math.PI) / 4, (5 * Math.PI) / 4, (7 * Math.PI) / 4];
  }
  // diag 及缺省：辐条在 45°，间隙在轴向。
  return [0, Math.PI / 2, Math.PI, (3 * Math.PI) / 2];
}

/**
 * 沿射线测量焊盘外缘到铜皮的环带间距。
 * @returns {{ ok: boolean, d: number, ax: number, ay: number, bx: number, by: number }}
 */
function thermalAnnularGap(copperShape, padShape, pattern, limitDbu) {
  const box = shapeBox(padShape);
  const cx = (box.minX + box.maxX) / 2;
  const cy = (box.minY + box.maxY) / 2;
  const padReach = Math.hypot(box.maxX - box.minX, box.maxY - box.minY) / 2 + 1;
  const maxT = Math.max(limitDbu * 2, padReach + limitDbu, 1);
  const step = Math.max(500, Math.min(5000, maxT / 400));
  let best = null;
  for (const angle of thermalGapAngles(pattern)) {
    const dx = Math.cos(angle);
    const dy = Math.sin(angle);
    let padExit = -1;
    for (let t = 0; t <= maxT; t += step) {
      const x = cx + dx * t;
      const y = cy + dy * t;
      const insidePad = pointInShape(padShape, x, y);
      if (padExit < 0) {
        if (!insidePad) padExit = Math.max(0, t - step);
        continue;
      }
      if (pointInShape(copperShape, x, y)) {
        const d = Math.max(0, t - padExit);
        const ax = cx + dx * padExit;
        const ay = cy + dy * padExit;
        if (!best || d < best.d) best = { ok: true, d, ax, ay, bx: x, by: y };
        break;
      }
    }
  }
  if (best) return best;
  // 射线未打到铜皮时回退到普通形状距离（例如热焊盘未生成或铜皮过远）。
  return shapeDistance(copperShape, padShape, limitDbu);
}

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

  // 扫描线：按 minX 排序，仅向后看，保证每对只处理一次。
  items.sort((a, b) => a.minX - b.minX);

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
  let pairs = 0;
  let truncated = false;
  outer: for (let i = 0; i < items.length; i++) {
    const a = items[i];
    if (a.netId <= 0) continue;
    for (let j = i + 1; j < items.length; j++) {
      const b = items[j];
      if (b.minX > a.maxX + maxSpaceDbu) break;
      if (b.netId <= 0) continue;
      const sameNet = a.netId === b.netId;
      if (mode === ClearanceMode.SameNet ? !sameNet : sameNet) continue;
      if (b.minY > a.maxY + maxSpaceDbu || b.maxY < a.minY - maxSpaceDbu) continue;
      const layer = sharedLayer(a, b);
      if (layer < 0) continue;
      if (mode === ClearanceMode.SameNet && connGraph.isConn(a, b)) continue;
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
      const row = {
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
      const key = `${a.objectType}:${a.objectId}|${b.objectType}:${b.objectId}`;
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

  const pourThermal = loadPourThermalMap(db);
  const pinRaw = loadPinThermalRaw(db);
  const viaRaw = loadViaThermalRaw(db);

  const coppers = items.filter((it) => it.ruleType === DesignRuleObjectType.eCopper && it.netId > 0 && pourThermal.get(it.objectId));
  const pads = items.filter(
    (it) => it.netId > 0 && (PIN_RULE_TYPES.has(it.ruleType) || VIA_RULE_TYPES.has(it.ruleType)),
  );
  if (!coppers.length || !pads.length) {
    return {
      ok: true,
      type: SAME_TYPE_NAME,
      rows: [],
      conductors: items.length,
      pairs: 0,
      truncated: false,
      maxSpaceMm: fallbackMm,
      elapsedMs: Date.now() - started,
    };
  }

  const constraints = new ConstraintsService(db);
  const rules = new ObjectRuleService({
    db,
    constraintsService: constraints,
    designRuleService: new DesignRuleService(db),
    objectService: new ObjectService(db),
  });
  const ruleCache = new Map();
  const ruleOf = (a, b, layer) => {
    const key = `${Math.min(a.ruleType, b.ruleType)}|${Math.max(a.ruleType, b.ruleType)}|${Math.min(a.netId, b.netId)}|${Math.max(a.netId, b.netId)}|${layer}`;
    if (ruleCache.has(key)) return ruleCache.get(key);
    let rule = fallbackMm;
    try {
      const r = rules.getRuleSpaceOfConductors(a.ruleType, a.netId, layer, b.ruleType, b.netId, layer, db);
      if (r && r.space > 0) rule = r.space;
    } catch {
      /* 规则读取失败走回退 */
    }
    ruleCache.set(key, rule);
    return rule;
  };

  /** @type {Map<string, any>} */
  const found = new Map();
  let pairs = 0;
  let truncated = false;

  outer: for (const copper of coppers) {
    const thermal = pourThermal.get(copper.objectId);
    if (!thermal) continue;
    for (const pad of pads) {
      if (pad.netId !== copper.netId) continue;
      const layer = sharedLayer(copper, pad);
      if (layer < 0) continue;

      const isVia = VIA_RULE_TYPES.has(pad.ruleType);
      const kind = isVia ? "via" : pad.ruleType === DesignRuleObjectType.eSmdPin ? "smd" : "through";
      const fallbackPattern = thermal[kind] || "";
      const pattern = resolveThermalPattern(isVia ? viaRaw.get(pad.objectId) : pinRaw.get(pad.objectId), fallbackPattern, kind);
      if (!THERMAL_PATTERNS.has(pattern)) continue;

      if (++pairs > MAX_PAIRS) {
        truncated = true;
        break outer;
      }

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

      // 沿辐条间隙方向量环带，避免热焊盘辐条搭接把间距算成 0。
      const gap = thermalAnnularGap(copper.shape, pad.shape, pattern, ruleDbu);
      if (!gap.ok) continue;
      const actualMm = gap.d / DBU_PER_MM;
      if (round4(actualMm) + 1e-12 >= round4(ruleMm)) continue;

      const row = makeIssueRow(SAME_TYPE_NAME, copper, pad, layer, actualMm, ruleMm, gap, settings);
      const key = `${copper.objectType}:${copper.objectId}|${pad.objectType}:${pad.objectId}`;
      const prev = found.get(key);
      if (!prev || row.layerId < prev.layerId) found.set(key, row);
      if (found.size >= maxIssues) {
        truncated = true;
        break outer;
      }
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
