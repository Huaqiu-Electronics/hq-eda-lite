/**
 * @file drcParallel.js
 * @brief 将 DRC 对象检查按固定批次分散到多个工作线程。
 *
 * 主线程负责 RTree 邻域与规则过滤；几何精算放到 worker。工作线程通过
 * MessagePort 回传结果，调用方保持同步 API（测试与编辑反馈仍直接取 rows）。
 * 同一轮 DRC 内复用工作线程与已打包场景，避免反复启动线程和克隆铜皮顶点。
 */

"use strict";

const os = require("node:os");
const path = require("node:path");
const { Worker, MessageChannel, receiveMessageOnPort } = require("node:worker_threads");
const { executeBatch } = require("./drcWorker");
const { packScene, sceneKey } = require("./drcPack");

const DEFAULT_BATCH_SIZE = 64;
const DEFAULT_MAX_WORKERS = 4;
const READY_TIMEOUT_MS = 15000;
const JOB_TIMEOUT_MS = 180000;
const CLOSE_TIMEOUT_MS = 5000;

/** @type {{ slots: object[], key: string, items: object[], areas: object[] } | null} */
let sharedPool = null;
let poolSession = 0;

function cpuCount() {
  if (typeof os.availableParallelism === "function") return os.availableParallelism();
  return os.cpus().length || 1;
}

function envInt(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function resolveParallelOptions(options = {}) {
  const batchSize = options.batchSize > 0 ? Math.floor(options.batchSize) : envInt("HQPCB_DRC_BATCH", DEFAULT_BATCH_SIZE);
  const requested =
    options.workerCount > 0
      ? Math.floor(options.workerCount)
      : envInt("HQPCB_DRC_WORKERS", Math.max(1, Math.min(DEFAULT_MAX_WORKERS, cpuCount() - 1)));
  return { batchSize, workerCount: Math.max(1, requested) };
}

function chunk(list, size) {
  if (!list.length) return [];
  const count = Math.ceil(list.length / size);
  const out = Array.from({ length: count }, () => []);
  // 交错分批，避免大铜皮等重几何任务集中在末尾批次。
  for (let i = 0; i < list.length; i++) out[i % count].push(list[i]);
  return out;
}

function sleepMs(ms) {
  const flag = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(flag, 0, 0, ms);
}

function runInline(kind, items, areas, batches) {
  const hits = [];
  for (const jobs of batches) hits.push(...executeBatch(kind, items, areas, jobs));
  return hits;
}

function spawnPool(items, areas, workerCount) {
  const workerFile = path.join(__dirname, "drcWorker.js");
  const packed = packScene(items, areas);
  const slots = [];
  for (let i = 0; i < workerCount; i++) {
    const { port1, port2 } = new MessageChannel();
    const worker = new Worker(workerFile, {
      workerData: { port: port2, sab: packed.sab, items: packed.items, areas: packed.areas },
      transferList: [port2],
    });
    slots.push({ worker, port: port1, busy: false, ready: false, closed: false });
  }

  const t0 = Date.now();
  while (slots.some((slot) => !slot.ready)) {
    for (const slot of slots) {
      if (slot.ready) continue;
      const packedMsg = receiveMessageOnPort(slot.port);
      if (packedMsg && packedMsg.message && packedMsg.message.type === "ready") slot.ready = true;
    }
    if (slots.every((slot) => slot.ready)) break;
    if (Date.now() - t0 > READY_TIMEOUT_MS) {
      closeSlots(slots);
      throw new Error("drc.worker_ready_timeout");
    }
    sleepMs(5);
  }
  return { slots, key: sceneKey(items, areas), items, areas };
}

function closeSlots(slots) {
  for (const slot of slots) {
    try {
      slot.port.postMessage({ type: "close" });
    } catch {
      /* ignore */
    }
  }
  const t0 = Date.now();
  while (slots.some((slot) => !slot.closed) && Date.now() - t0 < CLOSE_TIMEOUT_MS) {
    for (const slot of slots) {
      if (slot.closed) continue;
      const packedMsg = receiveMessageOnPort(slot.port);
      if (packedMsg && packedMsg.message && packedMsg.message.type === "closed") slot.closed = true;
    }
    if (slots.some((slot) => !slot.closed)) sleepMs(5);
  }
  for (const slot of slots) {
    try {
      slot.worker.terminate();
    } catch {
      /* ignore */
    }
  }
}

function closeSharedPool() {
  if (!sharedPool) return;
  closeSlots(sharedPool.slots);
  sharedPool = null;
}

function beginDrcParallel() {
  poolSession++;
  closeSharedPool();
}

function endDrcParallel() {
  closeSharedPool();
  if (poolSession > 0) poolSession--;
}

function ensureSharedPool(items, areas, workerCount) {
  const key = sceneKey(items, areas);
  if (sharedPool && sharedPool.key === key && sharedPool.slots.length === workerCount) return sharedPool;
  closeSharedPool();
  sharedPool = spawnPool(items, areas, workerCount);
  return sharedPool;
}

function dispatchBatches(kind, items, areas, batches, slots) {
  const hits = [];
  let next = 0;
  let active = 0;
  let lastProgress = Date.now();

  const assign = (slot) => {
    if (next >= batches.length) return;
    const id = next++;
    slot.busy = true;
    slot.jobId = id;
    active++;
    slot.port.postMessage({ id, kind, jobs: batches[id] });
  };

  for (const slot of slots) assign(slot);

  while (active > 0 || next < batches.length) {
    let progressed = false;
    for (const slot of slots) {
      const packedMsg = receiveMessageOnPort(slot.port);
      if (!packedMsg) continue;
      progressed = true;
      const msg = packedMsg.message;
      slot.busy = false;
      active--;
      if (!msg || !msg.ok) throw new Error((msg && msg.message) || "drc.worker_failed");
      hits.push(...(msg.hits || []));
      assign(slot);
    }
    if (next < batches.length) {
      const id = next++;
      hits.push(...executeBatch(kind, items, areas, batches[id]));
      progressed = true;
    }
    if (progressed) lastProgress = Date.now();
    else if (active > 0) {
      if (Date.now() - lastProgress > JOB_TIMEOUT_MS) throw new Error("drc.worker_timeout");
      sleepMs(5);
    }
  }
  return hits;
}

/**
 * @param {string} kind
 * @param {object[]} items
 * @param {object[]} areas
 * @param {object[]} jobs
 * @param {{ batchSize?: number, workerCount?: number }} [options]
 */
function runParallelJobs(kind, items, areas, jobs, options = {}) {
  if (!jobs.length) return [];
  const { batchSize, workerCount } = resolveParallelOptions(options);
  const batches = chunk(jobs, batchSize);
  // 批次太少时线程启动和场景打包比几何本身更贵，直接在当前线程算完。
  if (workerCount <= 1 || batches.length <= 1 || jobs.length < batchSize * 4) {
    return runInline(kind, items, areas, batches);
  }

  const n = poolSession > 0 ? workerCount : Math.min(workerCount, batches.length);
  if (poolSession > 0) {
    const pool = ensureSharedPool(items, areas, n);
    return dispatchBatches(kind, items, areas, batches, pool.slots);
  }

  const pool = spawnPool(items, areas, n);
  try {
    return dispatchBatches(kind, items, areas, batches, pool.slots);
  } finally {
    closeSlots(pool.slots);
  }
}

module.exports = {
  DEFAULT_BATCH_SIZE,
  DEFAULT_MAX_WORKERS,
  resolveParallelOptions,
  runParallelJobs,
  beginDrcParallel,
  endDrcParallel,
};
