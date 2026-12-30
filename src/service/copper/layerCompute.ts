import { Worker, parentPort } from "node:worker_threads";
import { freemem } from "node:os";
import { packOffset, unpackOffset } from "../../board/copper/packedOffset";
import { ClipperRuntime } from "../../geometry/clipperRuntime";
import { CLIP_CHORD_DBU, CLIP_CLEAR_DBU, ClipRegionBool } from "../../geometry/clipRegionBool";
import { CopperNativeRun, higherScanBands, type CopperPlan } from "../../board/copper/nativeRun";
import type { CurveBox, CurveSet } from "../../geometry/curveTypes";
import { BoxIndex } from "../../geometry/boxIndex";
import { CurveMath } from "../../geometry/curveMath";
import { CopperFillSvc, type CopperPrepared } from "./fillService";

export function warmTail(sources: CopperPrepared[]) {
  const last = sources.at(-1)!;
  new CopperNativeRun().warmStatic(last.plan);
}

// 未拆分的大层也可在上游计算期间展开末区的走线。只传原始走线和精确半径，
// 按来源下标绑定回本层对象。任何未完成的值均由正常计算补齐。
export async function trackJob(tracks: CopperPlan["tracks"], width: number) {
  await ClipperRuntime.load();
  const clip = new ClipRegionBool();
  const extra = width ? Math.max(1, Math.floor(width / 2)) : 0;
  const data = new Float64Array(2 * 1024 * 1024);
  let n = 0;
  for (const t of tracks) {
    const radius = t.radius + clip.constructionGuard;
    for (const d of extra ? [radius, radius + extra] : [radius]) {
      const curves = t.path ? clip.strokePath(t.path, d) : clip.stroke(t.edge, d);
      const packed = packOffset(curves, (data.length - n - 2) * 8);
      if (!packed) return data.subarray(0, n);
      data[n++] = d;
      data[n++] = packed.length;
      data.set(packed, n);
      n += packed.length;
    }
  }
  return data.subarray(0, n);
}

function stageTracks(layer: CopperPrepared[], helpers: Int32Array) {
  const target = layer.at(-1)!;
  const { tracks, minWidth } = target.plan;
  if (layer.length < 6 || target.higher.length < 5 || tracks.length < 2000 ||
      !target.rules.mode || target.plan.thermals?.length || freemem() < 6 * 1024 ** 3) return;
  const n = Atomics.load(helpers, 0);
  if (n < 2 || Atomics.compareExchange(helpers, 0, n, n - 1) !== n) return;
  let worker: Worker;
  const work = new Promise<Float64Array | undefined>(resolve => {
    worker = new Worker(`
      const {workerData:w, parentPort}=require("node:worker_threads");
      if (w.file.endsWith(".ts")) require("tsx/cjs");
      require(w.file).trackJob(w.tracks,w.minWidth).then(data=>parentPort.postMessage(data,[data.buffer]));`,
      { eval: true, workerData: { file: __filename, tracks, minWidth } });
    worker.once("message", resolve);
    worker.once("error", () => resolve(undefined));
    worker.once("exit", () => resolve(undefined));
  }).catch(() => undefined).finally(() => Atomics.add(helpers, 0, 1));
  return {
    target,
    close: () => void worker?.terminate(),
    ready: work.then(data => {
      if (!data) return;
      const offsets: NonNullable<CopperPlan["staticOffsets"]> = new WeakMap();
      let i = 0;
      for (const track of tracks) {
        if (i === data.length) break;
        const values = new Map<number, CurveSet>();
        for (let j = 0; j < (minWidth ? 2 : 1) && i < data.length; j++) {
          const radius = data[i++], size = data[i++];
          values.set(radius, unpackOffset(data.subarray(i, i + size)));
          i += size;
        }
        offsets.set(track, values);
      }
      // 相同身份的只读走线还可供较早的铜区使用，半径不匹配时仍走正常展开。
      for (const { plan } of layer) plan.staticOffsets = offsets;
    }),
  };
}

export function consumerBands(sources: CopperPrepared[]) {
  // 偏移缓存供整层复用，必须包含所有消费同一高区的 BASE。热桥许可可能越出 BASE。
  const math = new CurveMath(), consumers = new Map<string, CurveBox[]>(), unrestricted = new Set<string>();
  for (const { plan, higher } of sources) {
    if (!higher.length) continue;
    const boxes = plan.base.map(r => math.ringBox(r.outer));
    for (const high of higher) {
      if (plan.thermals?.length) unrestricted.add(high.id);
      const all = consumers.get(high.id) ?? [];
      all.push(...boxes);
      consumers.set(high.id, all);
    }
  }
  for (const id of unrestricted) consumers.delete(id);
  return consumers;
}

