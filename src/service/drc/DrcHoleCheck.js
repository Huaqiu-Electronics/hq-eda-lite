/**
 * @file DrcHoleCheck.js
 * @brief 钻孔与铜皮间距（Hole），对齐 PCB_V5 DrcHoleCheck 的 Hole-Copper 分支。
 */

"use strict";

const { requireReadableCopper } = require("./drcCopper");

const { DesignRuleService, DesignRuleObjectType } = require("../DesignRuleService");
const { ObjectService } = require("../ObjectService");
const { pointSeg } = require("./drcGeometry");
const {
  DBU_PER_MM,
  DEFAULT_SETTINGS,
  hasTable,
  hasColumn,
  safeAll,
  num,
  boardSpaceMm,
  ptMm,
  loadNames,
} = require("./drcCommon");
const { segmentsToRing } = require("./DrcDiffCheck");
const { buildRTree, queryNeighbors } = require("./drcRtree");

const TYPE_NAME = "Hole";

function layerOverlap(fromA, toA, fromB, toB) {
  if (!fromA || !toA || !fromB || !toB) return true;
  let a0 = fromA;
  let a1 = toA;
  let b0 = fromB;
  let b1 = toB;
  if (a0 > a1) [a0, a1] = [a1, a0];
  if (b0 > b1) [b0, b1] = [b1, b0];
  return Math.max(a0, b0) <= Math.min(a1, b1);
}

/** 装载过孔钻孔（优先 drill_geometry / padstack，回退 bbox）。 */
function loadHoles(db) {
  if (!hasTable(db, "via")) return [];
  const idCol = hasColumn(db, "via", "id") ? "id" : hasColumn(db, "via", "via_id") ? "via_id" : "";
  const xCol = hasColumn(db, "via", "x_mm") ? "x_mm" : hasColumn(db, "via", "center_x") ? "center_x" : "";
  const yCol = hasColumn(db, "via", "y_mm") ? "y_mm" : hasColumn(db, "via", "center_y") ? "center_y" : "";
  if (!idCol || !xCol || !yCol) return [];

  const layerFrom = hasColumn(db, "via", "layer_from_id")
    ? "coalesce(v.layer_from_id,0)"
    : "0";
  const layerTo = hasColumn(db, "via", "layer_to_id") ? "coalesce(v.layer_to_id,0)" : "0";
  const padCol = hasColumn(db, "via", "padstackdef_id")
    ? "padstackdef_id"
    : hasColumn(db, "via", "padstack_def_id")
      ? "padstack_def_id"
      : "";

  const drillParts = [];
  if (hasColumn(db, "via", "drill")) drillParts.push("coalesce(v.drill,0)");
  if (hasColumn(db, "via", "diameter")) drillParts.push("coalesce(v.diameter,0)");

  let joinSql = "";
  if (
    padCol &&
    hasTable(db, "object_node") &&
    hasTable(db, "drill_geometry") &&
    hasColumn(db, "drill_geometry", "diameter")
  ) {
    joinSql += `LEFT JOIN object_node psn ON psn.object_id=v.${padCol} LEFT JOIN object_node dn ON dn.parent_node_id=psn.id LEFT JOIN drill_geometry d ON d.id=dn.object_id `;
    drillParts.push("coalesce(d.diameter,0)");
    if (hasColumn(db, "drill_geometry", "diameter_mm")) drillParts.push("coalesce(d.diameter_mm,0)");
  }
  if (padCol && hasTable(db, "padstack_def") && hasColumn(db, "padstack_def", "drill_diameter")) {
    joinSql += `LEFT JOIN padstack_def pd ON pd.id=v.${padCol} `;
    drillParts.push("coalesce(pd.drill_diameter,0)");
  }

  const fallback = [];
  if (
    hasColumn(db, "via", "bbox_min_x") &&
    hasColumn(db, "via", "bbox_max_x") &&
    hasColumn(db, "via", "bbox_min_y") &&
    hasColumn(db, "via", "bbox_max_y")
  ) {
    fallback.push("coalesce(v.bbox_max_x-v.bbox_min_x,0)", "coalesce(v.bbox_max_y-v.bbox_min_y,0)");
  }
  if (!drillParts.length && !fallback.length) return [];

  const realDrill =
    drillParts.length > 1 ? `max(max(${drillParts.join(",")}))` : drillParts.length === 1 ? `max(${drillParts[0]})` : "";
  const bboxDrill =
    fallback.length > 1 ? `max(max(${fallback.join(",")}))` : fallback.length === 1 ? `max(${fallback[0]})` : "";
  const drillExpr = !realDrill ? bboxDrill : !bboxDrill ? realDrill : `coalesce(nullif(${realDrill},0),${bboxDrill})`;

  const sql =
    `SELECT v.${idCol} AS oid, v.${xCol} AS x, v.${yCol} AS y, ${drillExpr} AS drill, ${layerFrom} AS lf, ${layerTo} AS lt ` +
    `FROM via v ${joinSql} GROUP BY v.${idCol} HAVING ${drillExpr}>0 ORDER BY v.${idCol} LIMIT 10000`;

  return safeAll(db, sql).map((r) => ({
    id: String(r.oid),
    x: num(r.x),
    y: num(r.y),
    radius: num(r.drill) * 0.5,
    fromLayer: num(r.lf),
    toLayer: num(r.lt),
  }));
}

