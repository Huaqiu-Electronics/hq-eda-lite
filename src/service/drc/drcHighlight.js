/**
 * @file drcHighlight.js
 * @brief 返回选中 DRC 条目两侧对象的实际几何，坐标单位为 mm。
 */
"use strict";

const crypto = require("node:crypto");

const MAX_SNAPSHOTS = 3;
/** @type {Map<string, any>} */
const snapshots = new Map();

function key(type, id) {
  return `${type}:${id}`;
}

function createSnapshot(items, rows) {
  const wanted = new Set();
  for (const row of rows || []) {
    if (row.objectTypeA) wanted.add(key(row.objectTypeA, row.objectIdA));
    if (row.objectTypeB) wanted.add(key(row.objectTypeB, row.objectIdB));
  }
  const map = new Map();
  for (const item of items || []) {
    const k = key(item.objectType, item.objectId);
    if (!wanted.has(k)) continue;
    if (!map.has(k)) map.set(k, []);
    map.get(k).push({
      layerFrom: item.layerFrom,
      layerTo: item.layerTo,
      shape: item.shape,
    });
  }
  return { map, extra: new Map() };
}

function saveSnapshot(sid, board, snapshot) {
  const id = crypto.randomBytes(12).toString("hex");
  snapshots.set(id, { sid, board, snapshot });
  while (snapshots.size > MAX_SNAPSHOTS) {
    snapshots.delete(snapshots.keys().next().value);
  }
  return id;
}

function getSnapshot(id, sid, board) {
  const entry = snapshots.get(String(id || ""));
  if (!entry || entry.sid !== sid || entry.board !== board) return null;
  snapshots.delete(id);
  snapshots.set(id, entry);
  return entry.snapshot;
}

function serialize(item) {
  const mm = (v) => Number(v) / 1e6;
  const ring = (r) => (r || []).map((p) => [mm(p.x), mm(p.y)]);
  const parts = [];
  for (const p of item.shape?.parts || []) {
    if (p.t === "cap") {
      parts.push({ t: "cap", ax: mm(p.ax), ay: mm(p.ay), bx: mm(p.bx), by: mm(p.by), r: mm(p.r) });
    } else if (p.t === "poly") {
      parts.push({ t: "poly", rings: (p.rings || []).map(ring), holes: (p.holes || []).map(ring) });
    }
  }
  return parts;
}

function extraItems(snapshot, db, category) {
  if (snapshot.extra.has(category)) return snapshot.extra.get(category);
  const areas = require("./drcAreaLoad");
  let items = [];
  if (category === "Hole") {
    const { loadHoles } = require("./DrcHoleCheck");
    items = loadHoles(db).map((h) => ({
      objectId: h.id,
      objectType: "Hole",
      layerFrom: h.fromLayer,
      layerTo: h.toLayer,
      shape: { parts: [{ t: "cap", ax: h.x, ay: h.y, bx: h.x, by: h.y, r: h.radius }] },
    }));
  } else if (category === "Route keepout") items = areas.loadKeepouts(db);
  else if (category === "Route keepin") items = areas.loadKeepins(db);
  else if (category === "Board cutout") items = areas.loadCutouts(db);
  else if (category === "Cavity") items = areas.loadCavities(db);
  snapshot.extra.set(category, items);
  return items;
}

function categoryOf(row, type) {
  if (type === "Hole") return "Hole";
  if (type === "Area Figure") return String(row.type || "") || "Area Figure";
  return "";
}

function hasObject(row, side) {
  const type = row["objectType" + side];
  const id = row["objectId" + side];
  return !!type && id != null && id !== "";
}

function needsDatabase(snapshot, row) {
  if (!snapshot) return true;
  for (const side of ["A", "B"]) {
    if (!hasObject(row, side)) continue;
    const type = row["objectType" + side];
    const category = categoryOf(row, type);
    if (category) {
      if (!snapshot.extra.has(category)) return true;
    } else if (!snapshot.map.has(key(type, row["objectId" + side]))) {
      return true;
    }
  }
  return false;
}

function loadMissing(snapshot, db, row) {
  const d = require("./DrcDiffCheck");
  const missing = new Set();
  for (const side of ["A", "B"]) {
    if (!hasObject(row, side)) continue;
    const type = String(row["objectType" + side]);
    if (!categoryOf(row, type) && !snapshot.map.has(key(type, row["objectId" + side]))) missing.add(type);
  }
  if (!missing.size) return;
  const { loadNames } = require("./drcCommon");
  const names = loadNames(db);
  /** @type {any[]} */
  const items = [];
  if (missing.has("Track")) d.loadTracks(db, names, items);
  if ([...missing].some((t) => t.includes("Via"))) d.loadVias(db, names, items);
  if ([...missing].some((t) => t.includes("Pin"))) d.loadPins(db, names, items);
  if (missing.has("Copper")) d.loadCopper(db, names, items);
  const wantedRows = [];
  for (const type of missing) {
    for (const item of items) {
      if (item.objectType === type) {
        wantedRows.push({ objectTypeA: item.objectType, objectIdA: item.objectId });
      }
    }
  }
  const loaded = createSnapshot(items, wantedRows);
  for (const [k, v] of loaded.map) snapshot.map.set(k, v);
}

function highlightObjects(snapshot, db, row) {
  if (db) loadMissing(snapshot, db, row);
  const objects = [];
  for (const side of ["A", "B"]) {
    if (!hasObject(row, side)) continue;
    const type = String(row["objectType" + side]);
    const id = row["objectId" + side];
    const category = categoryOf(row, type);
    const candidates = category
      ? extraItems(snapshot, db, category).filter((it) => String(it.objectId) === String(id))
      : snapshot.map.get(key(type, id)) || [];
    let selected = candidates;
    if (!category && row.layerId != null && row.layerId !== "") {
      const layer = Number(row.layerId);
      const matching = candidates.filter((it) => {
        const a = Number(it.layerFrom), b = Number(it.layerTo);
        return layer >= Math.min(a, b) && layer <= Math.max(a, b);
      });
      if (matching.length) selected = matching;
    }
    objects.push({
      side,
      type,
      parts: selected.flatMap(serialize),
    });
  }
  return objects;
}

module.exports = {
  createSnapshot,
  saveSnapshot,
  getSnapshot,
  needsDatabase,
  highlightObjects,
};