/** 在单层按既定优先级计算；输入均为冻结值，工作线程不访问数据库。 */
export async function computeCopperLayer(sources: CopperPrepared[], existing: Map<string, CurveSet>, helpers?: Int32Array,
  bands = consumerBands(sources), upstream?: Map<string, Float64Array>,
  offsets?: Map<string, Map<number, Float64Array>>, exportOffsets?: CopperPlan["exportOffsets"]) {
  const service = new CopperFillSvc(), completed = new Map(existing);
  const upstreamOffsets = new WeakMap<CurveSet, Map<number, Float64Array>>();
  for (const [id, packed] of upstream ?? []) {
    const actual = unpackOffset(packed);
    completed.set(id, actual);
    upstreamOffsets.set(actual, offsets?.get(id) ?? new Map());
  }
  const higherWindows = new Map<string, BoxIndex>();
  for (const [id, boxes] of bands) higherWindows.set(id, new BoxIndex(boxes));
  const layer: CopperPrepared[] = sources.map(source => ({ ...source, plan: { ...source.plan, frozenLayer: true,
    higherWindows, helpers, upstreamOffsets, exportOffsets } }));
  new CopperNativeRun().indexLayer(layer.map(source => source.plan));
  const results: { id: string; output: ReturnType<CopperFillSvc["fill"]> }[] = [];
  const seen = new Set<CurveSet>(), helper = new OffsetWorker();
  const staged = helpers && !upstream && !exportOffsets && layer.length ? stageTracks(layer, helpers) : undefined;
  try {
    if (helpers && Atomics.load(helpers, 0) && freemem() >= 6 * 1024 ** 3 &&
        layer.length >= 6 && layer.some(s => s.higher.length && s.plan.obstacles.length >= 2000)) helper.start();
    for (const source of layer) {
      try {
        if (helpers) await prepareHigher(source, completed, existing, seen, helpers, helper);
        if (staged?.target === source) await staged.ready;
        const output = service.fill(source, completed);
        delete source.plan.preparedHigher;
        completed.set(source.id, output.curves);
        if ("chord_error_dbu" in output.report && output.report.chord_error_dbu !== CLIP_CHORD_DBU) seen.add(output.curves);
        results.push({ id: source.id, output });
      } catch (cause) {
        const error = new Error(`铜区 ${source.id}（层 ${source.layer}）：${cause instanceof Error ? cause.message : String(cause)}`) as Error & { status?: number };
        if (cause instanceof Error && "status" in cause) error.status = Number(cause.status);
        throw error;
      }
    }
  } finally { helper.close(); staged?.close(); }
  return results;
}

// 单层串行请求，每次只传一个独立半径，复用已经初始化的 WASM，层结束时释放。
class OffsetWorker {
  private worker?: Worker;
  close() { void this.worker?.terminate(); }
  start() {
    if (this.worker) return this.worker;
    const worker = this.worker = new Worker(`
      const {workerData:{file,runtime}, parentPort}=require("node:worker_threads");
      if (file.endsWith(".ts")) require("tsx/cjs");
      const {growJob}=require(file);
      require(runtime).ClipperRuntime.load().catch(()=>{});
      parentPort.on("message", job => growJob(job).catch(error => {throw error}));`,
      { eval: true, workerData: { file: __filename, runtime: require.resolve("../../geometry/clipperRuntime") } });
    worker.on("error", () => { if (this.worker === worker) this.worker = undefined; });
    worker.on("exit", () => { if (this.worker === worker) this.worker = undefined; });
    return worker;
  }
  grow(input: CurveSet, delta: number) {
    const data = packOffset(input, Infinity)!;
    const worker = this.start();
    return new Promise<Float64Array>((resolve, reject) => {
      const exited = () => reject(new Error("copper.offset_worker_exit"));
      worker.once("exit", exited);
      worker.once("error", reject);
      worker.once("message", result => {
        worker.off("exit", exited);
        worker.off("error", reject);
        resolve(result);
      });
      worker.postMessage({ data, delta }, [data.buffer]);
    });
  }
}

