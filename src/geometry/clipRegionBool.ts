import type { Path64, Paths64, PolyPath64 } from "clipper2-wasm/dist/clipper2z";
import { ClipperRuntime } from "./clipperRuntime";
import { CurveMath } from "./curveMath";
import type { CurveEdge, CurveOp, CurveRing, CurveSet } from "./curveTypes";
import { ENGINEERING_ERROR_DBU, ENGINEERING_GUARD_DBU, engineeringRound, engineeringArcCount } from "./engineeringPrecision";
import { engineeringStroke } from "./engineeringStroke";

export const CLIP_SCALE = 1;
export const CLIP_CHORD_DBU = ENGINEERING_ERROR_DBU;
// 弦高之外保留端点与整数舍入预算，由调用方补偿障碍外侧。
export const CLIP_CLEAR_DBU = ENGINEERING_GUARD_DBU;

/** 原版 Clipper2 WASM 的 PCB 平面适配器；内存仅限一次同步调用。 */
export class ClipRegionBool {
  constructor(readonly curveError = ENGINEERING_ERROR_DBU) {
    if (!Number.isSafeInteger(curveError) || curveError < 1) throw new Error("geom.clip_error_budget");
  }
  get constructionGuard() { return 6 * this.curveError + 32; }
  // 所有 Clipper 输入输出均为原整数 DBU，发布时不再缩放或二次量化。
  private readonly scale = CLIP_SCALE;
  private readonly math = new CurveMath();
  private readonly prepared = new WeakMap<CurveSet, number[][]>();

  /** 缓存不可变输入的 JS 点列，避免长期持有 WASM 堆对象。 */
  prepare(set: CurveSet) { this.prepared.set(set, this.rings(set)); }

  /** 中心线圆头描边；输入和半径均使用 DBU。 */
  stroke(edge: CurveEdge, radius: number): CurveSet {
    if (!Number.isFinite(radius) || radius <= 0) throw new Error("geom.clip_radius");
    return this.run("union", engineeringStroke(edge, radius, this.curveError));
  }

  /** 合并材料后偏移，正值外扩、负值内缩。 */
  offset(set: CurveSet, delta: number): CurveSet {
    if (!Number.isFinite(delta)) throw new Error("geom.clip_delta");
    if (!delta) return this.run("union", set);
    const source = this.run("union", set);
    if (delta < 0) return this.grow(this.rings(source), delta, true);
    // 对齐 EngClip::splitGrow：外岛外扩、各自孔内缩，再局部扣孔，最后全局并集。
    const grown = source.flatMap(region => {
      const outer = this.grow([this.ring(region.outer, true)], delta, true);
      const holes = region.holes.flatMap(hole => this.grow([this.ring(hole, true)], -delta, true));
      return holes.length ? this.run("difference", outer, holes) : outer;
    });
    return this.run("union", grown);
  }

  private grow(rings: number[][], delta: number, closed: boolean): CurveSet {
    if (!rings.length) return [];
    const m = ClipperRuntime.get(), input = this.paths(rings);
    let output: Paths64 | undefined;
    try {
      output = m.InflatePaths64(input, delta * this.scale, m.JoinType.Round,
        closed ? m.EndType.Polygon : m.EndType.Round, 2, this.curveError * this.scale / 2);
      return this.boolean("union", output);
    } finally { output?.delete(); input.delete(); }
  }

  run(op: Exclude<CurveOp, "positive">, left: CurveSet, right: CurveSet = []): CurveSet {
    const subject = this.paths(this.prepared.get(left) ?? this.rings(left));
    let clip: Paths64 | undefined;
    try {
      clip = this.paths(this.prepared.get(right) ?? this.rings(right));
      return this.boolean(op, subject, clip);
    } finally { clip?.delete(); subject.delete(); }
  }

  private boolean(op: Exclude<CurveOp, "positive">, subject: Paths64, clip?: Paths64): CurveSet {
    const m = ClipperRuntime.get(), engine = new m.Clipper64(), tree = new m.PolyPath64();
    try {
      engine.AddSubject(subject);
      if (clip) { if (op === "union") engine.AddSubject(clip); else engine.AddClip(clip); }
      const kind = op === "union" ? m.ClipType.Union : op === "difference" ? m.ClipType.Difference : m.ClipType.Intersection;
      if (!engine.ExecutePoly(kind, m.FillRule.NonZero, tree)) throw new Error("geom.clip_failed");
      return this.regions(tree);
    } finally { tree.delete(); engine.delete(); }
  }

