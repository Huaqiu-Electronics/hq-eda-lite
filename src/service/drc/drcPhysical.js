/**
 * @file drcPhysical.js
 * @brief 物理与工艺类 DRC 规则执行器（区域/禁布/板框/挖空/腔体/孔与槽孔/器件/阻焊/钢网/丝印）。
 */

"use strict";

const { DesignRuleObjectType: T } = require("../DesignRuleService");
const { MM, group } = require("./drcBoard");
const { common, insideGap, pairs } = require("./drcReport");
const { outlineJoints } = require("./drcSilkJoints");
const { shapeDistance } = require("./drcGeometry");

const norm = (v) => ((v % 360) + 360) % 360;

function componentAngle(r) {
  const angles = (r.options.angles || [0, 90, 180, 270]).map(norm);
  for (const a of r.board.components) {
    r.checked++;
    if (!angles.some((v) => Math.abs(norm(a.angle) - v) < 1e-6)) {
      r.issue(a, undefined, norm(a.angle), undefined, "∈ " + angles.join("/"));
    }
  }
}

function checkBounds(r) {
  for (const a of r.board.components) {
    if (a.policy) r.warn(a.policy);
  }
}

function components(r) {
  checkBounds(r);
  const min = r.options.minMm ?? r.board.design.getComponentArea2ComponentAreaSpace();
  if (min < 0) r.warn("缺少器件间距，按重叠检查");
  for (const [a, b] of pairs(r.board.components, Math.max(min, 0))) {
    if (common(a, b) != null) r.spacing(a, b, Math.max(min, 0));
  }
}

function blocks(area, a, order) {
  const layer = a.kind === "Component" ? order[a.layers[0] === 2000 ? 0 : order.length - 1] : a.layers[0];
  if (area.layers.length && !area.layers.includes(layer)) return false;
  if (!area.policy) return true;
  const keys = {
    Track: ["tracks", "route", "routing"],
    Via: ["via", "vias"],
    Copper: ["copper", "copperpour"],
    Component: ["footprints", "components", "placement"],
  };
  return area.policy.split(";").some((s) => {
    const [key, value] = s.toLowerCase().split("=");
    return keys[a.kind]?.includes(key) && value && !["allowed", "allow", "none", "false", "0", "no"].includes(value);
  });
}

const areaNames = {
  routeKeepout: "Keepout",
  routeKeepin: "Route Keepin",
  boardOutline: "Board",
  cutout: "Cutout",
  cavity: "Cavity",
  componentHeight: "Height",
  componentKeepout: "Keepout",
  componentKeepin: "Footprint Keepin",
  componentBoard: "Board",
};

function areas(r) {
  const b = r.board;
  const d = b.design;
  const kind = areaNames[r.id];
  const zones = b.regions.filter((a) => a.kind === kind);
  if (!zones.length) {
    if (kind === "Board") r.warn("缺少板框");
    return;
  }
  const isPart = r.id.startsWith("component");
  if (isPart) checkBounds(r);
  const inside = kind === "Board" || kind.endsWith("Keepin");
  const items = isPart
    ? b.components
    : r.id.startsWith("route")
      ? b.conductors.filter((a) => a.kind !== "Pin")
      : b.conductors.concat(b.holes);
  const defaults = {
    componentHeight: () => d.getComponentArea2HeightAreaSpace(),
    componentKeepout: () => d.getComponentArea2ComponentKeepoutSpace(),
    componentKeepin: () => d.getComponentArea2KeepinSpace(),
    componentBoard: () => -1,
    routeKeepout: () => 0,
  };
  const type = {
    Board: T.eBoardOutline,
    Cavity: T.eCavity,
    Cutout: T.eCutout,
    "Route Keepin": T.eKeepin,
  };
  const byType = new Map();
  for (const a of items) {
    if (!byType.has(a.ruleType)) {
      const min = r.options.minMm ?? defaults[r.id]?.() ?? d.getBoardSpace(type[kind], a.ruleType);
      if (min < 0) r.warn("部分对象缺少区域间距，仅检查接触或越界");
      byType.set(a.ruleType, Math.max(0, min));
    }
    const min = byType.get(a.ruleType);
    if (inside) {
      let chosen = zones[0];
      let gap = insideGap(a, chosen);
      for (const zone of zones.slice(1)) {
        const next = insideGap(a, zone);
        if (next.d > gap.d) {
          gap = next;
          chosen = zone;
        }
      }
      r.checked++;
      if (gap.d < min * MM - 1e-6 || gap.d === 0) {
        r.issue(a, chosen, gap.d / MM, min, min ? "≥" : ">", gap);
      }
      continue;
    }
    for (const zone of zones) {
      if (kind === "Keepout" && !blocks(zone, a, b.order)) continue;
      if (kind !== "Height") {
        r.spacing(a, zone, min);
        continue;
      }
      const gap = shapeDistance(a.shape, zone.shape, min * MM);
      if (gap.d >= min * MM && (min > 0 || r.options.minMm === 0 || gap.d !== 0)) continue;
      if (![a.from, a.to, zone.from, zone.to].every(Number.isFinite)) {
        r.warn("缺少器件或区域的 From/To 高度");
        continue;
      }
      r.checked++;
      if (a.from < zone.from) r.issue(a, zone, a.from, zone.from, "≥", gap, "From");
      if (a.to > zone.to) r.issue(a, zone, a.to, zone.to, "≤", gap, "To");
    }
  }
}