/** 铜岛外环与孔边（对齐 HoleWorker::loadCopper）。 */
function loadCopperEdges(db) {
  if (!hasTable(db, "copper_pour")) return [];
  const objects = new ObjectService(db);
  const edges = [];
  for (const pour of safeAll(db, "SELECT CAST(id AS TEXT) AS oid, layer_id FROM copper_pour")) {
    let regions;
    try {
      regions = objects.getPtOfCopperId(pour.oid, db);
    } catch {
      continue;
    }
    const pushRing = (ring) => {
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i];
        const b = ring[(i + 1) % ring.length];
        edges.push({
          id: pour.oid,
          layer: num(pour.layer_id),
          x1: a.x,
          y1: a.y,
          x2: b.x,
          y2: b.y,
        });
      }
    };
    for (const region of regions || []) {
      const outer = segmentsToRing(region.vecOutlines || []);
      if (outer) pushRing(outer);
      for (const h of region.vecHoles || []) {
        const ring = segmentsToRing(h);
        if (ring) pushRing(ring);
      }
    }
  }
  return edges;
}

/**
 * @param {import("node:sqlite").DatabaseSync} db
 * @param {{ settings?: object }} [options]
 */
function runDrcHole(db, options = {}) {
  requireReadableCopper(db);
  const started = Date.now();
  const settings = { ...DEFAULT_SETTINGS, ...(options.settings || {}) };
  const designRule = new DesignRuleService(db);
  const copperRule = boardSpaceMm(db, designRule, DesignRuleObjectType.eHole, DesignRuleObjectType.eCopper);
  const holes = loadHoles(db);
  const names = loadNames(db);
  /** @type {object[]} */
  const rows = [];

  if (copperRule == null || !(copperRule >= 0) || !holes.length) {
    return { ok: true, type: TYPE_NAME, rows, holes: holes.length, elapsedMs: Date.now() - started };
  }

  const edges = loadCopperEdges(db);
  const pours = [];
  const pourIndex = new Map();
  for (const edge of edges) {
    let pour = pourIndex.get(edge.id);
    if (!pour) {
      pour = {
        id: edge.id,
        layer: edge.layer,
        minX: Math.min(edge.x1, edge.x2),
        minY: Math.min(edge.y1, edge.y2),
        maxX: Math.max(edge.x1, edge.x2),
        maxY: Math.max(edge.y1, edge.y2),
        edges: [],
      };
      pourIndex.set(edge.id, pour);
      pours.push(pour);
    } else {
      pour.minX = Math.min(pour.minX, edge.x1, edge.x2);
      pour.minY = Math.min(pour.minY, edge.y1, edge.y2);
      pour.maxX = Math.max(pour.maxX, edge.x1, edge.x2);
      pour.maxY = Math.max(pour.maxY, edge.y1, edge.y2);
    }
    pour.edges.push(edge);
  }
  const tree = buildRTree(pours);
  const ruleDbu = copperRule * DBU_PER_MM;
  for (const hole of holes) {
    let best = null;
    const holeBox = {
      minX: hole.x - hole.radius,
      minY: hole.y - hole.radius,
      maxX: hole.x + hole.radius,
      maxY: hole.y + hole.radius,
    };
    const nearby = queryNeighbors(tree, holeBox, ruleDbu);
    const seenPour = new Set();
    for (const idx of nearby) {
      if (seenPour.has(idx)) continue;
      seenPour.add(idx);
      for (const edge of pours[idx].edges) {
        if (!layerOverlap(hole.fromLayer, hole.toLayer, edge.layer, edge.layer)) continue;
        const hit = pointSeg(hole.x, hole.y, edge.x1, edge.y1, edge.x2, edge.y2);
        const actualDbu = hit.d - hole.radius;
        const actualMm = actualDbu / DBU_PER_MM;
        if (actualMm >= copperRule - 1e-9) continue;
        if (!best || actualMm < best.actualMm) {
          best = {
            edge,
            actualMm,
            ax: hole.x,
            ay: hole.y,
            bx: hit.x,
            by: hit.y,
          };
        }
      }
    }
    if (!best) continue;
    rows.push({
      type: TYPE_NAME,
      object: `hole:${hole.id} / copper:${best.edge.id}`,
      netA: "",
      netB: "",
      refDesA: "",
      refDesB: "",
      layer: names.layers.get(best.edge.layer) || String(best.edge.layer || ""),
      layerId: best.edge.layer,
      actualValue: best.actualMm.toFixed(4),
      ruleValue: copperRule.toFixed(4),
      level: best.actualMm < copperRule * 0.5 ? "High" : "Medium",
      coordinate: `${ptMm(best.ax, best.ay)}-${ptMm(best.bx, best.by)}`,
      status: "Unmodified",
      objectIdA: hole.id,
      objectIdB: best.edge.id,
      objectTypeA: "Hole",
      objectTypeB: "Copper",
      pointA: ptMm(best.ax, best.ay),
      pointB: ptMm(best.bx, best.by),
      ax: best.ax / DBU_PER_MM,
      ay: best.ay / DBU_PER_MM,
      bx: best.bx / DBU_PER_MM,
      by: best.by / DBU_PER_MM,
    });
  }

  return {
    ok: true,
    type: TYPE_NAME,
    rows,
    holes: holes.length,
    copperEdges: edges.length,
    ruleMm: copperRule,
    settings,
    elapsedMs: Date.now() - started,
  };
}

module.exports = { runDrcHole, TYPE_NAME, loadHoles };
