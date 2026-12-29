import { ClipRegionBool } from "../../geometry/clipRegionBool";
import { CurveMath } from "../../geometry/curveMath";
import { RegionCheck } from "../../geometry/regionCheck";
import type { CurveEdge, CurveRing, CurveSet } from "../../geometry/curveTypes";
import { CopperRingCodec } from "./ringCodec";
import { resolveCopperTraceArc } from "./traceArc";
import { checkEngineeringOutput } from "../../geometry/engineeringOutput";
import { RegionNormalize } from "../../geometry/regionNormalize";

export type CopperContour = { role: number; ringData?: unknown; segments: Record<string, unknown>[]; preserveShortEdges?: boolean };

/** 正式环材料解码。紧凑点环与原生段互斥；不拟合、离散或修补来源曲线。 */
export class CopperCurveCodec {
  private math = new CurveMath();
  private codec = new CopperRingCodec();
  private normalizer = new RegionNormalize();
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
    return track ? resolveCopperTraceArc(edge) : edge;
  }
  ring(contour: CopperContour, output = false): CurveRing {
    const blob = this.codec.bytes(contour.ringData);
    if (blob.length && contour.segments.length) throw new Error("copper.ring_duplicate_material");
    const ring = blob.length ? this.math.lines(this.codec.decode(blob)) : contour.segments.map(row => this.edge(row));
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
