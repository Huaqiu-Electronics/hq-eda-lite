/**
 * @file DrcIsoCheck.js
 * @brief 孤铜检查：对齐 PCB_V5 IsolatedCopperDetector。
 *
 * 语义：铜皮连通分量必须到达同网络 Pin；无网络铜皮直接视为孤铜。
 * Track / Via / Copper 只作中间节点，Pin 才是有效根。
 *
 * Lite 工程的 connectivity_edge 使用 srcType/dstType 接触点表，且常常为空；
 * 因此在对象级连通图之外，用同网导体几何接触（贴边 0.1 mm）补全连通分量。
 */

"use strict";

const { hasTable, hasColumn, safeAll, num, DBU_PER_MM } = require("./drcCommon");
const { loadConductors } = require("./DrcDiffCheck");
const { shapeDistance, inPoly } = require("./drcGeometry");

const TYPE_NAME = "Isolated copper";
const SNAP_DBU = 0.1 * DBU_PER_MM;
const CELL_DBU = 5 * DBU_PER_MM;

function nodeKey(type, id) {
  let normalized = String(type || "").trim().toLowerCase();
  if (normalized === "copper_pour" || normalized === "shape_anchor") normalized = "copper";
  else if (normalized === "trace_endpoint" || normalized === "trace_segment") normalized = "track";
  else if (normalized === "component_pin") normalized = "pin";
  return `${normalized}:${id}`;
}

function loadCoppers(db) {
  const coord = (column) =>
    hasColumn(db, "copper_pour", column) ? `coalesce(p.${column},0)` : "0";
  const teardrop = hasColumn(db, "copper_pour", "is_teardrop")
    ? " WHERE coalesce(p.is_teardrop,0)=0"
    : "";
  return safeAll(
    db,
    `SELECT CAST(p.id AS TEXT) AS id, coalesce(p.net_id,0) AS net_id, p.layer_id, coalesce(n.netname,'') AS netname,
            coalesce(l.logical_layer_name,l.cad_layer_name,cast(p.layer_id as text),'') AS layer_name,
            coalesce(p.figure_name,'') AS figure_name,
            ${coord("min_x")} AS min_x, ${coord("min_y")} AS min_y,
            ${coord("max_x")} AS max_x, ${coord("max_y")} AS max_y
     FROM copper_pour p
     LEFT JOIN constraint_net n ON n.id=p.net_id
     LEFT JOIN layer l ON l.layer_id=p.layer_id
     ${teardrop}
     ORDER BY p.id`,
  ).map((r) => ({
    id: String(r.id),
    netId: num(r.net_id),
    layerId: num(r.layer_id),
    netName: String(r.netname || ""),
    layerName: String(r.layer_name || ""),
    objectName: String(r.figure_name || ""),
    minX: num(r.min_x),
    minY: num(r.min_y),
    maxX: num(r.max_x),
    maxY: num(r.max_y),
  }));
}

/** 读取对象级连通边；V5 五列契约或空表都返回可用边列表。 */
function loadEdges(db) {
  if (!hasTable(db, "connectivity_edge")) return [];
  const v5 =
    hasColumn(db, "connectivity_edge", "net_id") &&
    hasColumn(db, "connectivity_edge", "src_type") &&
    hasColumn(db, "connectivity_edge", "src_id") &&
    hasColumn(db, "connectivity_edge", "dst_type") &&
    hasColumn(db, "connectivity_edge", "dst_id");
  if (!v5) return [];
  const edges = [];
  for (const r of safeAll(
    db,
    "SELECT coalesce(net_id,0) AS net_id, src_type, src_id, dst_type, dst_id FROM connectivity_edge",
  )) {
    const first = nodeKey(r.src_type, num(r.src_id));
    const second = nodeKey(r.dst_type, num(r.dst_id));
    if (first !== second) edges.push({ netId: num(r.net_id), first, second });
  }
  return edges;
}

function overlapLayer(a, b) {
  const lo = Math.max(Math.min(a.layerFrom, a.layerTo), Math.min(b.layerFrom, b.layerTo));
  const hi = Math.min(Math.max(a.layerFrom, a.layerTo), Math.max(b.layerFrom, b.layerTo));
  return lo <= hi;
}

function aabbNear(a, b, snap) {
  return !(a.maxX + snap < b.minX || b.maxX + snap < a.minX || a.maxY + snap < b.minY || b.maxY + snap < a.minY);
}

function shapesTouch(a, b, snap) {
  if (!aabbNear(a, b, snap)) return false;
  const gap = shapeDistance(a.shape, b.shape, snap);
  return gap.ok && gap.d <= snap;
}

function cellRange(minV, maxV) {
  const lo = Math.floor(minV / CELL_DBU);
  const hi = Math.floor(maxV / CELL_DBU);
  return [lo, hi];
}

function buildSpatial(items) {
  /** @type {Map<string, number[]>} */
  const grid = new Map();
  for (const it of items) {
    const idx = it._idx;
    const [x0, x1] = cellRange(it.minX - SNAP_DBU, it.maxX + SNAP_DBU);
    const [y0, y1] = cellRange(it.minY - SNAP_DBU, it.maxY + SNAP_DBU);
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        const key = `${it.netId}|${x}|${y}`;
        let list = grid.get(key);
        if (!list) grid.set(key, (list = []));
        list.push(idx);
      }
    }
  }
  return grid;
}

function queryNeighbors(grid, item) {
  const seen = new Set();
  const out = [];
  const [x0, x1] = cellRange(item.minX - SNAP_DBU, item.maxX + SNAP_DBU);
  const [y0, y1] = cellRange(item.minY - SNAP_DBU, item.maxY + SNAP_DBU);
  for (let x = x0; x <= x1; x++) {
    for (let y = y0; y <= y1; y++) {
      const list = grid.get(`${item.netId}|${x}|${y}`);
      if (!list) continue;
      for (const idx of list) {
        if (seen.has(idx)) continue;
        seen.add(idx);
        out.push(idx);
      }
    }
  }
  return out;
}

