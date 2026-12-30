/**
 * @file DrcThermalGap.js
 * @brief 热焊盘处的同网间距几何：剔除连接辐条后，量铜皮与焊盘/过孔之间的隔离间距。
 *
 * 辐条把铜皮与焊盘接在一起，属于热焊盘本身，不参与间距检查。辐条轴线与宽度
 * 复用铺铜引擎的热焊盘规则（copper/thermalRules + thermalGeometry.directions）。
 */

"use strict";

const { readThermalRules, resolveThermalOverride, readViaThermalOverrides } = require("../copper/thermalRules");
const { shapeDistance, inPoly, pointSeg } = require("./drcGeometry");
const { hasTable, safeAll } = require("./drcCommon");

/** 辐条侧边的数值容差（DBU，5 µm），吸收离散与取整误差。 */
const SPOKE_TOLERANCE = 5000;
const RELIEF_PATTERNS = new Set(["ortho", "diag", "eight"]);

function parseObject(value) {
  if (value && typeof value === "object") return value;
  try {
    const parsed = JSON.parse(String(value || "{}"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * 读取各铜区的热焊盘规则以及焊盘/过孔实例覆盖。
 * @returns {(copperId: string, padId: string, kind: "smd"|"through"|"via") => (object|null)}
 *   返回辐条连接的规则；实心连接、不连接或规则无效时返回 null。
 */
function thermalRuleResolver(db) {
  const pours = new Map();
  if (hasTable(db, "copper_pour")) {
    for (const row of safeAll(db, `SELECT CAST(id AS TEXT) AS oid, properties_json FROM copper_pour`)) {
      const raw = parseObject(row.properties_json);
      if (raw.version !== 1) continue;
      const values = parseObject(raw.fill_options_json);
      const connection = values.pad_connection ?? (values.thermal_relief ? "thermal" : "solid");
      try {
        const rules = readThermalRules(values, connection);
        if (rules) pours.set(row.oid, rules);
      } catch {
        /* 铺铜规则无效时该铜区没有可识别的热焊盘 */
      }
    }
  }
  const pins = new Map();
  if (hasTable(db, "component_pin") && hasTable(db, "symbol_pin_def")) {
    for (const row of safeAll(
      db,
      "SELECT CAST(p.id AS TEXT) AS pid, d.raw_pin_obj AS raw FROM component_pin p " +
        "JOIN symbol_pin_def d ON d.id=p.symbol_pin_def_id",
    )) {
      if (row.raw) pins.set(row.pid, String(row.raw));
    }
  }
  let vias = new Map();
  try {
    vias = readViaThermalOverrides(db);
  } catch {
    /* 实例覆盖损坏时按铜区规则检查 */
  }
  return (copperId, padId, kind) => {
    const fallback = pours.get(copperId)?.[kind];
    if (!fallback) return null;
    try {
      const rule = kind === "via"
        ? resolveThermalOverride(vias.get(padId), fallback, kind)
        : resolveThermalOverride(pins.get(padId), fallback, kind, true);
      return RELIEF_PATTERNS.has(rule.pattern) ? rule : null;
    } catch {
      return null;
    }
  };
}

/** 辐条轴线方向（世界坐标弧度），与 thermalGeometry.directions 一致。 */
function spokeAngles(pattern, frame, gapDbu) {
  const quarter = Math.PI / 2;
  const corner = frame.rectangular ? Math.atan2(frame.h / 2 + gapDbu, frame.w / 2 + gapDbu) : Math.PI / 4;
  const angles = pattern === "diag" ? [] : [0, quarter, Math.PI, 3 * quarter];
  if (pattern !== "ortho") angles.push(corner, Math.PI - corner, Math.PI + corner, 2 * Math.PI - corner);
  return angles.map((angle) => angle + frame.angle);
}

/** 线段参数 s∈[0,1] 上落在辐条半带内的区间；无交返回 null。 */
function insideStrip(a, b, strip) {
  const { x, y, ux, uy, half } = strip;
  let lo = 0;
  let hi = 1;
  // 每个约束形如 v0 + s·(v1-v0) >= 0。
  const clip = (v0, v1) => {
    if (v0 >= 0 && v1 >= 0) return true;
    if (v0 < 0 && v1 < 0) return false;
    const s = v0 / (v0 - v1);
    if (v0 < 0) lo = Math.max(lo, s);
    else hi = Math.min(hi, s);
    return lo < hi;
  };
  const along = (p) => (p.x - x) * ux + (p.y - y) * uy;
  const across = (p) => (p.y - y) * ux - (p.x - x) * uy;
  const ok = clip(along(a), along(b)) && clip(half - across(a), half - across(b)) && clip(half + across(a), half + across(b));
  return ok ? [lo, hi] : null;
}

/** 铜皮边界去掉辐条半带后的线段（零半径胶囊）。 */
function boundaryWithoutSpokes(copperShape, strips, box) {
  const parts = [];
  for (const part of copperShape.parts) {
    if (part.t !== "poly") continue;
    for (const ring of [...part.rings, ...(part.holes || [])]) {
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i];
        const b = ring[(i + 1) % ring.length];
        if (Math.max(a.x, b.x) < box.minX || Math.min(a.x, b.x) > box.maxX) continue;
        if (Math.max(a.y, b.y) < box.minY || Math.min(a.y, b.y) > box.maxY) continue;
        const cuts = strips.map((strip) => insideStrip(a, b, strip)).filter(Boolean).sort((m, n) => m[0] - n[0]);
        const push = (s0, s1) => {
          if (s1 - s0 <= 1e-9) return;
          parts.push({
            t: "cap",
            ax: a.x + (b.x - a.x) * s0,
            ay: a.y + (b.y - a.y) * s0,
            bx: a.x + (b.x - a.x) * s1,
            by: a.y + (b.y - a.y) * s1,
            r: 0,
          });
        };
        let start = 0;
        for (const [lo, hi] of cuts) {
          push(start, lo);
          start = Math.max(start, hi);
        }
        push(start, 1);
      }
    }
  }
  return parts;
}

/** 焊盘内部与轮廓上的探测点。 */
function padProbes(shape) {
  const points = [];
  for (const part of shape.parts) {
    if (part.t === "cap") {
      for (const [cx, cy] of [[part.ax, part.ay], [part.bx, part.by]]) {
        for (let i = 0; i < 32; i++) {
          const a = (i * Math.PI) / 16;
          points.push({ x: cx + part.r * Math.cos(a), y: cy + part.r * Math.sin(a) });
        }
      }
      continue;
    }
    for (const ring of part.rings) {
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i];
        const b = ring[(i + 1) % ring.length];
        for (let k = 0; k < 8; k++) points.push({ x: a.x + ((b.x - a.x) * k) / 8, y: a.y + ((b.y - a.y) * k) / 8 });
      }
    }
  }
  return points;
}

