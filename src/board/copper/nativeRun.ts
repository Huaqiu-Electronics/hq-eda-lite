import { performance } from "node:perf_hooks";
import { CurveMath } from "../../geometry/curveMath";
import { CurveOffset } from "../../geometry/curveOffset";
import { RegionBool } from "../../geometry/regionBool";
import { RegionCheck } from "../../geometry/regionCheck";
import { TURF_CHORD_DBU, TURF_CLEARANCE_DBU, type TurfRegionBool } from "../../geometry/turfRegionBool";
import { type CurveEdge, type CurveRing, type CurveSet } from "../../geometry/curveTypes";
import { CopperCurveCodec } from "./curveCodec";

export type CopperObstacle = { curves: CurveSet; clearance: number };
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
  private bool = new RegionBool();
  private offset = new CurveOffset();
  constructor(private readonly turf?: TurfRegionBool) {}

  stroke(edge: CurveEdge, radius: number): CurveSet {
    const m = this.math;
    if (!(radius > 0) || !Number.isFinite(radius)) throw new Error("copper.native_track_width");
    const points = [edge.a, edge.b, ...(edge.center ? [edge.center] : [])];
    if (points.some(p => ![p.x, p.y].every(n => Number.isFinite(n) && Math.abs(n) <= 0x7fffffff)))
      throw new Error("copper.native_track_coordinate");
    if (!edge.center && m.distance(edge.a, edge.b) < 1e-6) throw new Error("copper.native_track_zero");
    if (edge.center && (!(edge.radius > 0) || !Number.isFinite(edge.radius) ||
        [edge.a, edge.b].some(p => Math.abs(m.distance(p, edge.center) - edge.radius) > 2)))
      throw new Error("copper.native_track_support");
    if (edge.center && m.near(edge.a, edge.b, 1e-6)) {
      const outer = m.circle(edge.center, edge.radius + radius);
      const holes = edge.radius > radius ? [m.reverseRing(m.circle(edge.center, edge.radius - radius))] : [];
      return [{ outer, holes }];
    }
    // 开路径左侧逆行、右侧顺行，两个端帽均为半圆；弧线保留原支撑圆。
    const right = this.offset.edge(edge, -radius), left = this.offset.edge(edge, radius);
    if (!left || !right) throw new Error("copper.native_track_radius_collapse");
    const ring: CurveRing = [right,
      { a: right.b, b: left.b, center: edge.b, radius, clockwise: false },
      m.reverse(left), { a: left.a, b: right.a, center: edge.a, radius, clockwise: false }];
    return this.bool.run("positive", [{ outer: ring, holes: [] }]);
  }
  run(plan: CopperPlan) {
    const start = performance.now(), stages: Record<string, number> = {};
    let phase = start;
    const stamp = (name: string) => { const now = performance.now(); stages[name] = now - phase; phase = now; };
    const check = new RegionCheck();
    const boolean = this.turf ?? this.bool;
    let current = boolean.run("union", check.normalize(plan.base));
    if (!current.length) throw new Error("copper.native_base");
    if (plan.board.length) current = boolean.run("intersection", current, boolean.run("union", check.normalize(plan.board)));
    if (!current.length) throw new Error("geom.board_clip_empty");
    const allowed = current;
    stamp("base_ms");
    const blockers: CurveSet = [];
    for (const item of plan.obstacles) {
      if (!Number.isSafeInteger(item.clearance) || item.clearance < 0) throw new Error("copper.native_clearance");
      const source = check.normalize(item.curves);
      const expanded = this.offset.run(source, item.clearance);
      // 外扩后的圆角也会产生弦高误差，即使障碍原本全是直线。
      const hasArcs = expanded.some(({ outer, holes }) => [outer, ...holes].some(ring => ring.some(edge => edge.center)));
      blockers.push(...(this.turf && hasArcs ? this.offset.run(source, item.clearance + TURF_CLEARANCE_DBU) : expanded));
    }
    for (const track of plan.tracks) {
      blockers.push(...this.stroke(track.edge, track.radius + (this.turf ? TURF_CLEARANCE_DBU : 0)));
    }
    stamp("expand_ms");
    current = boolean.run("difference", current, blockers);
    stamp("difference_ms");
    current = this.offset.opening(current, plan.minWidth);
    if (this.turf) current = this.turf.run("union", current);
    stamp("opening_ms");
    // 精确结果必须在许可域内且不穿障；不用整板周长乘容差掩盖局部越界。
    check.normalize(current);
    if (boolean.run("difference", current, allowed).length || boolean.run("intersection", current, blockers).length)
      throw new Error("copper.native_output_domain");
    // 量化器逐边证明舍入位移上限，并重新验证最终 DTO 拓扑。
    const curves = new CopperCurveCodec().quantize(current);
    stamp("check_ms");
    return { curves, report: { ok: true, offset_mode: this.turf ? "typescript_turf" : "typescript_native",
      material_representation: this.turf ? "line" : "line_arc",
      ...(this.turf ? { chord_error_dbu: TURF_CHORD_DBU, clearance_margin_dbu: TURF_CLEARANCE_DBU } : {}),
      native_only: !this.turf, native_arcs: curves.flatMap(r => [r.outer, ...r.holes]).flat().filter(e => e.center).length,
      min_width_dbu: plan.minWidth, quantization_dbu: 2.5, thermal: [], ...stages, elapsed_ms: performance.now() - start } };
  }
}
