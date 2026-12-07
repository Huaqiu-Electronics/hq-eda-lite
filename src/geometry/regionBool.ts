import { CurveMath } from "./curveMath";
import { CurveHits } from "./curveHits";
import { COPPER_TOL, type CurveEdge, type CurveOp, type CurvePoint, type CurveRing, type CurveSet } from "./curveTypes";

/** 原生线弧排列：解析求交、切分、材料侧选边和闭环。失败不返回部分铜面。 */
export class RegionBool {
  private math = new CurveMath();
  private hits = new CurveHits();
  private winding(ring: CurveRing) {
    const bounds = this.math.ringBox(ring);
    return (p: CurvePoint) => p.x < bounds.minX || p.x > bounds.maxX || p.y < bounds.minY || p.y > bounds.maxY
      ? 0 : this.math.winding(ring, p);
  }
  private query(set: CurveSet) {
    const entries = set.map(region => ({ outer: this.winding(region.outer), holes: region.holes.map(hole => this.winding(hole)) }));
    return (p: CurvePoint) => entries.some(region => region.outer(p) !== 0 && !region.holes.some(hole => hole(p) !== 0));
  }
  run(op: CurveOp, left: CurveSet, right: CurveSet = []): CurveSet {
    const m = this.math;
    const a = left.flatMap(region => [region.outer, ...region.holes]);
    const b = right.flatMap(region => [region.outer, ...region.holes]);
    // 候选边分类复用解析包围盒，避免每条边对全板每个圆孔执行射线求交。
    const positive = a.map(ring => this.winding(ring)), lQuery = this.query(left), rQuery = this.query(right);
    const inside = (p: CurvePoint) => {
      if (op === "positive") return positive.reduce((sum, winding) => sum + winding(p), 0) > 0;
      const l = lQuery(p), r = rQuery(p);
      return op === "union" ? l || r : op === "intersection" ? l && r : l && !r;
    };
    return this.arrange([...a, ...b], inside);
  }
  arrange(rings: CurveRing[], inside: (point: CurvePoint) => boolean): CurveSet {
    const m = this.math;
    const sources = rings.flat().map(edge => ({ edge, box: m.box(edge), cuts: [0, 1] }));
    if (sources.length > 250_000) throw new Error("geom.piece_budget");
    const order = sources.map((_, i) => i).sort((a, b) => sources[a].box.minX - sources[b].box.minX || a - b);
    let comparisons = 0;
    for (let i = 0; i < order.length; i++) {
      const a = sources[order[i]];
      for (let j = i + 1; j < order.length; j++) {
        const b = sources[order[j]];
        if (b.box.minX > a.box.maxX + 1e-5) break;
        if (!m.overlap(a.box, b.box, 1e-5)) continue;
        if (++comparisons > 20_000_000) throw new Error("geom.intersection_budget");
        for (const point of this.hits.run(a.edge, b.edge)) for (const source of [a, b]) {
          let t = m.parameter(source.edge, point);
          if (m.near(point, source.edge.a, 1e-5)) t = 0;
          else if (m.near(point, source.edge.b, 1e-5)) t = 1;
          if (t > 1e-10 && t < 1 - 1e-10) source.cuts.push(t);
        }
      }
    }
    const chosen: CurveEdge[] = [], keys = new Set<string>();
    for (const { edge, cuts } of sources) {
      cuts.sort((a, b) => a - b);
      const unique = cuts.filter((t, i) => !i || t - cuts[i - 1] > 1e-10);
      for (let i = 1; i < unique.length; i++) {
        const lo = unique[i - 1], hi = unique[i];
        const piece = { ...edge, a: m.at(edge, lo), b: m.at(edge, hi) };
        const length = edge.center ? edge.radius * Math.abs(m.sweep(edge)) * (hi - lo) : m.distance(piece.a, piece.b);
        if (length < 1e-5) continue;
        const p = m.at(edge, (lo + hi) / 2), t = m.tangent(edge, (lo + hi) / 2);
        // 查询点始终在原生曲线法线侧；采样不参与求交、偏移或持久化。
        const probe = Math.min(0.1, length / 1000);
        const l = inside({ x: p.x - t.y * probe, y: p.y + t.x * probe });
        const r = inside({ x: p.x + t.y * probe, y: p.y - t.x * probe });
        if (l === r) continue;
        const oriented = l ? piece : m.reverse(piece);
        const key = this.key(oriented.a) + ":" + this.key(oriented.b) + ":" + this.key(m.at(oriented, 0.5));
        if (!keys.has(key)) { keys.add(key); chosen.push(oriented); }
      }
    }
    return this.assemble(chosen);
  }
  private key(point: CurvePoint) { return Math.round(point.x * 1e5) + "," + Math.round(point.y * 1e5); }
  private assemble(edges: CurveEdge[]): CurveSet {
    const m = this.math, starts = new Map<string, number[]>();
    edges.forEach((edge, i) => {
      const key = this.key(edge.a);
      if (!starts.has(key)) starts.set(key, []);
      starts.get(key).push(i);
    });
    const used = new Set<number>(), rings: CurveRing[] = [];
    for (let i = 0; i < edges.length; i++) {
      if (used.has(i)) continue;
      const ring: CurveRing = [], first = this.key(edges[i].a);
      let index = i;
      while (!used.has(index)) {
        const edge = edges[index];
        used.add(index); ring.push(edge);
        const key = this.key(edge.b);
        if (key === first) break;
        const choices = (starts.get(key) || []).filter(n => !used.has(n));
        if (!choices.length) throw new Error(`geom.face_graph: native boundary is not closed at ${key}`);
        const tangent = m.tangent(edge, 1), reverse = Math.atan2(-tangent.y, -tangent.x);
        choices.sort((a, b) => {
          const ta = m.tangent(edges[a], 0), tb = m.tangent(edges[b], 0);
          return m.angle(reverse - Math.atan2(ta.y, ta.x)) - m.angle(reverse - Math.atan2(tb.y, tb.x)) || a - b;
        });
        index = choices[0];
      }
      if (this.key(ring.at(-1).b) !== first) throw new Error("geom.face_graph: incomplete cycle");
      // 同一解析交点的浮点求值可相差数个 ULP；连接使用唯一顶点，避免下一轮射线重复计数。
      for (let j = 1; j < ring.length; j++) ring[j].a = ring[j - 1].b;
      ring.at(-1).b = ring[0].a;
      if (Math.abs(m.area(ring)) > COPPER_TOL.area) rings.push(this.merge(ring));
    }
    const result = rings.filter(ring => m.area(ring) > 0).map(outer => ({ outer, holes: [] as CurveRing[] }));
    for (const hole of rings.filter(ring => m.area(ring) < 0)) {
      const point = m.at(hole[0], 0.5);
      const owners = result.filter(region => m.winding(region.outer, point) !== 0)
        .sort((a, b) => m.area(a.outer) - m.area(b.outer));
      if (!owners.length) throw new Error("geom.face_invalid: hole has no outer boundary");
      owners[0].holes.push(hole);
    }
    return result;
  }
  private merge(ring: CurveRing): CurveRing {
    const m = this.math, output: CurveRing = [];
    for (const edge of ring) {
      const last = output.at(-1);
      if (last && !last.center && !edge.center && Math.abs(m.cross(m.tangent(last, 1), m.tangent(edge, 0))) < 1e-10
          && m.tangent(last, 1).x * m.tangent(edge, 0).x + m.tangent(last, 1).y * m.tangent(edge, 0).y > 0) last.b = edge.b;
      else output.push({ ...edge });
    }
    return output;
  }
}