function holes(r) {
  const b = r.board;
  const spaces = new Map();
  let margin = 0;
  for (const type of new Set([...b.conductors.map((a) => a.ruleType), T.eHole])) {
    const min = r.options.minMm ?? b.design.getBoardSpace(T.eHole, type);
    if (min < 0 && b.holes.length) r.warn("缺少部分孔距规则，可指定 minMm");
    spaces.set(type, min);
    margin = Math.max(margin, min);
  }
  for (const [a, c] of pairs(b.holes.concat(b.conductors), Math.max(0, margin))) {
    const [h, t] = a.kind === "Hole" ? [a, c] : [c, a];
    if (h.kind !== "Hole" || common(h, t) == null || (h.owner === t.kind && h.id === t.id)) continue;
    const min = spaces.get(t.ruleType);
    if (min >= 0) r.spacing(h, t, min);
  }
}

function films(r) {
  const b = r.board;
  const id = r.id;
  const silk = b.silk;
  const refs = silk.filter((a) => a.ref);
  const side = (a) => a.layers[0] % 2;
  if (id === "missingRefDes") {
    const labels = new Set(refs.map((a) => side(a) + ":" + a.ref));
    for (const a of b.components) {
      r.checked++;
      if (!labels.has(side(a) + ":" + a.ref)) r.issue(a);
    }
    return;
  }
  const kind = /paste/i.test(id) ? "Paste" : "Solder";
  const openings = b.openings.filter((a) => a.kind === kind);
  if (id.startsWith("missing")) {
    const has = new Set(openings.map((a) => a.id + ":" + side(a)));
    for (const a of b.conductors) {
      if (a.kind !== "Pin" || (kind === "Paste" && a.ruleType !== T.eSmdPin)) continue;
      const layer = a.layers[0];
      if (layer !== b.order[0] && layer !== b.order.at(-1)) continue;
      r.checked++;
      if (!has.has(a.id + ":" + (layer === b.order[0] ? 0 : 1))) {
        r.issue(a, undefined, undefined, undefined, "", undefined, layer === b.order[0] ? "Top" : "Bottom");
      }
    }
    return;
  }
  const min = r.options.minMm ?? 0;
  if (id.endsWith("AnnularRing")) {
    const drills = group(
      b.holes.filter((a) => a.owner === "Pin"),
      (a) => a.id,
    );
    for (const a of openings) {
      const h = drills.get(a.id)?.[0];
      if (!h) continue;
      if (r.options.minMm == null) r.warn("缺少环宽参数，仅检查非正环宽");
      r.spacing(h, a, min, true);
    }
    return;
  }
  const cross = id === "refDesCrossing";
  const onlySilk = id === "silkscreenSilkscreen";
  const mixed = !onlySilk && id.endsWith("Silkscreen");
  const items = cross ? refs : onlySilk ? silk : mixed ? openings.concat(silk) : openings;
  // sweep 对每个下标对只产生一次结果。对象键唯一时，丝印规则可在
  // 明细页满后继续精确计数，无需为几十万对额外保存哈希或坐标。
  if (onlySilk && Number.isFinite(r.plan.limit) && !r.plan.scope?.bbox && !r.plan.reviewed.size) {
    r.uniquePairs = new Set(items.map(a => a.kind + ":" + a.id)).size === items.length;
  }
  if (items.some((a) => a.kind === "Text")) r.warn("文字丝印按包围框估算");
  if (!cross) {
    // 未提供工艺值时保留原来的接触检查，报告不得将其表示成工程给定的 0 mm。
    r.clearance = r.options.minMm == null
      ? { source: "contactOnly", minMm: null }
      : { source: "request", minMm: min };
    if (r.options.minMm == null && items.length) r.warn("缺少工艺间距，仅检查接触");
  }
  if (onlySilk && silk.some(a => a.missingSilkSource)) {
    r.warn("部分 AD 丝印缺少分组信息，按独立图元检查，重新导入原始 PcbDoc 可恢复分组");
  }
  // 仅丝印对丝印时按来源分组。保留原图元 ID，供定位、复核和阻焊/钢网检查使用。
  const isJoint = onlySilk && outlineJoints(silk);
  const pairKey = onlySilk ? a => a.silkUnion ?? (a.kind + ":" + a.id) : undefined;
  for (const [a, c] of pairs(items, min, pairKey)) {
    if (side(a) !== side(c) || (mixed && (a.kind === kind) === (c.kind === kind))) continue;
    if (isJoint && isJoint(a, c)) continue;
    r.spacing(a, c, min);
  }
}

module.exports = { componentAngle, components, areas, holes, films };