  private paths(rings: number[][]): Paths64 {
    const m = ClipperRuntime.get(), paths = new m.Paths64();
    try {
      for (const ring of rings) {
        const path = m.MakePath64(ring);
        try { paths.push_back(path); } finally { path.delete(); }
      }
      return paths;
    } catch (error) { paths.delete(); throw error; }
  }

  private rings(set: CurveSet): number[][] {
    return set.flatMap(({ outer, holes }) => [this.ring(outer, true), ...holes.map(hole => this.ring(hole, false))]);
  }

  private sample(edge: CurveEdge) {
    if (!edge.center) return [edge.a];
    const sweep = this.math.sweep(edge), count = engineeringArcCount(edge.radius, sweep, this.curveError);
    const start = Math.atan2(edge.a.y - edge.center.y, edge.a.x - edge.center.x);
    // EngSample 保留原起点及终点，圆上采样点按中心相对分量取整。
    return [edge.a, ...Array.from({ length: count + 1 }, (_, i) => {
      const angle = start + sweep * i / count;
      return { x: edge.center.x + engineeringRound(edge.radius * Math.cos(angle)),
        y: edge.center.y + engineeringRound(edge.radius * Math.sin(angle)) };
    }), edge.b];
  }

  /** 量化后移除重复点，避免生成零长度边；坐标沿用 Lite 的 32 位 DBU 合同。 */
  private clean(points: { x: number; y: number }[], closed: boolean): number[] {
    const result: number[] = [];
    for (const p of points) {
      const x = engineeringRound(p.x), y = engineeringRound(p.y);
      if (![x, y].every(n => Number.isSafeInteger(n) && Math.abs(n) <= 0x7fffffff * this.scale)) throw new Error("geom.clip_coordinate");
      if (result.length && result[result.length - 2] === x && result[result.length - 1] === y) continue;
      result.push(x, y);
    }
    if (closed && result.length > 2 && result[0] === result[result.length - 2] && result[1] === result[result.length - 1]) result.splice(-2);
    if (result.length < (closed ? 6 : 4)) throw new Error("geom.clip_too_small");
    return result;
  }

  private ring(ring: CurveRing, outer: boolean): number[] {
    const points = this.clean(ring.flatMap(edge => this.sample(edge)), true);
    // 整数面积符号不经浮点乘积，保留极小环的方向。
    const area = points.reduce((sum, _, i) => i % 2 ? sum : sum +
      BigInt(points[i]) * BigInt(points[(i + 3) % points.length]) -
      BigInt(points[(i + 2) % points.length]) * BigInt(points[i + 1]), 0n);
    if ((area > 0n) === outer) return points;
    const reverse: number[] = [];
    for (let i = points.length - 2; i >= 0; i -= 2) reverse.push(points[i], points[i + 1]);
    return reverse;
  }

  /** 树节点和 polygon 都借用父树内存，不调用 delete；父树统一释放原生对象。 */
  private regions(tree: PolyPath64): CurveSet {
    const result: CurveSet = [];
    for (let i = 0; i < tree.count(); i++) {
      const node = tree.child(i);
      if (!node.isHole()) {
        const outer = this.lines(node), holes: CurveRing[] = [];
        for (let j = 0; j < node.count(); j++) holes.push(this.lines(node.child(j)));
        result.push({ outer, holes });
      }
      result.push(...this.regions(node));
    }
    return result;
  }

  private lines(node: PolyPath64): CurveRing {
    const path: Path64 = node.polygon(), points = [], view = path.view();
    for (let i = 0; i < view.length; i += 3) points.push({ x: Number(view[i]) / this.scale, y: Number(view[i + 1]) / this.scale });
    // 保留库输出的全部顶点、起点与次序；发布器不另行选起点或清理路径。
    return this.math.lines(points);
  }
}
