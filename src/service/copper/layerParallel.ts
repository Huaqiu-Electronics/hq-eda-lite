import { packOffset, unpackOffset } from "../../board/copper/packedOffset";
import { availableParallelism, freemem } from "node:os";
import { CLIP_CHORD_DBU, CLIP_CLEAR_DBU } from "../../geometry/clipRegionBool";
import { Worker } from "node:worker_threads";
import type { CurveSet } from "../../geometry/curveTypes";
import type { CopperPrepared } from "./fillService";
import { workerSources } from "./workerSources";
import { consumerBands, type computeCopperLayer } from "./layerCompute";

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
    const {computeCopperLayer,warmTail}=require(workerData.module);
    const {packOffset}=require(workerData.codec);
    const {ClipperRuntime}=require(workerData.runtime);
    ClipperRuntime.load().catch(()=>{});
    let staged;
    parentPort.on('message', async ({sources, existing, helpers, bands, upstream, offsets, warm}) => {
      const loaded = performance.now();
      try {
        await ClipperRuntime.load();
        const start = performance.now();
        if (warm) {
          warmTail(sources);
          staged = sources;
          parentPort.postMessage({ok:true});
          return;
        }
        if (!sources) { sources = staged; staged = undefined; }
        const exchange = bands && !upstream ? {remaining: 8 * 1024 * 1024, data: new Map()} : undefined;
        const result = await computeCopperLayer(sources,existing,helpers,bands,upstream,offsets,exchange);
        const buffers = [];
        for (const row of result) {
          const data = packOffset(row.output.curves, Infinity);
          if (data) { row.output.curves = data; buffers.push(data.buffer); }
        }
        if (exchange) for (const byRadius of exchange.data.values()) {
          for (const data of byRadius.values()) buffers.push(data.buffer);
        }
        parentPort.postMessage({ok:true,result,loaded,start,end:performance.now(), offsets:exchange?.data},buffers);
      } catch(error) {
        parentPort.postMessage({ok:false,message:String(error && error.message || error),status:error && error.status});
      }
    });`;
  const worker = new Worker(code, { eval: true,
    resourceLimits: freemem() > 6 * 1024 ** 3 ? { maxYoungGenerationSizeMb: 96 } : undefined,
    workerData: { module: require.resolve("./layerCompute"),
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

/** 同层依赖的连通分量。非本批次的高区只读 existing，由 fill 检查缺失；
 * 共同依赖同一个动态高区的消费者留在原线程，共享已验证的 ACTUAL 和偏移缓存。 */
export function independentGroups(layer: CopperPrepared[], slots: number) {
  if (slots <= 1 || layer.length < 2) return [layer];
  const parent = new Map(layer.map(s => [s.id, s.id]));
  function root(id: string) {
    while (parent.get(id) !== id) {
      parent.set(id, parent.get(parent.get(id)!)!);
      id = parent.get(id)!;
    }
    return id;
  }
  for (const source of layer) {
    for (const high of source.higher) if (parent.has(high.id)) parent.set(root(source.id), root(high.id));
    for (const id of source.sameNet ?? []) if (parent.has(id)) parent.set(root(source.id), root(id));
  }
  // 限制分片数和重复传输，多个独立小区合并成一条任务，组内顺序保持不变。
  const bins: CopperPrepared[][] = [], assignments = new Map<string, number>();
  for (const source of layer) {
    const id = root(source.id);
    let bin = assignments.get(id);
    if (bin === undefined) {
      bin = assignments.size % slots;
      assignments.set(id, bin);
    }
    (bins[bin] ??= []).push(source);
  }
  return bins;
}

// 整板铜区往往把同层所有小区连成一组。只拆前面互不依赖的分支，后续汇合点等全部上游。
export function splitPrefix(layer: CopperPrepared[], slots = 2) {
  if (slots < 2 || layer.length < 32 || layer.length > 256 || layer.some(s => s.plan.thermals?.length)) return;
  const prior = new Map<string, { base: CurveSet; lo: number; hi: number }>();
  const trimmed = layer.map(source => {
    let lo = Infinity, hi = -Infinity;
    for (const { outer } of source.plan.base) for (const e of outer) {
      lo = Math.min(lo, e.a.y, e.b.y, e.center ? e.center.y - e.radius : Infinity);
      hi = Math.max(hi, e.a.y, e.b.y, e.center ? e.center.y + e.radius : -Infinity);
    }
    const higher = source.higher.filter(h => {
      const p = prior.get(h.id);
      // 只有同一批的 BASE 身份一致、无外伸热桥且完整扫描带严格分离时，才能解除依赖。
      if (!p || p.base !== h.base || h.priorityGeometry !== "base" || !Number.isSafeInteger(h.clearance) ||
        h.clearance < 0 || (h.baseClearance !== undefined && (!Number.isSafeInteger(h.baseClearance) ||
        h.baseClearance < 0 || h.baseClearance > h.clearance))) return true;
      const margin = h.clearance + 3 * CLIP_CLEAR_DBU + Math.ceil(source.plan.minWidth / 2);
      return !(p.hi + margin < lo || hi + margin < p.lo);
    });
    prior.set(source.id, { base: source.plan.base, lo, hi });
    return higher.length === source.higher.length ? source : { ...source, higher };
  });
  let best = 7, prefix: CopperPrepared[][] | undefined, end = 0;
  // 按依赖分量由大到小分配，估算相对串行能并行处理的区数。小分支不单独开线程。
  for (let i = layer.length - 1; i >= 16; i -= Math.ceil(layer.length / 24)) {
    const components = independentGroups(trimmed.slice(0, i), i).sort((a, b) => b.length - a.length);
    if (components.length < 2) continue;
    const count = slots >= 3 && i >= 48 && components[2]?.length >= 8 ? 3 : 2;
    const parts: CopperPrepared[][] = Array.from({ length: count }, () => []);
    for (const component of components) {
      const bin = parts.reduce((a, b) => a.length <= b.length ? a : b);
      bin.push(...component);
    }
    const score = i - Math.max(...parts.map(part => part.length));
    if (score > best) { prefix = parts; end = i; best = score; }
  }
  if (!prefix) return;
  const order = new Map(layer.map((s, i) => [s.id, i]));
  for (const part of prefix) part.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
  // 按真实前驱推进各分支。遇到跨分支汇合点只延后它和依赖它的区，
  // 后面仅依赖一个分支的区仍在该线程直接执行，不等待另一分支完成。
  const owner = new Map<string, number>();
  prefix.forEach((part, i) => part.forEach(s => owner.set(s.id, i)));
  const tail: CopperPrepared[] = [];
  for (const source of trimmed.slice(end)) {
    const parents = new Set(source.higher.map(h => owner.get(h.id)).filter(i => i !== undefined));
    for (const id of source.sameNet ?? []) if (owner.has(id)) parents.add(owner.get(id)!);
    const only = parents.size === 1 ? parents.values().next().value : undefined;
    if (only !== undefined && only >= 0) {
      prefix[only].push(source);
      owner.set(source.id, only);
    } else {
      tail.push(source);
      owner.set(source.id, -1);
    }
  }
  return { prefix, tail, bands: consumerBands(layer) };
}

/** 独立层和没有相互依赖的同层分组并行计算；任何工作线程失败则停止其余任务。 */
export async function computeCopperLayers(sources: CopperPrepared[], existing: Map<string, CurveSet>) {
  const groups = new Map<number, CopperPrepared[]>();
  for (const source of sources) {
    const group = groups.get(source.layer) ?? [];
    group.push(source); groups.set(source.layer, group);
  }
  const results = new Map<string, LayerOutput[number]["output"]>();
  let spare = Math.max(0, Math.min(availableParallelism(), MAX_PARALLEL_LAYERS) - groups.size);
  const layers = [...groups.values()].flatMap(group => {
    const parts = independentGroups(group, spare + 1);
    spare -= parts.length - 1;
    return parts;
  });
  // 多个大面积内电层串行消费高区。先发这类任务，避免等待外层走线和对象快照传输。
  const plane = (layer: CopperPrepared[]) => layer.length >= 4 &&
    layer.every(s => !s.plan.tracks.length) && layer.some(s => s.plan.obstacles.length >= 2000);
  // 同层优先级不变。重走线层先发送，避免末尾只剩一个大任务。
  const cost = (layer: CopperPrepared[]) => {
    let tracks = 0, obstacles = 0;
    for (const { plan } of layer) {
      tracks = Math.max(tracks, plan.tracks.length);
      obstacles = Math.max(obstacles, plan.obstacles.length);
    }
    return tracks * 2 + obstacles + Math.min(layer.length, 12) * 500;
  };
  layers.sort((a, b) => Number(plane(b)) - Number(plane(a)) || cost(b) - cost(a));
  const splits = new Map<CopperPrepared[], NonNullable<ReturnType<typeof splitPrefix>>>();
  if (spare && freemem() >= 4 * 1024 ** 3) for (const layer of layers) {
    const split = splitPrefix(layer, spare + 1);
    if (split) { splits.set(layer, split); spare -= split.prefix.length - 1; if (!spare) break; }
  }
  // 包含最多上游依赖的分支先启动。轻分支和预热稍后发送。
  const dependencies = (part: CopperPrepared[]) => Math.max(...part.map(s => s.higher.length));
  for (const split of splits.values()) split.prefix.sort((a, b) => dependencies(b) - dependencies(a));
  if (splits.size) {
    const rank = (layer: CopperPrepared[]) => splits.has(layer) ? 1 :
      layer.length >= 12 && layer.some(s => s.plan.tracks.length >= 2000) ? 2 : 0;
    layers.sort((a, b) => rank(b) - rank(a));
  }
  const workers = new Set<Worker>();
  let next = 0;
  // 所有层共用一个辅助线程额度，优先保证已有的层并行。
  const helpers = new Int32Array(new SharedArrayBuffer(4));
  const parallel = layers.length + [...splits.values()].reduce((n, split) => n + split.prefix.length - 1, 0);
  helpers[0] = Math.min(8, Math.max(0, availableParallelism() - Math.min(MAX_PARALLEL_LAYERS, parallel)));
  const batchStart = performance.now();
  // 大型汇合区提前传一次。它只在专用线程中读取自己的冻结图元，等待分支完成后再接收 ACTUAL。
  const warm = async (tail: CopperPrepared[]) => {
    const last = tail.at(-1);
    if (!last || !last.rules.mode || last.plan.tracks.length < 2000 || last.plan.thermals?.length ||
        freemem() < 6 * 1024 ** 3) return;
    const free = Atomics.load(helpers, 0);
    if (!free || Atomics.compareExchange(helpers, 0, free, free - 1) !== free) return;
    const worker = acquire();
    workers.add(worker);
    try {
      const ready = await new Promise<boolean>(resolve => {
        const failed = () => resolve(false);
        worker.once("exit", failed);
        worker.once("error", failed);
        worker.once("message", value => {
          worker.off("exit", failed);
          worker.off("error", failed);
          resolve(value.ok);
        });
        worker.postMessage({ warm: true, sources: workerSources(tail) });
      });
      if (ready) return worker;
      workers.delete(worker);
      void worker.terminate();
    } finally { Atomics.add(helpers, 0, 1); }
  };
  const run = (layer: CopperPrepared[], bands?: ReturnType<typeof consumerBands>,
    offsets?: Map<string, Map<number, Float64Array>>, upstream?: Map<string, Float64Array>,
    inputs = existing, staged?: Worker) => new Promise<LayerOutput>((resolve, reject) => {
    const worker = staged ?? acquire();
    workers.add(worker);
    const sources = staged ? undefined : workerSources(layer);
    const sent = performance.now();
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
        if (value.offsets && offsets) for (const [id, data] of value.offsets) offsets.set(id, data);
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
    const buffers: ArrayBuffer[] = [];
    if (upstream && offsets) {
      for (const data of upstream.values()) buffers.push(data.buffer as ArrayBuffer);
      for (const byRadius of offsets.values()) for (const data of byRadius.values()) buffers.push(data.buffer as ArrayBuffer);
    }
    worker.postMessage({ sources, existing: inputs, helpers, bands, upstream, offsets: upstream && offsets }, buffers);
  });
  const compute = async (layer: CopperPrepared[]) => {
    const split = splits.get(layer);
    if (!split) return run(layer);
    const offsets = new Map<string, Map<number, Float64Array>>();
    const [parts, staged] = await Promise.all([
      Promise.all(split.prefix.map(async (part, i) => {
        if (i) await Promise.resolve();
        return run(part, split.bands, offsets);
      })), Promise.resolve().then(() => warm(split.tail)),
    ]);
    const rows = parts.flat();
    const fallback = () => {
      if (staged) { workers.delete(staged); void staged.terminate(); }
      return run(layer);
    };
    const upstream = new Map<string, Float64Array>();
    let inputs = existing;
    for (const { id, output } of rows) {
      // 未裁减依赖时，细化铜形与串行一致，按外部几何传给下游并重新规范化。
      // 禁止绑定默认精度的缓存。分组若曾裁减依赖，仍回退原整层计算。
      if ("chord_error_dbu" in output.report && output.report.chord_error_dbu !== CLIP_CHORD_DBU) {
        if (split.prefix.some(part => part.some(s => !layer.includes(s))) ||
            split.tail.some(s => !layer.includes(s))) return fallback();
        if (inputs === existing) inputs = new Map(existing);
        inputs.set(id, output.curves);
        offsets.delete(id);
        continue;
      }
      const data = packOffset(output.curves, Infinity);
      if (!data) return fallback();
      upstream.set(id, data);
    }
    return split.tail.length ? rows.concat(await run(split.tail, split.bands, offsets, upstream, inputs, staged)) : rows;
  };
  try {
    await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL_LAYERS, layers.length) }, async () => {
      while (next < layers.length) {
        const layer = layers[next++];
        for (const result of await compute(layer)) results.set(result.id, result.output);
      }
    }));
    return new Map(sources.map(source => [source.id, results.get(source.id)!]));
  } catch (error) {
    await Promise.all([...workers].map(worker => worker.terminate()));
    throw error;
  }
}
