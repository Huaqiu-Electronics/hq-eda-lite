import type { Path64, Paths64, PolyPath64 } from "clipper2-wasm/dist/clipper2z";
import { ClipperRuntime } from "./clipperRuntime";
import { CurveMath } from "./curveMath";
import type { CurveEdge, CurveOp, CurveRing, CurveSet } from "./curveTypes";

export const CLIP_SCALE = 1024;
export const CLIP_CHORD_DBU = 250;
// 弦高之外保留端点与整数舍入预算，由调用方补偿障碍外侧。
export const CLIP_CLEAR_DBU = CLIP_CHORD_DBU + 3;

/** 原版 Clipper2 WASM 的 PCB 平面适配器；内存仅限一次同步调用。 */
export class ClipRegionBool {
  // 1 DBU 内细分 1024 格；最大输入缩放后低于 2^41，转 BigInt 前仍精确。
  private readonly scale = CLIP_SCALE;
  private readonly math = new CurveMath();
  private readonly prepared = new WeakMap<CurveSet, number[][]>();

  /** 缓存不可变输入的 JS 点列，避免长期持有 WASM 堆对象。 */
  prepare(set: CurveSet) { this.prepared.set(set, this.rings(set)); }

  /** 中心线圆头描边；输入和半径均使用 DBU。 */
  stroke(edge: CurveEdge, radius: number): CurveSet {
    if (!Number.isFinite(radius) || radius <= 0) throw new Error("geom.clip_radius");
    return this.grow([this.clean([...this.sample(edge), edge.b], false)], radius, false);
  }

  /** 合并材料后偏移，正值外扩、负值内缩。 */
  offset(set: CurveSet, delta: number): CurveSet {
    if (!Number.isFinite(delta)) throw new Error("geom.clip_delta");
    if (!delta) return this.run("union", set);
    return this.grow(this.rings(this.run("union", set)), delta, true);
  }

  private grow(rings: number[][], delta: number, closed: boolean): CurveSet {
    if (!rings.length) return [];
    const m = ClipperRuntime.get(), input = this.paths(rings);
    let output: Paths64 | undefined;
    try {
      output = m.InflatePaths64(input, delta * this.scale, m.JoinType.Round,
        closed ? m.EndType.Polygon : m.EndType.Round, 2, CLIP_CHORD_DBU * this.scale / 2);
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
    return this.math.sample([edge], edge.center ? Math.min(CLIP_CHORD_DBU / 2, edge.radius / 4) : CLIP_CHORD_DBU / 2);
  }

  /** 量化后移除重复点，避免生成零长度边；坐标沿用 Lite 的 32 位 DBU 合同。 */
  private clean(points: { x: number; y: number }[], closed: boolean): number[] {
    const result: number[] = [];
    for (const p of points) {
      const x = Math.round(p.x * this.scale), y = Math.round(p.y * this.scale);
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
    // 平移到局部原点再求面积，避免大坐标下小环的乘积抵消。
    const [x, y] = points;
    const area = points.reduce((sum, _, i) => i % 2 ? sum : sum +
      (points[i] - x) * (points[(i + 3) % points.length] - y) -
      (points[(i + 2) % points.length] - x) * (points[i + 1] - y), 0);
    if ((area > 0) === outer) return points;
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
    // 固定起点使保存与串并行结果稳定，不改变方向和孔洞语义。
    let first = 0;
    for (let i = 1; i < points.length; i++) if (points[i].x < points[first].x ||
      (points[i].x === points[first].x && points[i].y < points[first].y)) first = i;
    return this.math.lines([...points.slice(first), ...points.slice(0, first)]);
  }
}
