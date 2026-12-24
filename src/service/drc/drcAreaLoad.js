/**
 * @file drcAreaLoad.js
 * @brief 读取 area_figure 多边形（Keepin/Keepout/Board/Cavity），供区域类 DRC 使用。
 */

"use strict";

const { shapeBox, arcPoints } = require("./drcGeometry");
const { hasTable, hasColumn, safeAll, num, finishItem } = require("./drcCommon");
const { DesignRuleObjectType } = require("../DesignRuleService");

const CAVITY_LAYER = 3012;
const ROUTE_KEEPIN_LAYER = 4000;
/** Keepout 专用层段；该层号不是导体层，作用层写在 usage_raw。 */
const KEEPOUT_LAYER_FROM = 5000;
const KEEPOUT_LAYER_TO = 5999;

/** 导体层，按物理叠层顺序。 */
function conductorLayers(db) {
  if (!hasTable(db, "layer")) return [];
  const order = hasColumn(db, "layer", "conductor_index") ? "conductor_index, layer_id" : "layer_id";
  return safeAll(
    db,
    `SELECT layer_id, coalesce(logical_layer_name,'') AS logical_name, coalesce(cad_layer_name,'') AS cad_name
     FROM layer WHERE coalesce(is_conductor,0)<>0 ORDER BY ${order}`,
  ).map((row) => ({
    id: num(row.layer_id),
    names: [row.logical_name, row.cad_name].map((n) => String(n || "").trim().toLowerCase()).filter(Boolean),
  }));
}

/**
 * 把 usage_raw 中的一个层名映射到导体层号。
 * KiCad：F.Cu / B.Cu / InN.Cu / *.Cu；也接受板上的逻辑层名或层号。
 * @returns {number[]|null} null 表示该名字不是导体层
 */
function mapKeepoutLayerName(name, conductors) {
  const raw = String(name || "").trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (lower === "*.cu" || lower === "all" || lower === "*") return conductors.map((c) => c.id);
  if (lower === "f.cu" || lower === "top") return conductors.length ? [conductors[0].id] : null;
  if (lower === "b.cu" || lower === "bottom") return conductors.length ? [conductors[conductors.length - 1].id] : null;
  const inner = /^in([0-9]+)\.cu$/.exec(lower);
  if (inner) {
    const idx = Number(inner[1]);
    return idx >= 1 && idx < conductors.length - 1 ? [conductors[idx].id] : null;
  }
  if (/^-?[0-9]+$/.test(raw)) {
    const id = Number(raw);
    return conductors.some((c) => c.id === id) ? [id] : null;
  }
  const named = conductors.find((c) => c.names.includes(lower));
  return named ? [named.id] : null;
}

/**
 * Keepout 作用的导体层。
 * layer_id 落在导体层时只作用于该层；Keepout 专用层（5000–5999）按 usage_raw 限定，
 * 未写 usage_raw 时作用于全部导体层。
 * @returns {number[]}
 */
function keepoutLayerIds(layerId, usageRaw, conductors) {
  if (conductors.some((c) => c.id === layerId)) return [layerId];
  const tokens = String(usageRaw || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!tokens.length) {
    if (layerId >= KEEPOUT_LAYER_FROM && layerId <= KEEPOUT_LAYER_TO) return conductors.map((c) => c.id);
    return [];
  }
  const ids = new Set();
  for (const token of tokens) {
    const mapped = mapKeepoutLayerName(token, conductors);
    if (mapped) for (const id of mapped) ids.add(id);
  }
  return [...ids];
}

/** 导体是否落在 keepout 的作用层上。过孔按穿层范围判断。 */
function keepoutAppliesTo(item, area) {
  const layers = area.layerIds;
  if (!Array.isArray(layers) || !layers.length) return false;
  const lo = Math.min(num(item.layerFrom), num(item.layerTo));
  const hi = Math.max(num(item.layerFrom), num(item.layerTo));
  return layers.some((id) => id >= lo && id <= hi);
}

