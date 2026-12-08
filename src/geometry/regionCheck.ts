import { CurveMath } from "./curveMath";
import { CurveHits } from "./curveHits";
import { COPPER_TOL, TAU, type CurveRing, type CurveSet } from "./curveTypes";

/** 发布前验证原生支撑曲线、闭合性及环自交；不以非空结果代替拓扑检查。 */
export class RegionCheck {
  private math = new CurveMath();
  private hits = new CurveHits();
  ring(ring: CurveRing) {
    const m = this.math;
    if (!ring.length) throw new Error("geom.ring_empty");
    for (let i = 0; i < ring.length; i++) {
      const edge = ring[i], next = ring[(i + 1) % ring.length];
      const points = [edge.a, edge.b, ...(edge.center ? [edge.center] : [])];
      if (points.some(p => ![p.x, p.y].every(n => Number.isFinite(n) && Math.abs(n) <= 0x7fffffff)))
        throw new Error("geom.coordinate_range");
      if (!m.near(edge.b, next.a, 1e-4)) throw new Error("geom.ring_open");
      if (edge.center) {
        if (!(edge.radius > 0) || !Number.isFinite(edge.radius) || Math.abs(m.sweep(edge)) > TAU + 1e-9 ||
            [edge.a, edge.b].some(p => Math.abs(m.distance(p, edge.center) - edge.radius) > 2 * COPPER_TOL.coordinate))
          throw new Error("geom.arc_support");
      } else if (m.distance(edge.a, edge.b) < 1e-6) throw new Error("geom.zero_line");
    }
    const ordered = ring.map((edge, index) => ({ index, box: m.box(edge) })).sort((a, b) => a.box.minX - b.box.minX);
    for (let a = 0; a < ordered.length; a++) for (let b = a + 1; b < ordered.length; b++) {
      if (ordered[b].box.minX > ordered[a].box.maxX) break;
      const i = Math.min(ordered[a].index, ordered[b].index), j = Math.max(ordered[a].index, ordered[b].index);
      if (!m.overlap(ordered[a].box, ordered[b].box)) continue;
      for (const point of this.hits.run(ring[i], ring[j])) {
        const adjacent = j === i + 1 || (i === 0 && j === ring.length - 1);
        const joint = [ring[i].a, ring[i].b].some(a => [ring[j].a, ring[j].b].some(b => m.near(a, b, 1e-4) && m.near(a, point, 1e-4)));
        if (!adjacent || !joint) throw new Error("geom.ring_self_intersection");
      }
    }
    if (Math.abs(m.area(ring)) <= COPPER_TOL.area) throw new Error("geom.ring_area");
  }
  private boundaries(a: CurveRing, b: CurveRing) {
    const m = this.math;
    const rightEdges = b.map(edge => ({ edge, box: m.box(edge) })).sort((x, y) => x.box.minX - y.box.minX);
    for (const left of a) {
      const box = m.box(left);
      for (const right of rightEdges) {
        if (right.box.minX > box.maxX) break;
        if (m.overlap(box, right.box) && this.hits.run(left, right.edge).length)
        throw new Error("geom.rings_intersect");
      }
    }
  }
  normalize(set: CurveSet): CurveSet {
    const m = this.math;
    return set.map(region => {
      this.ring(region.outer);
      region.holes.forEach(hole => this.ring(hole));
      const outer = m.area(region.outer) > 0 ? region.outer : m.reverseRing(region.outer);
      const holes = region.holes.map(hole => m.area(hole) < 0 ? hole : m.reverseRing(hole));
      const boxes = holes.map(hole => m.ringBox(hole));
      for (const [index, hole] of holes.entries()) {
        this.boundaries(outer, hole);
        if (!m.winding(outer, m.at(hole[0], 0.5))) throw new Error("geom.hole_outside");
        for (let j = 0; j < index; j++) {
          if (!m.overlap(boxes[index], boxes[j])) continue;
          const other = holes[j];
          this.boundaries(other, hole);
          if (m.winding(hole, m.at(other[0], 0.5)) || m.winding(other, m.at(hole[0], 0.5)))
            throw new Error("geom.holes_overlap");
        }
      }
      return { outer, holes };
    });
  }
}
