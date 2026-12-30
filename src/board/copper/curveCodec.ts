import { ClipRegionBool } from "../../geometry/clipRegionBool";
import { CurveMath } from "../../geometry/curveMath";
import { RegionCheck } from "../../geometry/regionCheck";
import type { CurveEdge, CurveRing, CurveSet } from "../../geometry/curveTypes";
import { resolveCopperTraceArc } from "./traceArc";
import { checkEngineeringOutput } from "../../geometry/engineeringOutput";
import { RegionNormalize } from "../../geometry/regionNormalize";

export type CopperContour = { area?: boolean; role: number; segments: Record<string, unknown>[]; preserveShortEdges?: boolean };

/** 按有序公共段读取轮廓。区域图元和走线仍使用各自的方向字段。 */
export class CopperCurveCodec {
  private math = new CurveMath();
  private normalizer = new RegionNormalize();
  edge(row: Record<string, unknown>, track = false, area = false): CurveEdge {
    const suffix = track ? "_mm" : "";
    const edge: CurveEdge = {
      a: { x: Number(row["x1" + suffix]), y: Number(row["y1" + suffix]) },
      b: { x: Number(row["x2" + suffix]), y: Number(row["y2" + suffix]) },
    };
    const kind = Number(row.segment_type);
    if (!track && !area && ![edge.a.x, edge.a.y, edge.b.x, edge.b.y].every(Number.isSafeInteger))
      throw new Error("copper.invalid_public_point");
    if (kind === 1) {
      if (!track && !area && [row.cx, row.cy, row.radius, row.sweep_angle_deg]
        .some(value => value != null && value !== "" && value !== "NULL")) throw new Error("copper.invalid_public_line");
      return edge;
    }
    if (kind !== 2 && (track || kind !== 3 || !("sweep_angle_deg" in row))) throw new Error("copper.native_segment_unsupported");
    edge.center = { x: Number(row["cx" + suffix]), y: Number(row["cy" + suffix]) };
    edge.radius = Number(row["radius" + suffix]);
    if ((track || area) && Number(row.radius_y) > 0 && Math.abs(Number(row.radius_y) - edge.radius) > 1)
      throw new Error("copper.native_ellipse_unsupported");
    if (!track && !area) {
      const sweep = Number(row.sweep_angle_deg);
      if (row.cx == null || row.cy == null || !Number.isSafeInteger(edge.center.x) || !Number.isSafeInteger(edge.center.y) ||
          !Number.isSafeInteger(edge.radius) || !(edge.radius > 0) || !Number.isFinite(sweep) ||
          (kind === 3 ? Math.abs(sweep) !== 360 : !sweep || Math.abs(sweep) >= 360))
        throw new Error("copper.invalid_public_arc");
      edge.clockwise = sweep < 0;
      const ends = this.math.distance(edge.a, edge.b);
      if ((kind === 3) !== (ends === 0) ||
          [edge.a, edge.b].some(p => Math.abs(this.math.distance(p, edge.center) - edge.radius) > 2) ||
          Math.abs(this.math.sweep(edge) - sweep * Math.PI / 180) * edge.radius > 4)
        throw new Error("copper.public_arc_mismatch");
    } else edge.clockwise = Number(row.clockwise) !== 0;
    if (!edge.radius) edge.radius = this.math.distance(edge.a, edge.center);
    return track ? resolveCopperTraceArc(edge) : edge;
  }
  ring(contour: CopperContour, output = false): CurveRing {
    if (!contour.area) {
      const rows = contour.segments;
      if (!rows.length) throw new Error("copper.empty_contour");
      for (const [i, row] of rows.entries()) {
        const next = rows[(i + 1) % rows.length];
        if (Number(row.x2) !== Number(next.x1) || Number(row.y2) !== Number(next.y1))
          throw new Error("copper.open_contour");
        if (Number(row.segment_type) === 3 && (rows.length !== 1 || Number(row.seq_no) !== 0))
          throw new Error("copper.invalid_circle");
      }
    }
    if (contour.segments.length === 1 && Number(contour.segments[0].segment_type) === 3) {
      const circle = this.edge(contour.segments[0]);
      const arcs = this.math.circle(circle.center!, circle.radius!);
      return circle.clockwise ? this.math.reverseRing(arcs) : arcs;
    }
    const ring = contour.segments.map(row => this.edge(row, false, contour.area));
    if (output) return ring;
    // V5 RegionNorm 只清理本次计算的输入，不回写或猜改持久化 BASE。
    const cleaned = this.normalizer.clean(ring);
    // 极窄的挖空区两端可能只有 2 DBU。若清理折叠了直线环，直接校验原始整数边界。
    const normalized = contour.preserveShortEdges && cleaned.length < 3 && ring.length >= 3 &&
      ring.every(edge => !edge.center) ? ring : cleaned;
    new RegionCheck().ring(normalized);
    return normalized;
  }
  // 只在已确认的 AD 输入上处理回折边。禁止更改持久化来源、修补 ACTUAL 或跳过输出校验。
  sourceRegions(regions: CopperContour[][], origin: () => string): CurveSet {
    return regions.flatMap(contours => {
      try { return this.regions([contours]); } catch (error) {
        if (!(error instanceof Error) || error.message !== "geom.ring_self_intersection" ||
            contours.length !== 1 || contours[0].role !== 1) throw error;
        const kind = origin();
        if (kind !== "altium" && kind !== "altium_region") throw error;
        const ring = this.normalizer.clean(this.ring(contours[0], true));
        if (Math.abs(this.math.area(ring)) <= 1) throw error;
        const clip = new ClipRegionBool();
        // 固定图元是避让障碍，两种绕向均须保留。板框与可铺域只允许主绕向。
        const material = kind === "altium_region" ? clip.run("union", [{ outer: ring, holes: [] }]) : clip.positiveOutline(ring);
        if (!material.length) throw error;
        // 交点取整可能令极小回折岛反向。按 PolyTree 岛孔角色规范方向，再做完整整数拓扑检查。
        // PolyTree 可能把点接触的孔和外环输出为一条路径。保留共端点，
        // 仅按树中角色统一绕向，交叉、重叠和孔归属由整数输出校验判定。
        const orient = (path: CurveRing, outer: boolean) =>
          (this.math.area(path) > 0) === outer ? path : this.math.reverseRing(path);
        const checked = checkEngineeringOutput(material.map(({ outer, holes }) => ({
          outer: orient(outer, true), holes: holes.map(hole => orient(hole, false)),
        })));
        return checked.map(region => ({ ...region, altiumClipped: true }));
      }
    });
  }

  regions(regions: CopperContour[][], output = false): CurveSet {
    const material = regions.map(contours => {
      const outer = contours.filter(contour => contour.role === 1);
      if (outer.length !== 1 || contours.some(contour => contour.role !== 1 && contour.role !== 2))
        throw new Error("copper.contour_roles");
      return { outer: this.ring(outer[0], output), holes: contours.filter(contour => contour.role === 2).map(contour => this.ring(contour, output)) };
    });
    if (output && material.every(region => [region.outer, ...region.holes].every(ring => ring.every(edge => !edge.center))))
      return checkEngineeringOutput(material);
    return new RegionCheck().normalize(material);
  }
}