function segmentsToRing(segments) {
  const ring = [];
  for (const s of segments) {
    const st = num(s.segment_type ?? s.segmentType, 1);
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

/** 解析 keepout 分类型阻挡策略（对齐 DrcKeepoutPolicy）。 */
function parseKeepoutPolicy(raw) {
  const policy = {
    hasPolicy: false,
    blockRouting: true,
    blockVia: true,
    blockCopper: true,
    blockPlace: true,
    blockPads: true,
  };
  if (!raw || !String(raw).trim()) return policy;
  let obj;
  try {
    obj = JSON.parse(String(raw));
  } catch {
    return policy;
  }
  if (!obj || typeof obj !== "object") return policy;

  const rect = obj.keepoutRect;
  if (rect && Number(rect.version) === 1) {
    policy.hasPolicy = true;
    policy.blockRouting = !!rect.route;
    policy.blockVia = !!rect.via;
    policy.blockCopper = !!rect.copper;
    policy.blockPlace = !!rect.footprint;
    policy.blockPads = true;
    return policy;
  }

  const rules = obj.keepoutRules;
  if (rules == null || rules === "") return policy;
  if (typeof rules !== "string") return policy;
  policy.hasPolicy = true;
  // 显式策略默认不阻挡，再按键值打开。
  policy.blockRouting = false;
  policy.blockVia = false;
  policy.blockCopper = false;
  policy.blockPlace = false;
  policy.blockPads = false;
  const isBlock = (val) => {
    const v = String(val || "").trim().toLowerCase();
    return !(v === "" || v === "allowed" || v === "allow" || v === "none" || v === "false" || v === "no" || v === "0");
  };
  for (const part of rules.split(";")) {
    const pos = part.indexOf("=");
    if (pos < 0) continue;
    const key = part.slice(0, pos).trim().toLowerCase();
    const val = part.slice(pos + 1).trim();
    const blocked = isBlock(val);
    if (["tracks", "routing", "route", "routelayer"].includes(key)) policy.blockRouting = blocked;
    else if (["vias", "via", "vialayer"].includes(key)) policy.blockVia = blocked;
    else if (["copperpour", "copper", "copperlayer"].includes(key)) policy.blockCopper = blocked;
    else if (["footprints", "placement", "components", "componentlayer"].includes(key)) policy.blockPlace = blocked;
    else if (["pads", "pad"].includes(key)) policy.blockPads = blocked;
  }
  return policy;
}

function keepoutBlocks(itemType, area) {
  if (!area.policy || !area.policy.hasPolicy) return true;
  if (itemType === "Track") return area.policy.blockRouting;
  if (String(itemType).includes("Via")) return area.policy.blockVia;
  if (itemType === "Copper") return area.policy.blockCopper;
  if (String(itemType).includes("Pin")) return area.policy.blockPads;
  return true;
}

/**
 * 按 figure_type 装载区域外形。
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {number} figureType 1=Keepin 2=Keepout 3=Board outline
 * @param {string} typeName 报告类型名
 * @param {{ cavityOnly?: boolean, cutoutVoids?: boolean, layerFilter?: (layerId:number)=>boolean }} [opts]
 */
function loadAreasByType(db, figureType, typeName, opts = {}) {
  if (!hasTable(db, "area_figure") || !hasTable(db, "area_figure_contour") || !hasTable(db, "area_figure_segment")) {
    return [];
  }
  const hasRaw = hasColumn(db, "area_figure", "raw_geom_json");
  const hasUsage = hasColumn(db, "area_figure", "usage_raw");
  const conductors = figureType === 2 ? conductorLayers(db) : [];
  const figs = safeAll(
    db,
    `SELECT CAST(id AS TEXT) AS oid, figure_type, layer_id, coalesce(figure_name,'') AS figure_name
            ${hasRaw ? ", raw_geom_json" : ", '' AS raw_geom_json"}
            ${hasUsage ? ", usage_raw" : ", '' AS usage_raw"}
     FROM area_figure WHERE figure_type=? ORDER BY id`,
    [figureType],
  );
  const out = [];
  for (const fig of figs) {
    const layerId = num(fig.layer_id);
    if (opts.cavityOnly && layerId !== CAVITY_LAYER) continue;
    if (opts.layerFilter && !opts.layerFilter(layerId)) continue;
    const contours = safeAll(
      db,
      "SELECT CAST(id AS TEXT) AS cid, contour_type FROM area_figure_contour WHERE area_figure_id=? ORDER BY seq_no, id",
      [fig.oid],
    );
    const outlines = [];
    const holes = [];
    for (const c of contours) {
      // Board cutout：只取 VOID（contour_type=2）作挖空障碍；Cavity 外环+孔都要。
      const ctype = num(c.contour_type);
      if (opts.cutoutVoids && ctype !== 2) continue;
      const segs = safeAll(
        db,
        "SELECT segment_type, x1, y1, x2, y2, cx, cy, radius, clockwise FROM area_figure_segment WHERE contour_id=? ORDER BY seq_no, id",
        [c.cid],
      );
      const ring = segmentsToRing(segs);
      if (!ring) continue;
      if (opts.cavityOnly && ctype === 2) holes.push(ring);
      else if (opts.cutoutVoids) outlines.push(ring);
      else if (ctype === 2) holes.push(ring);
      else outlines.push(ring);
    }
    if (!outlines.length) continue;
    const policy = figureType === 2 ? parseKeepoutPolicy(fig.raw_geom_json) : null;
    const item = finishItem(
      {
        objectId: fig.oid,
        objectType: "Area Figure",
        type: typeName,
        layerId,
        layerFrom: 0,
        layerTo: 1000,
        layerName: typeName,
        netId: 0,
        netName: "",
        ruleType:
          typeName === "Cavity"
            ? DesignRuleObjectType.eCavity
            : typeName === "Board cutout" || typeName === "Cutout"
              ? DesignRuleObjectType.eCutout
              : typeName === "Keepin"
                ? DesignRuleObjectType.eKeepin
                : DesignRuleObjectType.eNone,
        policy,
        layerIds: figureType === 2 ? keepoutLayerIds(layerId, fig.usage_raw, conductors) : null,
        shape: { parts: [{ t: "poly", rings: outlines, holes }] },
      },
      shapeBox,
    );
    out.push(item);
  }
  return out;
}

function loadKeepins(db) {
  return loadAreasByType(db, 1, "Keepin");
}

function loadKeepouts(db) {
  return loadAreasByType(db, 2, "Keepout");
}

/** Board outline 的 VOID 轮廓作为 Cutout 障碍。 */
function loadCutouts(db) {
  return loadAreasByType(db, 3, "Board cutout", { cutoutVoids: true });
}

/** Cavity 制造层区域。 */
function loadCavities(db) {
  return loadAreasByType(db, 3, "Cavity", { cavityOnly: true }).concat(
    loadAreasByType(db, 0, "Cavity", { cavityOnly: true }),
  );
}

function isRouteKeepin(area) {
  return area.layerId === ROUTE_KEEPIN_LAYER || /route/i.test(String(area.type || ""));
}

module.exports = {
  CAVITY_LAYER,
  ROUTE_KEEPIN_LAYER,
  keepoutAppliesTo,
  segmentsToRing,
  parseKeepoutPolicy,
  keepoutBlocks,
  loadAreasByType,
  loadKeepins,
  loadKeepouts,
  loadCutouts,
  loadCavities,
  isRouteKeepin,
};
