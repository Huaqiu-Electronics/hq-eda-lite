import { CurveMath } from "../../geometry/curveMath";
import { RegionCheck } from "../../geometry/regionCheck";
import type { CurveEdge, CurveRing, CurveSet } from "../../geometry/curveTypes";
import { CopperRingCodec } from "./ringCodec";

export type CopperContour = { role: number; ringData?: unknown; segments: Record<string, unknown>[] };

/** 正式环材料解码。紧凑点环与原生段互斥；不拟合、离散或修补来源曲线。 */
export class CopperCurveCodec {
  private math = new CurveMath();
  private codec = new CopperRingCodec();
  edge(row: Record<string, unknown>, track = false): CurveEdge {
    const suffix = track ? "_mm" : "";
    const edge: CurveEdge = {
      a: { x: Number(row["x1" + suffix]), y: Number(row["y1" + suffix]) },
      b: { x: Number(row["x2" + suffix]), y: Number(row["y2" + suffix]) },
    };
    const kind = Number(row.segment_type);
    if (kind === 1) return edge;
    if (kind !== 2) throw new Error("copper.native_segment_unsupported");
    edge.center = { x: Number(row["cx" + suffix]), y: Number(row["cy" + suffix]) };
    edge.radius = Number(row["radius" + suffix]);
    if (Number(row.radius_y) > 0 && Math.abs(Number(row.radius_y) - edge.radius) > 1)
      throw new Error("copper.native_ellipse_unsupported");
    edge.clockwise = Number(row.clockwise) !== 0;
    if (!edge.radius) edge.radius = this.math.distance(edge.a, edge.center);
    return edge;
  }
  ring(contour: CopperContour): CurveRing {
    const blob = this.codec.bytes(contour.ringData);
    if (blob.length && contour.segments.length) throw new Error("copper.ring_duplicate_material");
    const ring = blob.length ? this.math.lines(this.codec.decode(blob)) : contour.segments.map(row => this.edge(row));
    new RegionCheck().ring(ring);
    return ring;
  }
  regions(regions: CopperContour[][]): CurveSet {
    return new RegionCheck().normalize(regions.map(contours => {
      const outer = contours.filter(contour => contour.role === 1);
      if (outer.length !== 1 || contours.some(contour => contour.role !== 1 && contour.role !== 2))
        throw new Error("copper.contour_roles");
      return { outer: this.ring(outer[0]), holes: contours.filter(contour => contour.role === 2).map(contour => this.ring(contour)) };
    }));
  }
  quantize(source: CurveSet): CurveSet {
    const point = (p: { x: number; y: number }) => ({ x: Math.round(p.x), y: Math.round(p.y) });
    const ring = (input: CurveRing): CurveRing => input.flatMap(edge => {
      const output = { ...edge, a: point(edge.a), b: point(edge.b),
        ...(edge.center ? { center: point(edge.center), radius: Math.round(edge.radius) } : {}) };
      if (this.math.near(output.a, output.b, 1e-6) && (!edge.center || Math.abs(this.math.sweep(edge)) < Math.PI)) {
        // 亚 DBU 短边量化为同一点时删去该边；短弧绝不能据此解释为整圆。
        const bound = this.math.distance(edge.a, output.a) +
          (edge.center ? edge.radius * Math.abs(this.math.sweep(edge)) : this.math.distance(edge.a, edge.b));
        if (bound > 2.5) throw new Error("geom.quantization_collapse");
        return [];
      }
      if (edge.center) {
        const m = this.math;
        const angle = (e: CurveEdge) => Math.atan2(e.a.y - e.center.y, e.a.x - e.center.x);
        const start = m.angle(angle(output) - angle(edge) + Math.PI) - Math.PI;
        const end = start + m.sweep(output) - m.sweep(edge);
        // 两弧按相同参数配对：中心位移 + 半径舍入 + 最大角位移给出整弧距离上界。
        // 此检查也拒绝短弧端点舍入重合后意外变成整圆的分支翻转。
        const bound = m.distance(edge.center, output.center) + Math.abs(edge.radius - output.radius) +
          Math.max(edge.radius, output.radius) * Math.max(Math.abs(start), Math.abs(end));
        if (!Number.isFinite(bound) || bound > 2.5) throw new Error("geom.quantization_displacement");
      }
      return [output];
    });
    return new RegionCheck().normalize(source.map(region => ({ outer: ring(region.outer), holes: region.holes.map(ring) })));
  }
}
