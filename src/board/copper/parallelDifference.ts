import { MessageChannel, receiveMessageOnPort, Worker } from "node:worker_threads";
import { freemem } from "node:os";
import { ClipRegionBool } from "../../geometry/clipRegionBool";
import { ClipperRuntime } from "../../geometry/clipperRuntime";
import type { CurveSet } from "../../geometry/curveTypes";
import { packOffset, unpackOffset } from "./packedOffset";

export async function differenceJob(data: Float64Array, error: number) {
  await ClipperRuntime.load();
  const clip = new ClipRegionBool(error);
  const result = packOffset(clip.packedDifference(data), Infinity)!;
  return { result, profile: clip.profile };
}

/** 借用批次内一个空闲线程，层线程同时执行独立的内缩恢复。只在收取时检查一次，
 * 不阻塞事件循环等候辅助线程。无可用结果时由原串行路径完整重算。 */
export function startDifference(slots: Int32Array, clip: ClipRegionBool, base: CurveSet, blockers: CurveSet) {
  const n = Atomics.load(slots, 0);
  // 层并行优先，内存余量不足时不再为差集创建独立的 WASM 堆。
  if (n < 1 || freemem() < 4 * 1024 ** 3 || Atomics.compareExchange(slots, 0, n, n - 1) !== n) return;
  let worker: Worker | undefined;
  const { port1, port2 } = new MessageChannel();
  const close = () => {
    if (worker) void worker.terminate();
    port1.close();
    port2.close();
    Atomics.add(slots, 0, 1);
  };
  try {
    const data = clip.packDifference(base, blockers);
    worker = new Worker(`
      const { workerData:w } = require("node:worker_threads");
      if (w.module.endsWith(".ts")) require("tsx/cjs");
      require(w.module).differenceJob(w.data, w.error).then(value =>
        w.port.postMessage(value, [value.result.buffer]));`, {
      eval: true, workerData: { module: __filename, data, port: port2, error: clip.curveError },
      transferList: [port2, data.buffer],
    });
    // 工作线程异常与未及时完成一样，不能将部分结果交给调用方。
    worker.once("error", () => port1.close());
    return () => {
      try {
        const value = receiveMessageOnPort(port1)?.message;
        if (!value) return;
        for (const key of Object.keys(clip.profile) as (keyof typeof clip.profile)[])
          clip.profile[key] += value.profile[key];
        return unpackOffset(value.result);
      } finally { close(); }
    };
  } catch {
    close();
    return;
  }
}