// 仅为本批次已校验的大铜岛预计算。外岛扣孔与最终并集仍由原流程完成。
async function prepareHigher(source: CopperPrepared, completed: Map<string, CurveSet>,
  existing: Map<string, CurveSet>, seen: Set<CurveSet>, helpers: Int32Array, helper: OffsetWorker) {
  const { plan } = source;
  if (!source.rules.mode || !Number.isSafeInteger(plan.minWidth) || plan.minWidth < 0) return;
  let remaining = 8 * 1024 * 1024;
  const vertices = (set: CurveSet) => set.reduce((n, r) =>
    n + r.outer.length + r.holes.reduce((m, h) => m + h.length, 0), 0);
  for (const high of source.higher) {
    const actual = completed.get(high.id);
    if (!actual?.length || existing.get(high.id) === actual || seen.has(actual)) continue;
    seen.add(actual);
    // 初次消费即登记。即使本轮额度不足，后续铜区也先查层缓存，避免重复预计算。
    if (remaining <= 0 || !Atomics.load(helpers, 0) || !Number.isSafeInteger(high.clearance) ||
        high.clearance < 0 || vertices(actual) < 16000) continue;
    const start = performance.now();
    const delta = high.clearance + CLIP_CLEAR_DBU;
    if (plan.upstreamOffsets?.get(actual)?.has(delta)) continue;
    const windows = plan.higherWindows?.get(high.id);
    const selected = windows ? higherScanBands(actual, windows, delta + CLIP_CLEAR_DBU) : actual;
    const region = selected.find(r => r.holes.length >= 128 && r.holes.reduce((n, h) => n + h.length, 0) >= 150000);
    if (!region && (!plan.minWidth || vertices(selected) < 16000)) continue;
    const deltas = [delta];
    if (plan.minWidth) deltas.push(delta + Math.max(1, Math.floor(plan.minWidth / 2)));
    // 大孔群仍分段。普通大铜皮只借一个辅助线程计算开运算半径，层线程同时
    // 计算普通避让半径。各层共用额度，两个半径始终从原始 ACTUAL 独立生成。
    const free = Atomics.load(helpers, 0);
    const split = region && free >= 2 * deltas.length;
    if (!split && deltas.length === 1) continue;
    const count = split ? 2 * deltas.length : 1;
    if (!free || Atomics.compareExchange(helpers, 0, free, free - count) !== free) continue;
    try {
      const offsets = new Map<number, Float64Array>();
      // 先投递较大半径，避免同步的普通半径计算阻塞投递。
      await Promise.all(deltas.reverse().map(async d => {
        const rings = d === delta ? selected : windows ? higherScanBands(actual, windows, d + CLIP_CLEAR_DBU) : actual;
        if (split) {
          const index = rings.findIndex(r => r.outer === region!.outer);
          offsets.set(d, await parallelGrow(rings, index, d, count / deltas.length));
        } else if (d === delta) {
          offsets.set(d, packOffset(new ClipRegionBool().growRegions(rings, d), Infinity)!);
        } else {
          offsets.set(d, await helper.grow(rings, d));
        }
      }));
      const prepared = plan.preparedHigher ??= { offsets: new Map(), elapsed: 0 };
      prepared.offsets.set(actual, offsets);
      prepared.elapsed += performance.now() - start;
      for (const data of offsets.values()) remaining -= data.byteLength;
    } finally { Atomics.add(helpers, 0, count); }
  }
}

type GrowJob = { data: Float64Array; index?: number; delta: number };

// 每个半径一个合并线程，先处理外环与第一段孔，再按输入顺序收集其余分段。
export async function growJob({ data, index, delta }: GrowJob) {
  const rest = index !== undefined && index >= 0 ? new Promise<Float64Array[]>(resolve => parentPort!.once("message", resolve)) : undefined;
  await ClipperRuntime.load();
  const clip = new ClipRegionBool(), regions = unpackOffset(data);
  let curves: CurveSet;
  if (index === undefined) {
    curves = clip.growRegions(regions, delta);
  } else if (rest) {
    const region = regions[index];
    const inset = clip.insetHoles(region.holes, delta);
    for (const part of await rest) for (const island of unpackOffset(part)) inset.push(island);
    curves = clip.growRegions(regions, delta, undefined, { outer: region.outer, inset });
  } else {
    curves = clip.insetHoles(regions.map(r => r.outer), delta);
  }
  const output = packOffset(curves, Infinity)!;
  parentPort!.postMessage(output, [output.buffer]);
}

export async function parallelGrow(regions: CurveSet, index: number, delta: number, count: number) {
  if (count < 2 || !regions[index].holes.length) {
    return packOffset(new ClipRegionBool().growRegions(regions, delta), Infinity)!;
  }
  const workers: Worker[] = [];
  function run(input: CurveSet, target: number) {
    const data = packOffset(input, Infinity)!;
    const worker = new Worker(`
      const {workerData:w}=require("node:worker_threads");
      if (w.module.endsWith(".ts")) require("tsx/cjs");
      require(w.module).growJob(w).catch(error=>{throw error});`,
      { eval: true, transferList: [data.buffer], workerData: { data, index: target, delta, module: __filename } });
    workers.push(worker);
    return new Promise<Float64Array>((resolve, reject) => {
      worker.once("error", reject);
      worker.once("exit", () => reject(new Error("copper.offset_worker_exit")));
      worker.once("message", resolve);
    });
  }
  const { holes } = regions[index];
  const size = holes.reduce((n, h) => n + h.length, 0) / count;
  const chunks: typeof holes[] = [];
  for (let i = 0; i < holes.length;) {
    const start = i;
    let n = 0;
    while (i < holes.length && (n < size || chunks.length === count - 1)) n += holes[i++].length;
    chunks.push(holes.slice(start, i));
  }
  try {
    const first = regions.map((r, i) => i === index ? { ...r, holes: chunks[0] } : r);
    const main = run(first, index);
    const rest = Promise.all(chunks.slice(1).map(chunk => run(chunk.map(outer => ({ outer, holes: [] })), -1)));
    const send = rest.then(parts => workers[0].postMessage(parts, parts.map(p => p.buffer as ArrayBuffer)));
    return (await Promise.all([main, send]))[0];
  } finally {
    await Promise.all(workers.map(w => w.terminate()));
  }
}
