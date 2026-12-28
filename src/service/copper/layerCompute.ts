import { Worker, parentPort } from "node:worker_threads";
import { packOffset, unpackOffset } from "../../board/copper/packedOffset";
import { ClipperRuntime } from "../../geometry/clipperRuntime";
import { CLIP_CLEAR_DBU, ClipRegionBool } from "../../geometry/clipRegionBool";
import { CopperNativeRun, higherScanBands, type CopperPlan } from "../../board/copper/nativeRun";
import type { CurveBox, CurveSet } from "../../geometry/curveTypes";
import { BoxIndex } from "../../geometry/boxIndex";
import { CurveMath } from "../../geometry/curveMath";
import { CopperFillSvc, type CopperPrepared } from "./fillService";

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
  const seen = new Set<CurveSet>();
  for (const source of layer) {
    try {
      if (helpers && Atomics.load(helpers, 0) >= 2) await prepareHigher(source, completed, existing, seen, helpers);
      const output = service.fill(source, completed);
      delete source.plan.preparedHigher;
      completed.set(source.id, output.curves);
      results.push({ id: source.id, output });
    } catch (cause) {
      const error = new Error(`铜区 ${source.id}（层 ${source.layer}）：${cause instanceof Error ? cause.message : String(cause)}`) as Error & { status?: number };
      if (cause instanceof Error && "status" in cause) error.status = Number(cause.status);
      throw error;
    }
  }
  return results;
}

// 仅为同一批次已完成的大铜岛预计算独立孔。按原顺序拼接，外岛扣孔与最终并集仍由原流程完成。
async function prepareHigher(source: CopperPrepared, completed: Map<string, CurveSet>,
  existing: Map<string, CurveSet>, seen: Set<CurveSet>, helpers: Int32Array) {
  const { plan } = source;
  if (!source.rules.mode) return;
  for (const high of source.higher) {
    const actual = completed.get(high.id);
    if (!actual?.length || existing.get(high.id) === actual || seen.has(actual)) continue;
    seen.add(actual);
    if (!actual.some(r => r.holes.length >= 128)) continue;
    const start = performance.now();
    const delta = high.clearance + CLIP_CLEAR_DBU;
    if (plan.upstreamOffsets?.get(actual)?.has(delta)) continue;
    const windows = plan.higherWindows?.get(high.id);
    const selected = windows ? higherScanBands(actual, windows, delta + CLIP_CLEAR_DBU) : actual;
    const region = selected.find(r => r.holes.length >= 128 && r.holes.reduce((n, h) => n + h.length, 0) >= 150000);
    if (!region) continue;
    const deltas = [delta];
    if (plan.minWidth) deltas.push(delta + Math.max(1, Math.floor(plan.minWidth / 2)));
    // 同一批次至多一个层借用额度；没有空闲核时直接走原同步路径。
    const count = Atomics.exchange(helpers, 0, 0);
    if (!count) return;
    try {
      const offsets = new Map<number, Float64Array>();
      await Promise.all(deltas.map(async d => {
        const rings = d === delta ? selected : windows ? higherScanBands(actual, windows, d + CLIP_CLEAR_DBU) : actual;
        const index = rings.findIndex(r => r.outer === region.outer);
        offsets.set(d, await parallelGrow(rings, index, d, Math.floor(count / deltas.length)));
      }));
      plan.preparedHigher = { actual, offsets, elapsed: performance.now() - start };
    } finally { Atomics.add(helpers, 0, count); }
    return;
  }
}

type GrowJob = { data: Float64Array; index: number; delta: number };

// 每个半径一个合并线程，先处理外环与第一段孔，再按输入顺序收集其余分段。
export async function growJob({ data, index, delta }: GrowJob) {
  const rest = index >= 0 ? new Promise<Float64Array[]>(resolve => parentPort!.once("message", resolve)) : undefined;
  await ClipperRuntime.load();
  const clip = new ClipRegionBool(), regions = unpackOffset(data);
  let curves: CurveSet;
  if (rest) {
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