function graphReachesPin(copper, edges, adjacency) {
  if (copper.netId <= 0) return false;
  const pending = [nodeKey("copper", copper.id)];
  const visited = new Set();
  while (pending.length) {
    const current = pending.pop();
    if (visited.has(current)) continue;
    visited.add(current);
    if (current.startsWith("pin:")) return true;
    const idxs = adjacency.get(current) || [];
    for (const index of idxs) {
      const edge = edges[index];
      if (edge.netId !== 0 && edge.netId !== copper.netId) continue;
      const next = edge.first === current ? edge.second : edge.first;
      if (!visited.has(next)) pending.push(next);
    }
  }
  return false;
}

function geomReachesPin(copperItem, items, grid) {
  if (!copperItem || copperItem.netId <= 0) return false;
  const pending = [copperItem._idx];
  const visited = new Set();
  while (pending.length) {
    const index = pending.pop();
    if (visited.has(index)) continue;
    visited.add(index);
    const current = items[index];
    if (String(current.objectType || "").includes("Pin")) return true;
    for (const next of queryNeighbors(grid, current)) {
      if (visited.has(next) || next === index) continue;
      const other = items[next];
      if (other.netId !== current.netId) continue;
      if (!overlapLayer(current, other)) continue;
      if (!shapesTouch(current, other, SNAP_DBU)) continue;
      pending.push(next);
    }
  }
  return false;
}

/** 在铜皮材料上取定位点（毫米），避免大铜皮包围盒中心落在空洞或板心。 */
function copperAnchorMm(shape, fallbackX, fallbackY) {
  if (!shape || !Array.isArray(shape.parts)) {
    return { x: fallbackX / DBU_PER_MM, y: fallbackY / DBU_PER_MM };
  }
  for (const part of shape.parts) {
    if (part.t !== "poly" || !part.rings || !part.rings[0] || part.rings[0].length < 3) continue;
    const ring = part.rings[0];
    let sx = 0;
    let sy = 0;
    for (const pt of ring) {
      sx += pt.x;
      sy += pt.y;
    }
    const cx = sx / ring.length;
    const cy = sy / ring.length;
    if (inPoly(cx, cy, part)) return { x: cx / DBU_PER_MM, y: cy / DBU_PER_MM };
    for (const pt of ring) {
      const mx = (pt.x + cx) / 2;
      const my = (pt.y + cy) / 2;
      if (inPoly(mx, my, part)) return { x: mx / DBU_PER_MM, y: my / DBU_PER_MM };
    }
    return { x: ring[0].x / DBU_PER_MM, y: ring[0].y / DBU_PER_MM };
  }
  return { x: fallbackX / DBU_PER_MM, y: fallbackY / DBU_PER_MM };
}

/**
 * @param {import("node:sqlite").DatabaseSync} db
 * @returns {{ ok: true, type: string, rows: object[], findings: number, elapsedMs: number }}
 */
function runDrcIsoCopper(db) {
  const started = Date.now();
  if (!hasTable(db, "copper_pour")) {
    return { ok: true, type: TYPE_NAME, rows: [], findings: 0, elapsedMs: Date.now() - started };
  }
  const coppers = loadCoppers(db);
  const edges = loadEdges(db);
  /** @type {Map<string, number[]>} */
  const adjacency = new Map();
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    if (!adjacency.has(e.first)) adjacency.set(e.first, []);
    if (!adjacency.has(e.second)) adjacency.set(e.second, []);
    adjacency.get(e.first).push(i);
    adjacency.get(e.second).push(i);
  }

  const { items } = loadConductors(db);
  items.forEach((it, i) => {
    it._idx = i;
  });
  const byCopperId = new Map();
  for (const it of items) {
    if (it.objectType === "Copper") byCopperId.set(String(it.objectId), it);
  }
  const grid = buildSpatial(items.filter((it) => it.netId > 0));

  const findings = [];
  for (const copper of coppers) {
    if (copper.netId <= 0) {
      findings.push(copper);
      continue;
    }
    if (graphReachesPin(copper, edges, adjacency)) continue;
    const item = byCopperId.get(copper.id);
    if (item && geomReachesPin(item, items, grid)) continue;
    findings.push(copper);
  }
  findings.sort((a, b) => a.minX - b.minX || a.minY - b.minY || String(a.id).localeCompare(String(b.id)));

  const rows = findings.map((copper) => {
    const item = byCopperId.get(copper.id);
    const anchor = copperAnchorMm(
      item && item.shape,
      (copper.minX + copper.maxX) / 2,
      (copper.minY + copper.maxY) / 2,
    );
    return {
      type: TYPE_NAME,
      object: copper.objectName || `copper:${copper.id}`,
      netA: copper.netName,
      netB: "",
      refDesA: "",
      refDesB: "",
      layer: copper.layerName,
      actualValue: "",
      level: "Low",
      ruleValue: "",
      coordinate: `(${anchor.x.toFixed(4)},${anchor.y.toFixed(4)})`,
      status: "Unmodified",
      objectIdA: copper.id,
      objectIdB: "",
      objectTypeA: "Copper",
      objectTypeB: "",
      layerId: copper.layerId,
      ax: anchor.x,
      ay: anchor.y,
      bx: anchor.x,
      by: anchor.y,
    };
  });

  return {
    ok: true,
    type: TYPE_NAME,
    rows,
    findings: findings.length,
    elapsedMs: Date.now() - started,
  };
}

module.exports = { runDrcIsoCopper, TYPE_NAME };
