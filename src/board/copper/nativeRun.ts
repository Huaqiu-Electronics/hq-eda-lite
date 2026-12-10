import { performance } from "node:perf_hooks";
import { CurveMath } from "../../geometry/curveMath";
import { BoxIndex } from "../../geometry/boxIndex";
import { RegionCheck } from "../../geometry/regionCheck";
import { CLIP_CHORD_DBU, CLIP_CLEAR_DBU, ClipRegionBool } from "../../geometry/clipRegionBool";
import { COPPER_TOL, type CurveEdge, type CurveSet } from "../../geometry/curveTypes";
import { checkEngineeringOutput } from "../../geometry/engineeringOutput";
import { ThermalGeometry, type CopperThermal } from "./thermalGeometry";

export type CopperObstacle = { curves: CurveSet; clearance: number; sampledPad?: boolean };
export type CopperPlan = {
  base: CurveSet;
  board: CurveSet;
  obstacles: CopperObstacle[];
  tracks: { edge: CurveEdge; radius: number }[];
  minWidth: number;
  anchors?: CurveSet;
  islandMinArea?: number;
  thermals?: CopperThermal[];
};

/** Lite 铺铜流程。正式重铺注入 Clipper2 WASM 执行区域布尔，轮廓偏移使用 PCB 平面坐标。 */
export class CopperNativeRun {
  private math = new CurveMath();
  private readonly expanded = new Map<string, { curves: CurveSet; bytes: number }>();
  private expandedBytes = 0;
  private readonly expandedLimit = 16 * 1024 * 1024;
  constructor(private readonly turf = new ClipRegionBool()) {}

  /** 仅在同一次批次内复用完整输入一致的展开材料；按估算字节限制保留量。 */
  private material(key: string, build: () => CurveSet): CurveSet {
    const hit = this.expanded.get(key);
    if (hit) { this.expanded.delete(key); this.expanded.set(key, hit); return hit.curves; }
    const curves = build();
    const bytes = 2 * (key.length + JSON.stringify(curves).length);
    if (bytes > this.expandedLimit) return curves;
    while (this.expandedBytes + bytes > this.expandedLimit) {
      const oldest = this.expanded.keys().next().value as string;
      this.expandedBytes -= this.expanded.get(oldest)!.bytes; this.expanded.delete(oldest);
    }
    this.expanded.set(key, { curves, bytes }); this.expandedBytes += bytes;
    return curves;
  }

