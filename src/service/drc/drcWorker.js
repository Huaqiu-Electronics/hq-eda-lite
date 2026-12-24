/**
 * @file drcWorker.js
 * @brief DRC 几何检查工作线程：对分配到的对象批次做精确距离/侵入计算。
 */

"use strict";

const { parentPort, workerData } = require("node:worker_threads");
const { shapeDistance, shapeIntrudes, shapeInsidePoly, shapeBoundaryDistance } = require("./drcGeometry");
const { thermalClearance } = require("./DrcThermalGap");
const { DBU_PER_MM, round4 } = require("./drcCommon");
const { unpackScene } = require("./drcPack");

function checkDiffJob(items, job) {
  const a = items[job.i];
  const b = items[job.j];
  const gap = shapeDistance(a.shape, b.shape, job.ruleDbu);
  if (!gap.ok) return null;
  const actualMm = gap.d / DBU_PER_MM;
  if (round4(actualMm) + 1e-12 >= round4(job.ruleMm)) return null;
  return { kind: "diff", i: job.i, j: job.j, layer: job.layer, ruleMm: job.ruleMm, actualMm, gap };
}

function checkSameJob(items, job) {
  const copper = items[job.i];
  const pad = items[job.j];
  const gap = thermalClearance(copper.shape, pad, job.thermal, job.ruleDbu);
  if (!gap.ok) return null;
  const actualMm = gap.d / DBU_PER_MM;
  if (round4(actualMm) + 1e-12 >= round4(job.ruleMm)) return null;
  return { kind: "same", i: job.i, j: job.j, layer: job.layer, ruleMm: job.ruleMm, actualMm, gap };
}

function checkKeepoutJob(items, areas, job) {
  const item = items[job.i];
  const area = areas[job.j];
  if (!shapeIntrudes(area.shape, item.shape)) return null;
  return { kind: "keepout", i: job.i, j: job.j };
}

function checkKeepinJob(items, areas, job) {
  const item = items[job.i];
  const area = areas[job.j];
  const poly = area.shape.parts.find((p) => p.t === "poly");
  if (!poly) return { kind: "keepin", i: job.i, j: job.j, inside: false, gap: null };
  const inside = shapeInsidePoly(item.shape, poly);
  if (!inside) return { kind: "keepin", i: job.i, j: job.j, inside: false, gap: null };
  if (!(job.spaceDbu > 0)) return { kind: "keepin", i: job.i, j: job.j, inside: true, gap: { ok: true, d: Infinity } };
  const gap = shapeBoundaryDistance(item.shape, poly, job.spaceDbu + 1);
  return { kind: "keepin", i: job.i, j: job.j, inside: true, gap };
}

function checkBoardJob(items, areas, job) {
  const item = items[job.i];
  const area = areas[job.j];
  const gap = shapeDistance(item.shape, area.shape, job.span);
  if (!gap.ok || !Number.isFinite(gap.d)) return null;
  const actualMm = gap.d / DBU_PER_MM;
  if (round4(actualMm) + 1e-9 >= round4(job.spaceMm)) return null;
  return { kind: "board", i: job.i, j: job.j, spaceMm: job.spaceMm, actualMm, gap };
}

function checkIsoJob(items, job) {
  const a = items[job.i];
  const b = items[job.j];
  const gap = shapeDistance(a.shape, b.shape, job.snap);
  return { kind: "iso", i: job.i, j: job.j, touch: !!(gap.ok && gap.d <= job.snap) };
}

function executeBatch(kind, items, areas, jobs) {
  const hits = [];
  for (const job of jobs) {
    let hit = null;
    if (kind === "diff") hit = checkDiffJob(items, job);
    else if (kind === "same") hit = checkSameJob(items, job);
    else if (kind === "keepout") hit = checkKeepoutJob(items, areas, job);
    else if (kind === "keepin") hit = checkKeepinJob(items, areas, job);
    else if (kind === "board") hit = checkBoardJob(items, areas, job);
    else if (kind === "iso") hit = checkIsoJob(items, job);
    if (hit) hits.push(hit);
  }
  return hits;
}

if (parentPort && workerData && workerData.port) {
  const port = workerData.port;
  const scene = unpackScene(workerData);
  const items = scene.items;
  const areas = scene.areas;
  port.on("message", (msg) => {
    if (!msg || msg.type === "close") {
      try {
        port.postMessage({ ok: true, type: "closed" });
      } catch {
        /* ignore */
      }
      port.close();
      return;
    }
    try {
      const hits = executeBatch(msg.kind, items, areas, msg.jobs || []);
      port.postMessage({ ok: true, id: msg.id, hits });
    } catch (error) {
      port.postMessage({ ok: false, id: msg.id, message: String(error && error.message ? error.message : error) });
    }
  });
  if (typeof port.start === "function") port.start();
  port.postMessage({ ok: true, type: "ready" });
}

module.exports = { executeBatch };
