import { Worker } from "node:worker_threads";
import type { CurveSet } from "../../geometry/curveTypes";
import type { CopperPrepared } from "./fillService";
import type { computeCopperLayer } from "./layerCompute";

type LayerOutput = ReturnType<typeof computeCopperLayer>;

// 与 V5 CopperBatchRun 对齐，限制同一批次同时持有几何缓存的工作线程数。
const MAX_PARALLEL_LAYERS = 8;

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
  const code = `const {parentPort,workerData}=require('node:worker_threads');
    const loaded = performance.now();
    if (workerData.module.endsWith('.ts')) require('tsx/cjs');
    (async () => { try { const {computeCopperLayer}=require(workerData.module);
      await require(workerData.runtime).ClipperRuntime.load();
      const start = performance.now();
      const result = computeCopperLayer(workerData.sources,workerData.existing);
      parentPort.postMessage({ok:true,result,loaded,start,end:performance.now()});
    } catch(error) { parentPort.postMessage({ok:false,message:String(error && error.message || error),status:error && error.status}); } })();`;
  const batchStart = performance.now();
  const run = (layer: CopperPrepared[]) => new Promise<LayerOutput>((resolve, reject) => {
    // FullContact 只扫描全连接对象。热连接、避让分别由 thermals、obstacles 和 tracks 传递。
    // 保留主线程的完整诊断快照，避免跨线程复制无关的走线实体。
    const sources = layer.map(source => ({
      ...source, plan: { ...source.plan, contacts: source.plan.contacts?.filter(c => c.connection.pattern === "full") },
    }));
    const sent = performance.now();
    const worker = new Worker(code, { eval: true, workerData: { module: require.resolve("./layerCompute"), runtime: require.resolve("../../geometry/clipperRuntime"), sources, existing } });
    workers.add(worker);
    let message: { ok: boolean; result?: LayerOutput; message?: string; status?: number } | undefined;
    worker.once("message", value => {
      if (value.ok) {
        const timing = { queued: sent - batchStart, input: value.loaded - sent, init: value.start - value.loaded,
          compute: value.end - value.start, output: performance.now() - value.end };
        for (const row of value.result) row.output.report.layer_timing_ms = timing;
      }
      message = value;
    });
    worker.once("error", reject);
    worker.once("exit", code => {
      workers.delete(worker);
      if (code !== 0 || !message) return reject(new Error(`copper.worker_exit: ${code}`));
      if (message.ok) return resolve(message.result!);
      const error = new Error(message.message) as Error & { status?: number };
      if (message.status) error.status = message.status;
      reject(error);
    });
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
