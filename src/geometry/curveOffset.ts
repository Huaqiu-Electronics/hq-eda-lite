import { CurveMath } from "./curveMath";
import { CurveHits } from "./curveHits";
import { RegionBool } from "./regionBool";
import { type CurveEdge, type CurveRing, type CurveSet } from "./curveTypes";

/** CurveOffset → 原生 Positive 成面 → 扣孔。仅支持当前迁移的 Round 连接。 */
export class CurveOffset {
  private math = new CurveMath();
  private hits = new CurveHits();
  private bool = new RegionBool();
  edge(edge: CurveEdge, left: number): CurveEdge | undefined {
    const m = this.math;
    if (!edge.center) {
      const tangent = m.tangent(edge, 0), dx = -tangent.y * left, dy = tangent.x * left;
      return { a: { x: edge.a.x + dx, y: edge.a.y + dy }, b: { x: edge.b.x + dx, y: edge.b.y + dy } };
    }
    const radius = edge.radius + (edge.clockwise ? left : -left);
    if (radius <= 1e-6) return;
    const project = (p: { x: number; y: number }) => {
      const d = m.distance(p, edge.center);
      return { x: edge.center.x + (p.x - edge.center.x) * radius / d, y: edge.center.y + (p.y - edge.center.y) * radius / d };
    };
    return { ...edge, a: project(edge.a), b: project(edge.b), radius };
  }
  ring(source: CurveRing, delta: number): CurveRing {
    const m = this.math, ring = m.area(source) > 0 ? source : m.reverseRing(source);
    const shifted = ring.map(edge => this.edge(edge, -delta));
    if (shifted.some(edge => !edge)) {
      // 坍塌弧不能用跨越其端点的直线伪造支撑；整圆坍塌是合法空结果。
      if (ring.every(edge => edge.center && m.near(edge.center, ring[0].center, 1e-6))) return [];
      throw new Error("geom.offset_arc_collapse");
    }
    const joins: CurveRing[] = [];
    for (let i = 0; i < ring.length; i++) {
      const j = (i + 1) % ring.length, a = shifted[i], b = shifted[j];
      if (m.near(a.b, b.a, 1e-5)) { b.a = a.b; joins.push([]); continue; }
      const ta = m.tangent(ring[i], 1), tb = m.tangent(ring[j], 0), turn = m.cross(ta, tb);
      const outer = turn * delta > 0;
      if (!outer) {
        const points = this.hits.support(a, b).sort((p, q) => m.distance(p, ring[i].b) - m.distance(q, ring[i].b));
        if (points.length) { a.b = points[0]; b.a = points[0]; joins.push([]); }
        else joins.push([{ a: a.b, b: b.a }]);
      } else joins.push([{ a: a.b, b: b.a, center: ring[i].b, radius: Math.abs(delta), clockwise: turn < 0 }]);
    }
    return shifted.flatMap((edge, i) => [edge, ...joins[i]]).filter(edge => edge.center || m.distance(edge.a, edge.b) > 1e-5);
  }
  run(source: CurveSet, delta: number): CurveSet {
    if (!delta || !source.length) return source;
    const m = this.math, pieces: CurveSet = [];
    for (const region of source) {
      const outer = this.ring(region.outer, delta);
      if (!outer.length) continue;
      const inward = delta < 0;
      const valid = (p: { x: number; y: number }) => m.winding(outer, p) > 0 && (!inward ||
        (m.winding(region.outer, p) !== 0 && region.outer.every(edge => m.edgeDistance(edge, p) >= -delta - 1e-5)));
      let material = this.bool.arrange([outer], valid);
      const voids: CurveSet = [];
      for (const hole of region.holes) {
        // 孔反向偏移也必须执行坍塌判定；越过中轴的反转轮廓不能成为伪孔。
        voids.push(...this.run([{ outer: hole, holes: [] }], -delta));
      }
      if (voids.length) material = this.bool.run("difference", material, voids);
      pieces.push(...material);
    }
    return this.bool.run("union", pieces);
  }
  opening(source: CurveSet, width: number): CurveSet {
    if (!Number.isSafeInteger(width) || width < 0) throw new Error("copper.native_min_width");
    if (!width || !source.length) return source;
    const radius = Math.max(1, Math.floor(width / 2));
    const eroded = this.run(source, -radius);
    if (!eroded.length) return [];
    // 与 V5 nativeOpening 相同：恢复半径减少 1 DBU，避免量化回涨。
    return this.run(eroded, radius > 1 ? radius - 1 : radius);
  }
}
