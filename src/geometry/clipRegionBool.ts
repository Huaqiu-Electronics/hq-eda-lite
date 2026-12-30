import type { Path64, Paths64, PolyPath64 } from "clipper2-wasm/dist/clipper2z";
import { ClipperRuntime } from "./clipperRuntime";
import { CurveMath } from "./curveMath";
import type { CurveEdge, CurveOp, CurveRing, CurveSet } from "./curveTypes";
import { ENGINEERING_ERROR_DBU, ENGINEERING_GUARD_DBU, engineeringRound, engineeringArcCount } from "./engineeringPrecision";
import { engineeringPathStroke, engineeringStroke, StraightStroke, type StrokePath } from "./engineeringStroke";
import { nestClipperPaths } from "./engineeringOutput";

export const CLIP_SCALE = 1;
export const CLIP_CHORD_DBU = ENGINEERING_ERROR_DBU;
// 弦高之外保留端点与整数舍入预算，由调用方补偿障碍外侧。
export const CLIP_CLEAR_DBU = ENGINEERING_GUARD_DBU;
const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
type IntegerPath = number[] | Float64Array;

/** 单个铜区的适配器计时与工作量。输入含临时单路径释放，release 只计批容器和结果树。 */
export function newClipProfile() {
  return { ring_convert_ms: 0, wasm_input_ms: 0, wasm_execute_ms: 0, wasm_output_ms: 0,
    wasm_release_ms: 0, boolean_calls: 0, offset_calls: 0, input_vertices: 0, output_vertices: 0,
    offset_source_hits: 0, offset_input_hits: 0, input_set_hits: 0, input_ring_hits: 0,
    wasm_ring_hits: 0, input_cache_skips: 0, indexed_path_calls: 0, polytree_fallbacks: 0 };
}

/** 原版 Clipper2 WASM 的 PCB 平面适配器；内存仅限一次同步调用。 */
export class ClipRegionBool {
  // 实例可能在同一层连续计算多个铜区，每次运行替换统计对象，已返回的报告不再变化。
  profile = newClipProfile();
  constructor(readonly curveError = ENGINEERING_ERROR_DBU) {
    if (!Number.isSafeInteger(curveError) || curveError < 1) throw new Error("geom.clip_error_budget");
  }
  get constructionGuard() { return 6 * this.curveError + 32; }
  // 所有 Clipper 输入输出均为原整数 DBU，发布时不再缩放或二次量化。
  private readonly scale = CLIP_SCALE;
  private readonly math = new CurveMath();
  private readonly prepared = new WeakMap<CurveSet, number[][]>();
  private inputCache?: {
    sets: WeakMap<CurveSet, number[][]>;
    outers: WeakMap<CurveRing, number[]>;
    holes: WeakMap<CurveRing, number[]>;
    wasm: WeakMap<IntegerPath, Path64>;
    seenWasm: WeakSet<IntegerPath>;
    owned: Path64[];
    bytes: number;
  };

  /** 一次上层计算内的输入均为只读。复用整数点列和单环 WASM 输入，
   * 退出（包括异常）即释放，不让原地修改的独立调用命中旧几何。 */
  withInputCache<T>(run: () => T): T {
    const previous = this.inputCache;
    const scope: NonNullable<typeof this.inputCache> = {
      sets: new WeakMap(), outers: new WeakMap(), holes: new WeakMap(), wasm: new WeakMap(), seenWasm: new WeakSet(),
      owned: [], bytes: 0,
    };
    this.inputCache = scope;
    try { return run(); } finally {
      this.inputCache = previous;
      const start = performance.now();
      for (const path of scope.owned) path.delete();
      this.profile.wasm_release_ms += performance.now() - start;
    }
  }

  /** 缓存不可变输入的 JS 点列，避免长期持有 WASM 堆对象。 */
  prepare(set: CurveSet) { this.prepared.set(set, this.rings(set)); }

  /** 固定差集的整数输入仅由当前铜区持有。新增障碍按原序追加，所有交点只取整一次。 */
  prepareDifference(base: CurveSet, fixed: CurveSet): (extra: CurveSet) => CurveSet {
    const subject = this.rings(base), clips = this.rings(fixed);
    return extra => this.execute("difference", subject, extra.length ? clips.concat(this.rings(extra)) : clips);
  }

