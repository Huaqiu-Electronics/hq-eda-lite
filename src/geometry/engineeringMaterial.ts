import { BoxIndex } from "./boxIndex";
import type { CurveEdge, CurvePoint, CurveSet } from "./curveTypes";

/** 不可变整数材料的整边索引与点状态，供Full及热桥共用。实例只属于同次计算。 */
export class EngineeringMaterial {
  private readonly indexed = new WeakMap<CurveSet, { edges: CurveEdge[]; index: BoxIndex }>();
  edges(material: CurveSet, box: { minX: number; minY: number; maxX: number; maxY: number }) {
    let entry = this.indexed.get(material);
    if (!entry) {
      const edges = material.flatMap(region => [region.outer, ...region.holes].flat());
      if (edges.some(edge => edge.center)) throw new Error("geom.material_line");
      entry = { edges, index: new BoxIndex(edges.map(edge => ({
        minX: Math.min(edge.a.x, edge.b.x), minY: Math.min(edge.a.y, edge.b.y),
        maxX: Math.max(edge.a.x, edge.b.x), maxY: Math.max(edge.a.y, edge.b.y),
      }))) };
      this.indexed.set(material, entry);
    }
    return entry.index.query(box).map(index => entry!.edges[index]);
  }
  /** 完整整数线环绕数；返回 -1 外部、0 闭界、1 内部，不用浮点容差放宽资格。 */
  state(material: CurveSet, point: CurvePoint): number {
    if (![point.x, point.y].every(Number.isSafeInteger)) throw new Error("geom.material_point_integer");
    const px = BigInt(point.x), py = BigInt(point.y);
    let winding = 0;
    for (const edge of this.edges(material, { minX: point.x, minY: point.y, maxX: Infinity, maxY: point.y })) {
      const ax = BigInt(edge.a.x), ay = BigInt(edge.a.y), bx = BigInt(edge.b.x), by = BigInt(edge.b.y);
      const cross = (bx - ax) * (py - ay) - (by - ay) * (px - ax);
      if (cross === 0n && px >= (ax < bx ? ax : bx) && px <= (ax > bx ? ax : bx) &&
          py >= (ay < by ? ay : by) && py <= (ay > by ? ay : by)) return 0;
      if (ay <= py && by > py && cross > 0n) winding++;
      if (ay > py && by <= py && cross < 0n) winding--;
    }
    return winding ? 1 : -1;
  }

}
