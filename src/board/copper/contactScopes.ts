import { BoxIndex } from "../../geometry/boxIndex";
import type { CurveBox } from "../../geometry/curveTypes";
import type { CopperContact } from "./planObjects";

/** Full 资格依赖范围；包含原点、完整物理铜与电气包络，未知范围保守全域。 */
export class ContactScopes {
  private readonly index: BoxIndex;
  constructor(objects: CopperContact[]) {
    this.index = new BoxIndex(objects.map(object => {
      if (object.connection.pattern !== "full" || object.baseClearance === undefined) {
        return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
      }
      const gap = object.kind === "track" ? 0 : object.baseClearance;
      const rings = object.body.flatMap(r => [r.outer, ...r.holes]);
      if (gap === undefined || !Number.isSafeInteger(gap) || gap < 0 || !rings.length || rings.some(r => !r.length)) {
        return { minX: -Infinity, minY: -Infinity, maxX: Infinity, maxY: Infinity };
      }
      const boxes: CurveBox[] = [];
      for (const ring of rings) for (const edge of ring) boxes.push({
        minX: Math.min(edge.a.x, edge.b.x), minY: Math.min(edge.a.y, edge.b.y),
        maxX: Math.max(edge.a.x, edge.b.x), maxY: Math.max(edge.a.y, edge.b.y),
      });
      // 采用比实际 offset 更保守的方形扩张；圆弧另以完整解析圆界覆盖。
      for (const ring of rings) for (const edge of ring) if (edge.center) boxes.push({
        minX: edge.center.x - edge.radius!, minY: edge.center.y - edge.radius!,
        maxX: edge.center.x + edge.radius!, maxY: edge.center.y + edge.radius!,
      });
      if (object.center) boxes.push({ minX: object.center.x, maxX: object.center.x,
        minY: object.center.y, maxY: object.center.y });
      // 当前 ClipRegionBool.offset 固定 Round join：扩张不超出原解析界加 gap。
      // 若未来切换 miter 必须同步改为实际包络闭界，不能沿用这个局部性证明。
      return { minX: Math.min(...boxes.map(b => b.minX)) - gap - 1,
        minY: Math.min(...boxes.map(b => b.minY)) - gap - 1,
        maxX: Math.max(...boxes.map(b => b.maxX)) + gap + 1,
        maxY: Math.max(...boxes.map(b => b.maxY)) + gap + 1 };
    }));
  }
  /** 闭界相交候选去重并维持原对象顺序。 */
  query(changes: CurveBox[]): Set<number> {
    return new Set(changes.flatMap(box => this.index.query(box)));
  }
}