  /** 只传递与串行差集完全相同的整数点列，孔方向和来源顺序均在本线程确定。 */
  packDifference(base: CurveSet, fixed: CurveSet) {
    const left = this.rings(base), right = this.rings(fixed);
    const length = (n: number, path: number[]) => n + path.length + 1;
    const data = new Float64Array(1 + left.reduce(length, 0) + right.reduce(length, 0));
    let cursor = 0;
    data[cursor++] = left.length;
    for (const paths of [left, right]) for (const path of paths) {
      data[cursor++] = path.length;
      data.set(path, cursor);
      cursor += path.length;
    }
    return data;
  }

  packedDifference(data: Float64Array) {
    const left: Float64Array[] = [], right: Float64Array[] = [];
    for (let i = 1; i < data.length;) {
      const count = data[i++];
      (left.length < data[0] ? left : right).push(data.subarray(i, i + count));
      i += count;
    }
    return this.execute("difference", left, right);
  }

  /** 辅助线程的完整直线差集仅用于求交。按原始环序读取，不展开成逐边对象。 */
  intersectionTarget(data: Float64Array) {
    const right: IntegerPath[] = [];
    let count = 0;
    for (let i = 0; i < data.length;) {
      count++;
      const holes = data[i++];
      for (let h = 0; h <= holes; h++) {
        const end = i + 1 + 2 * data[i];
        const ring = data.subarray(i + 1, end);
        i = end;
        if (ring.length < 6) throw new Error("geom.clip_too_small");
        // 与 clean 一样检查坐标和重复点。只对干净环直接复用缓冲区。
        let clean = true;
        for (let j = 0, k = ring.length - 2; j < ring.length; k = j, j += 2) {
          const x = ring[j], y = ring[j + 1];
          if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) clean = false;
          if (Math.abs(x) > 0x7fffffff || Math.abs(y) > 0x7fffffff) throw new Error("geom.clip_coordinate");
          if (x === ring[k] && y === ring[k + 1]) clean = false;
        }
        if (!clean) {
          const points = [];
          for (let j = 0; j < ring.length; j += 2) points.push({ x: ring[j], y: ring[j + 1] });
          right.push(this.ring(this.math.lines(points), h === 0));
        } else if (this.positive(ring) === (h === 0)) right.push(ring);
        else {
          const reverse: number[] = [];
          for (let j = ring.length - 2; j >= 0; j -= 2) reverse.push(ring[j], ring[j + 1]);
          right.push(reverse);
        }
      }
    }
    return { count, intersect: (left: CurveSet) => this.execute("intersection", this.rings(left), right) };
  }

  private straight?: StraightStroke;
  /** 中心线圆头描边；输入和半径均使用 DBU。 */
  stroke(edge: CurveEdge, radius: number): CurveSet {
    if (!Number.isFinite(radius) || radius <= 0) throw new Error("geom.clip_radius");
    const paths = (this.straight ??= new StraightStroke(this.curveError)).paths(edge, radius);
    if (paths) return this.execute("union", paths, []);
    return this.run("union", engineeringStroke(edge, radius, this.curveError));
  }

  strokePath(path: StrokePath, radius: number): CurveSet {
    if (!Number.isFinite(radius) || !(path.halfWidth > 0) || radius < path.halfWidth || !path.edges.length)
      throw new Error("geom.clip_radius");
    if (path.edges.length === 1 && !path.closed && path.startCap === "round" && path.endCap === "round")
      return this.stroke(path.edges[0], radius);
    const paths: number[][] = [];
    engineeringPathStroke(path, radius, this.curveError, {
      caps: this.straight ??= new StraightStroke(this.curveError), paths,
    });
    return this.execute("union", paths, []);
  }

  private offsetSource?: { input: CurveSet; normalized?: CurveSet; path?: Paths64 };

  /** 同步只读借用同一障碍物。多种间距共用首次并集，退出或异常时释放引用，不跨对象缓存。 */
  withOffsetSource<T>(input: CurveSet, run: () => T): T {
    const previous = this.offsetSource;
    const scope: NonNullable<typeof this.offsetSource> = { input };
    this.offsetSource = scope;
    try { return run(); } finally {
      this.offsetSource = previous;
      if (scope.path) {
        const start = performance.now();
        scope.path.delete();
        this.profile.wasm_release_ms += performance.now() - start;
      }
    }
  }

  // 同层常见圆盘和矩形的采样点列仅相差整数平移。键保留全部相对坐标、
  // 顺序和偏移量；只复用单个无孔凸轮廓，不对任意复杂多边形作平移假设。
  private readonly templates = new Map<string, number[]>();
  primitiveOffset(set: CurveSet, delta: number): CurveSet {
    if (set.length !== 1 || set[0].holes.length || delta <= 0) return this.offset(set, delta);
    const ring = set[0].outer;
    const disk = ring.length === 2 && ring[0].center && ring[1].center &&
      ring[0].center.x === ring[1].center.x && ring[0].center.y === ring[1].center.y &&
      ring[0].radius === ring[1].radius && ring[0].clockwise === ring[1].clockwise;
    const rect = ring.length === 4 && ring.every(e => !e.center && (e.a.x === e.b.x || e.a.y === e.b.y));
    if (!disk && !rect) return this.offset(set, delta);
    const xy = this.ring(ring, true);
    if (xy.length > 256) return this.offset(set, delta);
    const x = xy[0], y = xy[1];
    const key = delta + ":" + xy.map((v,i) => v - (i % 2 ? y : x)).join(",");
    const cached = this.templates.get(key);
    if (cached) {
      const points = [];
      for (let i = 0; i < cached.length; i += 2) {
        points.push({ x: engineeringRound(x + cached[i]), y: engineeringRound(y + cached[i+1]) });
      }
      return [{ outer: this.math.lines(points), holes: [] }];
    }
    const result = this.offset(set, delta);
    if (result.length === 1 && !result[0].holes.length && result[0].outer.length <= 256) {
      if (this.templates.size >= 512) this.templates.delete(this.templates.keys().next().value!);
      this.templates.set(key, result[0].outer.flatMap(({a}) => [a.x - x, a.y - y]));
    }
    return result;
  }

  /** 合并材料后偏移，正值外扩、负值内缩。各半径始终从同一原始并集独立展开。 */
  offset(set: CurveSet, delta: number): CurveSet {
    if (!Number.isFinite(delta)) throw new Error("geom.clip_delta");
    const shared = this.offsetSource?.input === set ? this.offsetSource : undefined;
    if (shared?.normalized) this.profile.offset_source_hits++;
    const source = shared?.normalized ?? this.run("union", set);
    if (shared) shared.normalized = source;
    if (!delta) return source;
    if (delta < 0) return this.grow(this.rings(source), delta, true);
    return this.growRegions(source, delta, shared);
  }

  // 差集输出已经是 Clipper PolyTree 的非重叠外岛和孔。
  growRegions(source: CurveSet, delta: number, shared?: typeof this.offsetSource,
    prepared?: { outer: CurveRing; inset: CurveSet }): CurveSet {
    // 单个无孔外环的每次正偏移读取相同路径。保留原先两次并集，不改变整数圆整或输出顺序。
    if (shared && source.length === 1 && !source[0].holes.length) {
      if (shared.path) this.profile.offset_input_hits++;
      shared.path ??= this.paths([this.ring(source[0].outer, true)]);
      return this.run("union", this.inflate(shared.path, delta, true));
    }
    // 对齐 EngClip::splitGrow：外岛外扩、各自孔内缩，再局部扣孔，最后全局并集。
    const grown = source.flatMap(region => {
      const outer = this.grow([this.ring(region.outer, true)], delta, true);
      const holes = prepared?.outer === region.outer ? prepared.inset : this.insetHoles(region.holes, delta);
      return holes.length ? this.run("difference", outer, holes) : outer;
    });
    return this.run("union", grown);
  }

  // 已经是 PolyTree 的单个输出环，按独立正环输入，孔使用负半径。
  insetHoles(holes: CurveRing[], delta: number) {
    return holes.flatMap(hole => this.grow([this.ring(hole, true)], -delta, true));
  }

  prepareRingOffset(ring: CurveRing, delta: number) {
    const path = this.ring(ring, true);
    return { key: delta + ":" + JSON.stringify(path), run: () => this.grow([path], delta, true) };
  }

  private grow(rings: number[][], delta: number, closed: boolean): CurveSet {
    if (!rings.length) return [];
    const input = this.paths(rings);
    try { return this.inflate(input, delta, closed); } finally {
      const start = performance.now();
      input.delete();
      this.profile.wasm_release_ms += performance.now() - start;
    }
  }

  /** 输入只读借用；原生偏移结果直接传给布尔引擎，释放前只导出最终树。 */
  private inflate(input: Paths64, delta: number, closed: boolean): CurveSet {
    const m = ClipperRuntime.get();
    let output: Paths64 | undefined;
    try {
      const start = performance.now();
      output = m.InflatePaths64(input, delta * this.scale, m.JoinType.Round,
        closed ? m.EndType.Polygon : m.EndType.Round, 2, this.curveError * this.scale / 2);
      this.profile.wasm_execute_ms += performance.now() - start;
      this.profile.offset_calls++;
      return this.boolean("union", output);
    } finally {
      const start = performance.now();
      output?.delete();
      this.profile.wasm_release_ms += performance.now() - start;
    }
  }

  run(op: Exclude<CurveOp, "positive">, left: CurveSet, right: CurveSet = []): CurveSet {
    return this.execute(op, this.prepared.get(left) ?? this.rings(left), this.prepared.get(right) ?? this.rings(right));
  }

  /** 同一轮局部求交只读借用材料。不同窗口可共享大环的整数点列，
   * 外环与孔独立缓存，窗口和 WASM 容器仍逐次创建。 */
  localIntersection() {
    const outer = new WeakMap<CurveRing, number[]>(), holes = new WeakMap<CurveRing, number[]>();
    const points = (ring: CurveRing, positive: boolean) => {
      if (ring.length < 64) return this.ring(ring, positive);
      const cache = positive ? outer : holes;
      const hit = cache.get(ring);
      if (hit) return hit;
      const value = this.ring(ring, positive);
      cache.set(ring, value);
      return value;
    };
    return (body: CurveSet, local: CurveSet) => {
      const right = local.flatMap(r => [points(r.outer, true), ...r.holes.map(h => points(h, false))]);
      return this.execute("intersection", this.rings(body), right);
    };
  }

  /** 仅跨调用复用 JS 点列；WASM 容器在本次同步布尔操作结束时全部释放。 */
  private execute(op: Exclude<CurveOp, "positive">, left: IntegerPath[], right: IntegerPath[]): CurveSet {
    if (op === "intersection" && (!left.length || !right.length)) return [];
    const coordinates = (sum: number, ring: IntegerPath) => sum + ring.length;
    // 单岛与中等数量障碍求差通常只剩少量环。直接建原生树，避免先求路径后整次重算。
    const threshold = op === "difference" && left.length === 1 && right.length >= 512 ? 220000 : 50000;
    const indexed = left.length + right.length >= 128 &&
      left.reduce(coordinates, 0) + right.reduce(coordinates, 0) >= 2 * threshold;
    const subject = this.paths(left);
    let clip: Paths64 | undefined;
    try {
      if (right.length) clip = this.paths(right);
      return this.boolean(op, subject, clip, indexed);
    } finally {
      const start = performance.now();
      clip?.delete(); subject.delete();
      this.profile.wasm_release_ms += performance.now() - start;
    }
  }

  // 仅用于来源环自交时提取与主轮廓同向的材料，忽略反向回折产生的负绕数。
  positiveOutline(ring: CurveRing): CurveSet {
    const subject = this.paths([this.ring(ring, true)]);
    try { return this.boolean("positive", subject); } finally { subject.delete(); }
  }

  private boolean(op: CurveOp, subject: Paths64, clip?: Paths64, indexed = false): CurveSet {
    const start = performance.now();
    const m = ClipperRuntime.get(), engine = new m.Clipper64();
    const output = indexed ? new m.Paths64() : new m.PolyPath64();
    try {
      engine.AddSubject(subject);
      if (clip) { if (op === "union") engine.AddSubject(clip); else engine.AddClip(clip); }
      const kind = op === "union" || op === "positive" ? m.ClipType.Union : op === "difference" ? m.ClipType.Difference : m.ClipType.Intersection;
      const ready = performance.now();
      this.profile.wasm_input_ms += ready - start;
      const fill = op === "positive" ? m.FillRule.Positive : m.FillRule.NonZero;
      const ok = "size" in output ? engine.ExecutePath(kind, fill, output) : engine.ExecutePoly(kind, fill, output);
      if (!ok) throw new Error("geom.clip_failed");
      const done = performance.now();
      this.profile.boolean_calls++;
      this.profile.wasm_execute_ms += done - ready;
      const result = "size" in output ? this.indexedRegions(output) : this.regions(output);
      this.profile.wasm_output_ms += performance.now() - done;
      if (result) return result;
    } finally {
      const start = performance.now();
      output.delete(); engine.delete();
      this.profile.wasm_release_ms += performance.now() - start;
    }
    // 歧义环不猜测孔归属。使用同一批原始整数输入重新构建原生树。
    this.profile.polytree_fallbacks++;
    return this.boolean(op, subject, clip);
  }

  private indexedRegions(paths: Paths64) {
    this.profile.indexed_path_calls++;
    const rings: CurveRing[] = [];
    const count = paths.size();
    // 分裂合并后仅余少量独立环时，原生树可能按内部来源登记顺序返回。
    if (count > 1 && count < 128) return;
    for (let i = 0; i < count; i++) {
      // Paths64.get 和 PolyPath64.polygon 都返回需要释放的 Path64 副本。
      const path = paths.get(i);
      try { rings.push(this.lines(path)); } finally { path.delete(); }
    }
    return nestClipperPaths(rings);
  }

  // 与 MakePath64 的 (x,y,0) Int64 布局一致。DBU 在有符号 32 位内时直接写
  // 低字和符号扩展，避免开运算的百万级逐点 BigInt 分配。assign 同步复制。
  private words = new Int32Array(0);
  private makePath(ring: IntegerPath): Path64 {
    const m = ClipperRuntime.get();
    if (!littleEndian || ring.length > 2097152 || ring.length % 2) return m.MakePath64(Array.from(ring));
    const length = ring.length * 3;
    if (this.words.length < length) this.words = new Int32Array(Math.max(1024, 2 ** Math.ceil(Math.log2(length))));
    const words = this.words;
    for (let i = 0, j = 0; i < ring.length; i += 2, j += 6) {
      const x = ring[i], y = ring[i + 1];
      if (x !== (x | 0) || y !== (y | 0)) return m.MakePath64(Array.from(ring));
      words[j] = x; words[j + 1] = x >> 31;
      words[j + 2] = y; words[j + 3] = y >> 31;
      // z 的两个字始终为零。
    }
    const path = new m.Path64();
    try { path.assign(new BigInt64Array(words.buffer, 0, length / 2)); return path; }
    catch (error) { path.delete(); throw error; }
  }

  private paths(rings: IntegerPath[]): Paths64 {
    const start = performance.now();
    const m = ClipperRuntime.get(), paths = new m.Paths64();
    try {
      for (const ring of rings) {
        this.profile.input_vertices += ring.length / 2;
        let path = this.inputCache?.wasm.get(ring), temporary = false;
        if (path) this.profile.wasm_ring_hits++;
        else {
          path = this.makePath(ring);
          const bytes = ring.length * 8 + 64;
          if (this.inputCache?.seenWasm.has(ring) && this.inputCache.bytes + bytes <= 16 * 1024 * 1024) {
            this.inputCache.wasm.set(ring, path);
            this.inputCache.owned.push(path);
            this.inputCache.bytes += bytes;
          } else {
            temporary = true;
            if (this.inputCache) {
              if (this.inputCache.seenWasm.has(ring)) this.profile.input_cache_skips++;
              else this.inputCache.seenWasm.add(ring);
            }
          }
        }
        try { paths.push_back(path); } finally { if (temporary) path.delete(); }
      }
      this.profile.wasm_input_ms += performance.now() - start;
      return paths;
    } catch (error) { paths.delete(); throw error; }
  }

  private rings(set: CurveSet): number[][] {
    const hit = this.inputCache?.sets.get(set);
    if (hit) { this.profile.input_set_hits++; return hit; }
    const result: number[][] = [];
    for (const { outer, holes } of set) {
      result.push(this.ring(outer, true));
      for (const hole of holes) result.push(this.ring(hole, false));
    }
    this.inputCache?.sets.set(set, result);
    return result;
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

  /** 直线直接写入点列，圆弧仍按原误差预算采样；engineeringRound 同时检查 32 位 DBU 范围。 */
  private clean(ring: CurveRing): number[] {
    const result: number[] = [];
    const append = (p: CurveEdge["a"]) => {
      const x = engineeringRound(p.x), y = engineeringRound(p.y);
      if (result.length && result[result.length - 2] === x && result[result.length - 1] === y) return;
      result.push(x, y);
    };
    for (const edge of ring) {
      if (!edge.center) append(edge.a);
      else for (const p of this.sample(edge)) append(p);
    }
    if (result.length > 2 && result[0] === result[result.length - 2] && result[1] === result[result.length - 1]) result.length -= 2;
    if (result.length < 6) throw new Error("geom.clip_too_small");
    return result;
  }

  /** 用与布尔求交完全相同的采样、整数舍入和环方向生成局部接触判定的边。 */
  contactPolygon(body: CurveSet): CurveSet {
    const lines = (ring: CurveRing, positive: boolean) => {
      const xy = this.ring(ring, positive);
      const points = [];
      for (let i = 0; i < xy.length; i += 2) points.push({ x: xy[i], y: xy[i + 1] });
      return this.math.lines(points);
    };
    return body.map(r => ({ outer: lines(r.outer, true), holes: r.holes.map(h => lines(h, false)) }));
  }

  private ring(ring: CurveRing, outer: boolean): number[] {
    const cache = outer ? this.inputCache?.outers : this.inputCache?.holes;
    const hit = cache?.get(ring);
    if (hit) { this.profile.input_ring_hits++; return hit; }
    const start = performance.now();
    const result = this.convertRing(ring, outer);
    this.profile.ring_convert_ms += performance.now() - start;
    cache?.set(ring, result);
    return result;
  }

  // 以首点为原点作三角剖分，按短边向量计算，溢出前分段精确累加。
  private positive(points: IntegerPath): boolean {
    let sum = 0, high = 0n;
    for (let i = 4; i < points.length; i += 2) {
      const x = points[i - 2], y = points[i - 1];
      const p = (x - points[0]) * (points[i + 1] - y);
      const q = (y - points[1]) * (points[i] - x);
      const term = p - q;
      if (!Number.isSafeInteger(p) || !Number.isSafeInteger(q) || !Number.isSafeInteger(term)) {
        high += BigInt(x - points[0]) * BigInt(points[i + 1] - y)
          - BigInt(y - points[1]) * BigInt(points[i] - x);
        continue;
      }
      if (!Number.isSafeInteger(sum + term)) { high += BigInt(sum); sum = 0; }
      sum += term;
    }
    return high === 0n ? sum > 0 : high + BigInt(sum) > 0n;
  }

  private convertRing(ring: CurveRing, outer: boolean): number[] {
    const points = this.clean(ring);
    if (this.positive(points) === outer) return points;
    const reverse: number[] = [];
    for (let i = points.length - 2; i >= 0; i -= 2) reverse.push(points[i], points[i + 1]);
    return reverse;
  }

  /** 树节点由父树持有，polygon() 返回的副本在复制坐标后释放。 */
  private readPolygon(node: PolyPath64): CurveRing {
    const path = node.polygon();
    try { return this.lines(path); } finally { path.delete(); }
  }

  private regions(tree: PolyPath64, result: CurveSet = []): CurveSet {
    const count = tree.count();
    for (let i = 0; i < count; i++) {
      const node = tree.child(i);
      if (!node.isHole()) {
        const outer = this.readPolygon(node), holes: CurveRing[] = [];
        const children = node.count();
        for (let j = 0; j < children; j++) holes.push(this.readPolygon(node.child(j)));
        result.push({ outer, holes });
      }
      // 深度优先追加，孔内岛仍排在父岛之后，避免每个子树分配中间数组。
      this.regions(node, result);
    }
    return result;
  }

  private lines(path: Path64): CurveRing {
    const view = path.view();
    this.profile.output_vertices += view.length / 3;
    // 直接连接相邻点；保留库的起点、方向、闭环共享点和全部顶点，不持有 WASM 视图。
    const edges: CurveRing = [];
    if (!view.length) return edges;
    const words = new Int32Array(view.buffer, view.byteOffset, view.length * 2);
    const coord = (i: number) => littleEndian && words[2 * i + 1] === (words[2 * i] >> 31)
      ? words[2 * i] : Number(view[i]);
    const first = { x: coord(0) / this.scale, y: coord(1) / this.scale };
    let a = first;
    for (let i = 3; i < view.length; i += 3) {
      const b = { x: coord(i) / this.scale, y: coord(i + 1) / this.scale };
      edges.push({ a, b });
      a = b;
    }
    edges.push({ a, b: first });
    return edges;
  }
}
