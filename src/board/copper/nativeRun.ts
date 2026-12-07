import { performance } from "node:perf_hooks";
import { CurveMath } from "../../geometry/curveMath";
import { RegionCheck } from "../../geometry/regionCheck";
import { TURF_CHORD_DBU, TURF_CLEARANCE_DBU, TurfRegionBool } from "../../geometry/turfRegionBool";
import { COPPER_TOL, type CurveEdge, type CurveSet } from "../../geometry/curveTypes";
import { CopperCurveCodec } from "./curveCodec";
import { CircularCutouts } from "./circularCutouts";

export type CopperObstacle = { curves: CurveSet; clearance: number; sampledPad?: boolean };
export type CopperPlan = {
  base: CurveSet;
  board: CurveSet;
  obstacles: CopperObstacle[];
  tracks: { edge: CurveEdge; radius: number }[];
  minWidth: number;
};

/** Lite 铺铜流程。正式重铺注入 Turf 执行区域布尔，轮廓偏移使用 PCB 平面坐标。 */
export class CopperNativeRun {
  private math = new CurveMath();
  constructor(private readonly turf = new TurfRegionBool()) {}

  private stroke(edge: CurveEdge, radius: number): CurveSet {
    const m = this.math;
    if (!(radius > 0) || !Number.isFinite(radius)) throw new Error("copper.native_track_width");
    const points = [edge.a, edge.b, ...(edge.center ? [edge.center] : [])];
    if (points.some(p => ![p.x, p.y].every(n => Number.isFinite(n) && Math.abs(n) <= 0x7fffffff)))
      throw new Error("copper.native_track_coordinate");
    if (!edge.center && m.distance(edge.a, edge.b) < 1e-6) throw new Error("copper.native_track_zero");
    if (edge.center && (!(edge.radius > 0) || !Number.isFinite(edge.radius) ||
        [edge.a, edge.b].some(p => Math.abs(m.distance(p, edge.center) - edge.radius) > 2)))
      throw new Error("copper.native_track_support");
    return this.turf.stroke(edge, radius + TURF_CLEARANCE_DBU);
  }
  run(plan: CopperPlan) {
    const start = performance.now(), stages: Record<string, number> = {};
    let phase = start;
    const stamp = (name: string) => { const now = performance.now(); stages[name] = now - phase; phase = now; };
    const check = new RegionCheck();
    const boolean = this.turf;
    let current = boolean.run("union", check.normalize(plan.base));
    if (!current.length) throw new Error("copper.native_base");
    if (plan.board.length) current = boolean.run("intersection", current, boolean.run("union", check.normalize(plan.board)));
    if (!current.length) throw new Error("geom.board_clip_empty");
    const allowed = current;
    stamp("base_ms");
    const blockers: CurveSet = [];
    const cutouts = new CircularCutouts();
    for (const item of plan.obstacles) {
      if (!Number.isSafeInteger(item.clearance) || item.clearance < 0) throw new Error("copper.native_clearance");
      const source = check.normalize(item.curves);
      const curved = source.some(({ outer, holes }) => [outer, ...holes].some(ring => ring.some(edge => edge.center)));
      const needsMargin = item.clearance > 0 || curved || item.sampledPad;
      const clearance = item.clearance + (needsMargin ? TURF_CLEARANCE_DBU : 0);
      cutouts.addSource(source, item.clearance);
      blockers.push(...boolean.offset(source, clearance));
    }
    for (const track of plan.tracks) {
      blockers.push(...this.stroke(track.edge, track.radius));
    }
    stamp("expand_ms");
    current = boolean.run("difference", current, blockers);
    stamp("difference_ms");
    if (!Number.isSafeInteger(plan.minWidth) || plan.minWidth < 0) throw new Error("copper.native_min_width");
    if (plan.minWidth && current.length) {
      const radius = Math.max(1, Math.floor(plan.minWidth / 2));
      const eroded = boolean.offset(current, -radius);
      const restored = boolean.offset(eroded, radius > 1 ? radius - 1 : radius);
      // 折线近似的恢复边界可能越过原铜面，开运算结果必须是原材料的子集。
      current = boolean.run("intersection", restored, current);
    }
    stamp("opening_ms");
    // 精确结果必须在许可域内且不穿障；不用整板周长乘容差掩盖局部越界。
    check.normalize(current);
    const outside = boolean.run("difference", current, allowed);
    const overlap = boolean.run("intersection", current, blockers);
    // 同一边界重复裁剪会产生浮点薄片。使用局部原点计算累计面积，
    // 只容许 RegionCheck 已采用的 1 DBU² 退化面积。
    const violation = [...outside, ...overlap].reduce((area, { outer }) => {
      const origin = outer[0].a;
      return area + Math.abs(outer.reduce((sum, edge) => sum +
        this.math.cross(this.math.sub(edge.a, origin), this.math.sub(edge.b, origin)), 0)) / 2;
    }, 0);
    if (violation > COPPER_TOL.area) {
      throw new Error("copper.native_output_domain");
    }
    // 量化器逐边证明舍入位移上限，并重新验证最终 DTO 拓扑。
    const quantized = new CopperCurveCodec().quantize(current);
    const curves = check.normalize(cutouts.restore(quantized, plan.minWidth));
    const nativeArcs = curves.reduce((n, { holes }) =>
      n + holes.reduce((count, ring) => count + ring.filter(edge => edge.center).length, 0), 0);
    stamp("check_ms");
    return { curves, report: { ok: true, offset_mode: "typescript_turf", material_representation: nativeArcs ? "line_arc" : "line",
      chord_error_dbu: TURF_CHORD_DBU, clearance_margin_dbu: TURF_CLEARANCE_DBU,
      native_only: false, native_arcs: nativeArcs,
      min_width_dbu: plan.minWidth, quantization_dbu: 2.5, thermal: [], ...stages, elapsed_ms: performance.now() - start } };
  }
}
