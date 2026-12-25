import { unpackOffset } from "../../board/copper/packedOffset";
import { availableParallelism } from "node:os";
import { Worker } from "node:worker_threads";
import type { CurveSet } from "../../geometry/curveTypes";
import type { CopperPrepared } from "./fillService";
import type { computeCopperLayer } from "./layerCompute";

type LayerOutput = Awaited<ReturnType<typeof computeCopperLayer>>;

// 与 V5 CopperBatchRun 对齐，限制同一批次同时持有几何缓存的工作线程数。
const MAX_PARALLEL_LAYERS = 8;

// 只保留现有层任务释放的两个空闲实例，复用模块及 WASM 编译结果。
// 工程数据只随消息传递，每次调用重新创建计算服务、几何缓存和 completed。
const idle = new Map<Worker, NodeJS.Timeout>();
function discard(worker: Worker) {
  clearTimeout(idle.get(worker));
  idle.delete(worker);
}
function acquire() {
  const cached = idle.keys().next().value as Worker | undefined;
  if (cached) {
    discard(cached);
    cached.ref();
    return cached;
  }
  const code = `const {parentPort,workerData}=require('node:worker_threads');
    if (workerData.module.endsWith('.ts')) require('tsx/cjs');
    parentPort.on('message', async ({sources, existing, helpers}) => {
      const loaded = performance.now();
      try {
        const {computeCopperLayer}=require(workerData.module);
        const {packOffset}=require(workerData.codec);
        await require(workerData.runtime).ClipperRuntime.load();
        const start = performance.now();
        const result = await computeCopperLayer(sources,existing,helpers);
        const buffers = [];
        for (const row of result) {
          const data = packOffset(row.output.curves, Infinity);
          if (data) { row.output.curves = data; buffers.push(data.buffer); }
        }
        parentPort.postMessage({ok:true,result,loaded,start,end:performance.now()},buffers);
      } catch(error) {
        parentPort.postMessage({ok:false,message:String(error && error.message || error),status:error && error.status});
      }
    });`;
  const worker = new Worker(code, { eval: true, workerData: { module: require.resolve("./layerCompute"),
    codec: require.resolve("../../board/copper/packedOffset"), runtime: require.resolve("../../geometry/clipperRuntime") } });
  worker.on("exit", () => discard(worker));
  worker.on("error", () => discard(worker));
  return worker;
}
function release(worker: Worker) {
  if (idle.size >= 2) { void worker.terminate(); return; }
  idle.set(worker, setTimeout(() => {
    discard(worker);
    void worker.terminate();
  }, 60000).unref());
  worker.unref();
}

/** 冻结后的独立层并行计算，同层保持输入顺序；任何工作线程失败则停止其余任务。 */
export async function computeCopperLayers(sources: CopperPrepared[], existing: Map<string, CurveSet>) {
  const groups = new Map<number, CopperPrepared[]>();
  for (const source of sources) {
    const group = groups.get(source.layer) ?? [];
    group.push(source); groups.set(source.layer, group);
  }
  const layers = [...groups.values()], results = new Map<string, LayerOutput[number]["output"]>();
  const workers = new Set<Worker>();
  let next = 0;
  // 所有层共用一个辅助线程额度，优先保证已有的层并行。
  const helpers = new Int32Array(new SharedArrayBuffer(4));
  helpers[0] = Math.min(8, Math.max(0, availableParallelism() - Math.min(MAX_PARALLEL_LAYERS, layers.length)));
  const batchStart = performance.now();
  const run = (layer: CopperPrepared[]) => new Promise<LayerOutput>((resolve, reject) => {
    // FullContact 只扫描全连接对象。热连接、避让分别由 thermals、obstacles 和 tracks 传递。
    // 保留主线程的完整诊断快照，避免跨线程复制无关的走线实体。
    const sources = layer.map(source => ({
      ...source, plan: { ...source.plan, contacts: source.plan.contacts?.filter(c => c.connection.pattern === "full") },
    }));
    const sent = performance.now();
    const worker = acquire();
    workers.add(worker);
    const failed = (code: number) => reject(new Error("copper.worker_exit: " + code));
    worker.once("error", reject);
    worker.once("exit", failed);
    worker.once("message", value => {
      worker.off("error", reject);
      worker.off("exit", failed);
      if (!value.ok) {
        const error = new Error(value.message) as Error & { status?: number };
        if (value.status) error.status = value.status;
        reject(error);
        return;
      }
      try {
        for (const row of value.result) {
          if (row.output.curves instanceof Float64Array) row.output.curves = unpackOffset(row.output.curves);
        }
        const timing = { queued: sent - batchStart, input: value.loaded - sent, init: value.start - value.loaded,
          compute: value.end - value.start, output: performance.now() - value.end };
        for (const row of value.result) row.output.report.layer_timing_ms = timing;
        workers.delete(worker);
        release(worker);
        resolve(value.result);
      } catch (error) { reject(error); }
    });
    worker.postMessage({ sources, existing, helpers });
  });
  try {
    await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL_LAYERS, layers.length) }, async () => {
      while (next < layers.length) {
        const layer = layers[next++];
        for (const result of await run(layer)) results.set(result.id, result.output);
      }
    }));
    return results;
  } catch (error) {
    await Promise.all([...workers].map(worker => worker.terminate()));
    throw error;
  }
}
