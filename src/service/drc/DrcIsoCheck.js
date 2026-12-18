/**
 * @file DrcIsoCheck.js
 * @brief 孤铜检查：对齐 PCB_V5 IsolatedCopperDetector + DrcIsoCheck。
 *
 * 语义：铜皮连通分量必须到达同网络 Pin；无网络铜皮直接视为孤铜。
 * Track / Via / Copper 只作中间节点，Pin 才是有效根。
 */

"use strict";

const { hasTable, hasColumn, safeAll, num } = require("./drcCommon");

const TYPE_NAME = "Isolated copper";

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
  return safeAll(
    db,
    `SELECT p.id, coalesce(p.net_id,0) AS net_id, p.layer_id, coalesce(n.netname,'') AS netname,
            coalesce(l.logical_layer_name,l.cad_layer_name,cast(p.layer_id as text),'') AS layer_name,
            coalesce(p.figure_name,'') AS figure_name,
            ${coord("min_x")} AS min_x, ${coord("min_y")} AS min_y,
            ${coord("max_x")} AS max_x, ${coord("max_y")} AS max_y
     FROM copper_pour p
     LEFT JOIN constraint_net n ON n.id=p.net_id
     LEFT JOIN layer l ON l.layer_id=p.layer_id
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

function loadEdges(db) {
  if (!hasTable(db, "connectivity_edge")) return [];
  for (const col of ["net_id", "src_type", "src_id", "dst_type", "dst_id"]) {
    if (!hasColumn(db, "connectivity_edge", col)) return [];
  }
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

function reachesPin(copper, edges, adjacency) {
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

  const findings = [];
  for (const copper of coppers) {
    if (reachesPin(copper, edges, adjacency)) continue;
    findings.push(copper);
  }
  findings.sort((a, b) => a.minX - b.minX || a.minY - b.minY || String(a.id).localeCompare(String(b.id)));

  const rows = findings.map((copper) => ({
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
    coordinate: "",
    status: "Unmodified",
    objectIdA: copper.id,
    objectIdB: "",
    objectTypeA: "Copper",
    objectTypeB: "",
    ax: (copper.minX + copper.maxX) / 2 / 1e6,
    ay: (copper.minY + copper.maxY) / 2 / 1e6,
    bx: (copper.minX + copper.maxX) / 2 / 1e6,
    by: (copper.minY + copper.maxY) / 2 / 1e6,
  }));

  return {
    ok: true,
    type: TYPE_NAME,
    rows,
    findings: findings.length,
    elapsedMs: Date.now() - started,
  };
}

module.exports = { runDrcIsoCopper, TYPE_NAME };
