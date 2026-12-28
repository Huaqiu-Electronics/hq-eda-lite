/**
 * @file drcPack.js
 * @brief 把 DRC 几何打成 SharedArrayBuffer，避免工作线程反复克隆顶点对象。
 */

"use strict";

function countShapePoints(shape) {
  let n = 0;
  for (const p of (shape && shape.parts) || []) {
    if (p.t === "cap") continue;
    for (const ring of p.rings || []) n += ring.length;
    for (const ring of p.holes || []) n += ring.length;
  }
  return n;
}

function packShape(shape, coords, cursor) {
  const parts = [];
  for (const p of (shape && shape.parts) || []) {
    if (p.t === "cap") {
      parts.push({ t: "cap", ax: p.ax, ay: p.ay, bx: p.bx, by: p.by, r: p.r });
      continue;
    }
    const packRings = (rings) => {
      const out = [];
      for (const ring of rings || []) {
        const start = cursor.i;
        for (const pt of ring) {
          coords[cursor.i * 2] = pt.x;
          coords[cursor.i * 2 + 1] = pt.y;
          cursor.i++;
        }
        out.push({ start, count: ring.length });
      }
      return out;
    };
    parts.push({ t: "poly", rings: packRings(p.rings), holes: packRings(p.holes) });
  }
  return { parts };
}

function unpackRing(coords, spec) {
  const ring = new Array(spec.count);
  let k = spec.start * 2;
  for (let i = 0; i < spec.count; i++) {
    ring[i] = { x: coords[k++], y: coords[k++] };
  }
  return ring;
}

function unpackShape(shape, coords) {
  const parts = [];
  for (const p of (shape && shape.parts) || []) {
    if (p.t === "cap") {
      parts.push({ t: "cap", ax: p.ax, ay: p.ay, bx: p.bx, by: p.by, r: p.r });
      continue;
    }
    parts.push({
      t: "poly",
      rings: (p.rings || []).map((r) => unpackRing(coords, r)),
      holes: (p.holes || []).map((r) => unpackRing(coords, r)),
    });
  }
  return { parts };
}

function packScene(items, areas) {
  let points = 0;
  for (const it of items || []) points += countShapePoints(it.shape);
  for (const it of areas || []) points += countShapePoints(it.shape);
  const sab = new SharedArrayBuffer(points * 16);
  const coords = new Float64Array(sab);
  const cursor = { i: 0 };
  const packedItems = (items || []).map((it) => ({
    minX: it.minX,
    minY: it.minY,
    maxX: it.maxX,
    maxY: it.maxY,
    frame: it.frame || null,
    shape: packShape(it.shape, coords, cursor),
  }));
  const packedAreas = (areas || []).map((it) => ({
    minX: it.minX,
    minY: it.minY,
    maxX: it.maxX,
    maxY: it.maxY,
    shape: packShape(it.shape, coords, cursor),
  }));
  return { sab, items: packedItems, areas: packedAreas };
}

function unpackScene(data) {
  const coords = new Float64Array(data.sab);
  const items = (data.items || []).map((it) => ({
    ...it,
    shape: unpackShape(it.shape, coords),
  }));
  const areas = (data.areas || []).map((it) => ({
    ...it,
    shape: unpackShape(it.shape, coords),
  }));
  return { items, areas };
}

function sceneKey(items, areas) {
  const first = items && items[0];
  const last = items && items.length ? items[items.length - 1] : null;
  const area0 = areas && areas[0];
  return `${(items && items.length) || 0}:${(areas && areas.length) || 0}:${first ? first.objectId : ""}:${last ? last.objectId : ""}:${area0 ? area0.objectId : ""}`;
}

module.exports = { packScene, unpackScene, sceneKey };
