import { BoxIndex } from "../../geometry/boxIndex";
import { EngineeringMaterial } from "../../geometry/engineeringMaterial";
import type { CurveBox, CurveEdge, CurvePoint, CurveRing, CurveSet } from "../../geometry/curveTypes";

const bounds = ({ a, b }: CurveEdge) => ({
  minX: Math.min(a.x, b.x), minY: Math.min(a.y, b.y),
  maxX: Math.max(a.x, b.x), maxY: Math.max(a.y, b.y),
});

function side({ a, b }: CurveEdge, p: CurvePoint) {
  return BigInt(b.x - a.x) * BigInt(p.y - a.y) - BigInt(b.y - a.y) * BigInt(p.x - a.x);
}

/** 只用于 Clipper 已规范化的整数直线材料。固定隔离环的索引跨轮共享。
 * 排除边界相交后，每个完整环的点状态恒定；双向检查以排除包含和孔内岛。 */
export class IsolationCheck {
  private readonly material = new EngineeringMaterial();
  private readonly rings: { ring: CurveRing; box: CurveBox; index: BoxIndex }[];
  skips = 0;

  constructor(private readonly isolation: CurveSet) {
    this.rings = isolation.flatMap(r => [r.outer, ...r.holes]).map(ring => {
      const boxes = ring.map(bounds);
      const box = boxes.reduce((a, b) => ({
        minX: Math.min(a.minX, b.minX), minY: Math.min(a.minY, b.minY),
        maxX: Math.max(a.maxX, b.maxX), maxY: Math.max(a.maxY, b.maxY),
      }));
      return { ring, box, index: new BoxIndex(boxes) };
    });
  }

  disjoint(current: CurveSet): boolean {
    for (const { ring, box, index } of this.rings) {
      if (this.material.state(current, ring[0].a) >= 0) return false;
      for (const edge of this.material.edges(current, box)) {
        for (const i of index.query(bounds(edge))) {
          const other = ring[i];
          if (side(edge, other.a) * side(edge, other.b) <= 0n &&
              side(other, edge.a) * side(other, edge.b) <= 0n) return false;
        }
      }
    }
    for (const region of current) for (const ring of [region.outer, ...region.holes]) {
      if (this.material.state(this.isolation, ring[0].a) >= 0) return false;
    }
    this.skips++;
    return true;
  }
}
