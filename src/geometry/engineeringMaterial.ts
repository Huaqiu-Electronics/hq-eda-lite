import { BoxIndex } from "./boxIndex";
import type { CurveBox, CurveEdge, CurvePoint, CurveRing, CurveSet } from "./curveTypes";

type RingView = { ring: CurveRing; box: CurveBox; bands?: CurveEdge[][] };
type MaterialView = { rings: RingView[]; index: BoxIndex };

/** 不可变整数材料的局部查询。缓存随本次计算释放，新材料只共享身份不变的完整环。 */
export class EngineeringMaterial {
  private readonly indexed = new WeakMap<CurveSet, MaterialView>();
  private readonly views = new WeakMap<CurveRing, RingView>();

  private view(ring: CurveRing): RingView {
    const cached = this.views.get(ring);
    if (cached) return cached;
    const box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    for (const edge of ring) {
      if (edge.center) throw new Error("geom.material_line");
      box.minX = Math.min(box.minX, edge.a.x, edge.b.x);
      box.minY = Math.min(box.minY, edge.a.y, edge.b.y);
      box.maxX = Math.max(box.maxX, edge.a.x, edge.b.x);
      box.maxY = Math.max(box.maxY, edge.a.y, edge.b.y);
    }
    const result = { ring, box };
    this.views.set(ring, result);
    return result;
  }

  private local(material: CurveSet, box: CurveBox): RingView[] {
    let entry = this.indexed.get(material);
    if (!entry) {
      // 外环、孔、孔内岛各自保留方向和输入顺序，不靠包围盒判断实际接触。
      const rings = material.flatMap(region => [region.outer, ...region.holes])
        .filter(ring => ring.length).map(ring => this.view(ring));
      entry = { rings, index: new BoxIndex(rings.map(r => r.box)) };
      this.indexed.set(material, entry);
    }
    return entry.index.query(box).map(i => entry.rings[i]);
  }

  /** 圆盘相切检查需要所有闭界相交的整边；保持原始顺序，避免跨带重复。 */
  edges(material: CurveSet, box: CurveBox): CurveEdge[] {
    const edges: CurveEdge[] = [];
    for (const view of this.local(material, box)) {
      for (const edge of this.candidates(view, box.minY, box.maxY)) {
        const { a, b } = edge;
        if (Math.min(a.x, b.x) > box.maxX || Math.max(a.x, b.x) < box.minX ||
            Math.min(a.y, b.y) > box.maxY || Math.max(a.y, b.y) < box.minY) continue;
        edges.push(edge);
      }
    }
    return edges;
  }

  /** 长环仅在首次点查询时按高度分带。端点所在带两端都包含，水平边也参与边界判定。 */
  private candidates(view: RingView, minY: number, maxY: number): CurveRing {
    const { ring, box } = view;
    if (ring.length < 64 || view.bands?.length === 0) return ring;
    const count = Math.min(256, Math.ceil(Math.sqrt(ring.length)));
    const scale = count / (box.maxY - box.minY + 1);
    const band = (v: number) => Math.max(0, Math.min(count - 1, Math.floor((v - box.minY) * scale)));
    // 查询窗跨带时顺扫原环，避免重复边和跨带重排。点查询始终只命中一个带。
    const first = band(minY);
    if (first !== band(maxY)) return ring;
    if (!view.bands) {
      const bands: CurveEdge[][] = Array.from({ length: count }, () => []);
      let remaining = ring.length * 8;
      for (const edge of ring) {
        const lo = band(Math.min(edge.a.y, edge.b.y)), hi = band(Math.max(edge.a.y, edge.b.y));
        // 锯齿长边可能贯穿全部分带，超出引用预算时退回原环扫描。
        remaining -= hi - lo + 1;
        if (remaining < 0) { view.bands = []; return ring; }
        for (let i = lo; i <= hi; i++) bands[i].push(edge);
      }
      view.bands = bands;
    }
    return view.bands[first] ?? ring;
  }

  /** 完整闭环在包围盒外绕数为零；候选环仍用精确整数叉积，返回 -1 外部、0 边界、1 内部。 */
  state(material: CurveSet, point: CurvePoint): number {
    if (![point.x, point.y].every(Number.isSafeInteger)) throw new Error("geom.material_point_integer");
    const px = BigInt(point.x), py = BigInt(point.y);
    let winding = 0;
    const { x, y } = point;
    for (const view of this.local(material, { minX: x, maxX: x, minY: y, maxY: y })) {
      for (const { a, b } of this.candidates(view, y, y)) {
        if (y < Math.min(a.y, b.y) || y > Math.max(a.y, b.y) || x > Math.max(a.x, b.x)) continue;
        const ax = BigInt(a.x), ay = BigInt(a.y), bx = BigInt(b.x), by = BigInt(b.y);
        const cross = (bx - ax) * (py - ay) - (by - ay) * (px - ax);
        if (cross === 0n && x >= Math.min(a.x, b.x)) return 0;
        if (ay <= py && by > py && cross > 0n) winding++;
        if (ay > py && by <= py && cross < 0n) winding--;
      }
    }
    return winding ? 1 : -1;
  }
}