  /** 保守包围盒：圆弧采用整圆范围，确保不会遗漏可能相交的障碍。 */
  private bounds(edges: CurveEdge[]) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const edge of edges) {
      for (const p of [edge.a, edge.b]) {
        minX = Math.min(minX, p.x); minY = Math.min(minY, p.y);
        maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y);
      }
      if (edge.center) {
        minX = Math.min(minX, edge.center.x - edge.radius); maxX = Math.max(maxX, edge.center.x + edge.radius);
        minY = Math.min(minY, edge.center.y - edge.radius); maxY = Math.max(maxY, edge.center.y + edge.radius);
      }
    }
    return { minX, minY, maxX, maxY };
  }

  private intersects(a: ReturnType<CopperNativeRun['bounds']>, b: ReturnType<CopperNativeRun['bounds']>, margin: number) {
    return a.minX <= b.maxX + margin && a.maxX >= b.minX - margin &&
      a.minY <= b.maxY + margin && a.maxY >= b.minY - margin;
  }

  private validateTrack(edge: CurveEdge, radius: number) {
    const m = this.math;
    if (!(radius > 0) || !Number.isFinite(radius)) throw new Error("copper.native_track_width");
    const points = [edge.a, edge.b, ...(edge.center ? [edge.center] : [])];
    if (points.some(p => ![p.x, p.y].every(n => Number.isFinite(n) && Math.abs(n) <= 0x7fffffff)))
      throw new Error("copper.native_track_coordinate");
    if (!edge.center && m.distance(edge.a, edge.b) < 1e-6) throw new Error("copper.native_track_zero");
    if (edge.center && (!(edge.radius > 0) || !Number.isFinite(edge.radius) ||
        [edge.a, edge.b].some(p => Math.abs(m.distance(p, edge.center) - edge.radius) > 2)))
      throw new Error("copper.native_track_support");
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
    if (!Number.isSafeInteger(plan.minWidth) || plan.minWidth < 0) throw new Error("copper.native_min_width");
    const openingRadius = plan.minWidth ? Math.max(1, Math.floor(plan.minWidth / 2)) : 0;
    const erodedBase = boolean.offset(allowed, -CLIP_CLEAR_DBU - openingRadius);
    current = boolean.offset(allowed, -CLIP_CLEAR_DBU);
    const bounds = this.bounds(current.flatMap(region => region.outer));
    stamp("base_ms");
    const blockers: CurveSet = [], openedBlockers: CurveSet = [], physicalBlockers: CurveSet = [];
    for (const item of plan.obstacles) {
      if (!Number.isSafeInteger(item.clearance) || item.clearance < 0) throw new Error("copper.native_clearance");
      const source = check.normalize(item.curves);
      if (!this.intersects(bounds, this.bounds(source.flatMap(region => region.outer)), item.clearance + CLIP_CLEAR_DBU)) continue;
      const clearance = item.clearance + CLIP_CLEAR_DBU;
      physicalBlockers.push(...this.material(JSON.stringify(["offset", item.clearance, source]), () => boolean.offset(source, item.clearance)));
      blockers.push(...this.material(JSON.stringify(["offset", clearance, source]), () => boolean.offset(source, clearance)));
      if (openingRadius) openedBlockers.push(...this.material(JSON.stringify(["offset", clearance + openingRadius, source]),
        () => boolean.offset(source, clearance + openingRadius)));
    }
    for (const track of plan.tracks) {
      this.validateTrack(track.edge, track.radius);
      if (!this.intersects(bounds, this.bounds([track.edge]), track.radius + CLIP_CLEAR_DBU)) continue;
      const radius = track.radius + CLIP_CLEAR_DBU;
      physicalBlockers.push(...this.material(JSON.stringify(["track", track.radius, track.edge]), () => this.turf.stroke(track.edge, track.radius)));
      blockers.push(...this.material(JSON.stringify(["track", radius, track.edge]), () => this.turf.stroke(track.edge, radius)));
      if (openingRadius) openedBlockers.push(...this.material(JSON.stringify(["track", radius + openingRadius, track.edge]),
        () => this.turf.stroke(track.edge, radius + openingRadius)));
    }
    stamp("expand_ms");
    current = boolean.run("difference", current, blockers);
    stamp("difference_ms");
    if (openingRadius && current.length) {
      // PilotCore：从原来源构造腐蚀态，而非先将差集折线再次腐蚀；恢复原半宽后裁回安全域。
      const eroded = boolean.run("difference", erodedBase, openedBlockers);
      const restored = boolean.offset(eroded, openingRadius);
      current = boolean.run("intersection", restored, current);
    }
    stamp("opening_ms");
    // 在开运算之后扣除隔离带，保留规则指定的热焊盘辐条宽度。
    const thermal = new ThermalGeometry(boolean);
    const cuts = thermal.cuts(plan.thermals ?? [], current, plan.minWidth);
    if (cuts.length) {
      const isolation = cuts.flatMap(cut => cut.obstacle);
      current = boolean.run("difference", current, isolation);
      blockers.push(...isolation);
      stamp("thermal_ms");
    }
    // 精确结果必须在许可域内且不穿障；不用整板周长乘容差掩盖局部越界。
    checkEngineeringOutput(current);
    const outside = boolean.run("difference", current, allowed);
    const overlap = boolean.run("intersection", current, physicalBlockers);
    // 从原来源按原间距重建验收材料；构造guard不作为间距放宽或面积容差。
    if (outside.length || overlap.length) throw new Error("copper.native_output_domain");
    // 与 CopperIntRows 一致，发布完整原整数点，禁止末尾取整或二次Union修面。
    const published = current;
    const assessed = cuts.map(cut => thermal.assess(cut, published));
    const diagnose = plan.anchors !== undefined || plan.islandMinArea !== undefined;
    const regions = diagnose ? this.islandConnectivity(
      published, [...(plan.anchors ?? []), ...assessed.flatMap(item => item.roots)]) : undefined;
    const threshold = plan.islandMinArea;
    const curves = threshold === undefined ? published : published.filter((region, index) =>
      regions![index].connected || (threshold > 0 && this.islandArea(region) >= threshold));
    const finalThermal = curves.length === published.length ? assessed : cuts.map(cut => thermal.assess(cut, curves));
    const islands = regions && {
      connected: regions.filter(region => region.connected).length,
      isolated: regions.filter(region => !region.connected).length,
      regions,
      ...(threshold === undefined ? {} : { removed: published.length - curves.length }),
    };
    stamp("check_ms");
    return { curves, report: { ok: true, offset_mode: "typescript_clipper2_wasm", material_representation: "line",
      chord_error_dbu: CLIP_CHORD_DBU, clearance_margin_dbu: CLIP_CLEAR_DBU,
      native_only: false, native_arcs: 0,
      engineering_alignment: "integer_dbu", coordinate_grid_dbu: 1, construction_guard_dbu: CLIP_CLEAR_DBU,
      source_domain_verified: true,
      publication_source_reused: true, publication_rounding: false,
      min_width_dbu: plan.minWidth, quantization_dbu: 0, thermal: finalThermal.map(item => item.report), islands,
      ...stages, elapsed_ms: performance.now() - start } };
  }

  /** 每个外环及其孔是一个铜岛。只有正面积交集才算接网。 */
  private islandConnectivity(curves: CurveSet, anchors: CurveSet) {
    const index = new BoxIndex(anchors.map(anchor => this.math.ringBox(anchor.outer)));
    return curves.map((region, ordinal) => {
      // 仅排除闭界严格分离的锚点；最终接触仍由真实几何正面积交集判断。
      const candidates = index.query(this.math.ringBox(region.outer)).map(i => anchors[i]);
      const roots = this.turf.run("union", candidates);
      return { index: ordinal, connected: roots.length > 0 && this.turf.run("intersection", [region], roots).length > 0 };
    });
  }

  /** 按局部原点计算外环减孔的面积，避免大坐标抵消。面积单位为 DBU²。 */
  private islandArea(region: CurveSet[number]) {
    const area = (ring: typeof region.outer) => {
      const origin = ring[0].a;
      return Math.abs(ring.reduce((sum, edge) => sum +
        this.math.cross(this.math.sub(edge.a, origin), this.math.sub(edge.b, origin)), 0)) / 2;
    };
    return area(region.outer) - region.holes.reduce((sum, hole) => sum + area(hole), 0);
  }
}