function inCopper(shape, p) {
  return shape.parts.some((part) =>
    part.t === "poly" ? inPoly(p.x, p.y, part) : pointSeg(p.x, p.y, part.ax, part.ay, part.bx, part.by).d <= part.r,
  );
}

/**
 * 热焊盘处铜皮与焊盘的间距（不计辐条）。
 * @param {{parts: object[]}} copperShape 铜皮
 * @param {{ shape: object, frame: {x:number,y:number,angle:number,w:number,h:number,rectangular:boolean},
 *           minX:number, minY:number, maxX:number, maxY:number }} pad
 * @param {{ pattern: string, width: number, oversize: number, gap?: number }} rule 热焊盘规则
 * @param {number} limitDbu 超过该距离视为合规
 * @returns {{ ok: boolean, d: number, ax: number, ay: number, bx: number, by: number }} ok=false 表示无违例距离
 */
function thermalClearance(copperShape, pad, rule, limitDbu) {
  const { frame } = pad;
  const half = (rule.oversize || rule.width) / 2 + SPOKE_TOLERANCE;
  const strips = spokeAngles(rule.pattern, frame, rule.gap ?? limitDbu).map((angle) => ({
    x: frame.x,
    y: frame.y,
    ux: Math.cos(angle),
    uy: Math.sin(angle),
    half,
  }));
  const box = {
    minX: pad.minX - limitDbu,
    minY: pad.minY - limitDbu,
    maxX: pad.maxX + limitDbu,
    maxY: pad.maxY + limitDbu,
  };
  // 铜皮盖住焊盘且附近没有边界时，边界距离测不到，单独判为 0。
  for (const p of padProbes(pad.shape)) {
    const onSpoke = strips.some((s) => {
      const dx = p.x - s.x;
      const dy = p.y - s.y;
      return dx * s.ux + dy * s.uy >= 0 && Math.abs(dy * s.ux - dx * s.uy) <= s.half;
    });
    if (!onSpoke && inCopper(copperShape, p)) return { ok: true, d: 0, ax: p.x, ay: p.y, bx: p.x, by: p.y };
  }
  const parts = boundaryWithoutSpokes(copperShape, strips, box);
  return shapeDistance({ parts }, pad.shape, limitDbu);
}

module.exports = { thermalRuleResolver, thermalClearance };
