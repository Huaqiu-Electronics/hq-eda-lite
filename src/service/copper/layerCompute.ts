import { CopperNativeRun } from "../../board/copper/nativeRun";
import type { CurveSet } from "../../geometry/curveTypes";
import { CopperFillSvc, type CopperPrepared } from "./fillService";

/** 在单层按既定优先级计算；输入均为冻结值，工作线程不访问数据库。 */
export function computeCopperLayer(sources: CopperPrepared[], existing: Map<string, CurveSet>) {
  const service = new CopperFillSvc(), completed = new Map(existing);
  const layer = sources.map(source => ({ ...source, plan: { ...source.plan, frozenLayer: true } }));
  new CopperNativeRun().indexLayer(layer.map(source => source.plan));
  return layer.map(source => {
    try {
      const output = service.fill(source, completed);
      completed.set(source.id, output.curves);
      return { id: source.id, output };
    } catch (cause) {
      const error = new Error(`铜区 ${source.id}（层 ${source.layer}）：${cause instanceof Error ? cause.message : String(cause)}`) as Error & { status?: number };
      if (cause instanceof Error && "status" in cause) error.status = Number(cause.status);
      throw error;
    }
  });
}
