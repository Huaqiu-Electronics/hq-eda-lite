import { IsolationCheck } from "./isolationCheck";
import { cutBodyNecks } from "./bodyNecks";
import { packOffset, unpackOffset } from "./packedOffset";
import { deflateRawSync } from "node:zlib";
import { performance } from "node:perf_hooks";
import { CurveMath } from "../../geometry/curveMath";
import { BoxIndex } from "../../geometry/boxIndex";
import { RegionCheck } from "../../geometry/regionCheck";
import { CLIP_CHORD_DBU, ClipRegionBool, newClipProfile } from "../../geometry/clipRegionBool";
import type { CurveBox, CurveEdge, CurveSet } from "../../geometry/curveTypes";
import type { StrokePath } from "../../geometry/engineeringStroke";
import { checkEngineeringOutput } from "../../geometry/engineeringOutput";
import { ThermalGeometry, type CopperThermal } from "./thermalGeometry";
import { FullContact } from "./fullContact";
import { OrdinaryCopper } from "./ordinaryCopper";
import { smoothBase } from "./corners";
import type { CopperReport } from "./copperReport";
import type { CopperContact, CopperHigher } from "./planObjects";

export type CopperObstacle = { curves: CurveSet; clearance: number; baseClearance?: number; sampledPad?: boolean; priorityId?: string; mechanical?: boolean };
type Track = { edge: CurveEdge; path?: StrokePath; radius: number; electricalRadius?: number };
type Candidates<T> = (bounds: CurveBox, guard: number) => T[];

/** 已验证的直线材料按扫描高度筛选。X 方向分离仍会引入扫描线。
 * 独立正岛和入选孔都按原顺序保留整环，禁止修改共享的偏移缓存。
 */
export function higherScanBands(regions: CurveSet, range: BoxIndex | CurveBox, margin: number,
  boxes?: WeakMap<CurveEdge[], CurveBox>): CurveSet {
  const math = new CurveMath();
  const keep = (ring: CurveEdge[]) => {
    let box = boxes?.get(ring);
    if (!box) {
      box = math.ringBox(ring);
      boxes?.set(ring, box);
    }
    const minY = box.minY - margin, maxY = box.maxY + margin;
    return range instanceof BoxIndex
      ? range.query({ minX: -Infinity, maxX: Infinity, minY, maxY }).length > 0
      : minY <= range.maxY && maxY >= range.minY;
  };
  const selected: CurveSet = [];
  for (const region of regions) {
    if (!keep(region.outer)) continue;
    if (!region.holes.length) selected.push(region);
    else {
      const holes = region.holes.filter(keep);
      selected.push(holes.length === region.holes.length ? region : { outer: region.outer, holes });
    }
  }
  return selected;
}

// 同一 AD 岛可作为本区 BASE、板框或下游优先级障碍。跨线程后仍逐岛复核。
function normalizeInput(check: RegionCheck, curves: CurveSet): CurveSet {
  if (!curves.some(region => region.altiumClipped)) return check.normalize(curves);
  return curves.map(region => region.altiumClipped
    ? checkEngineeringOutput([region])[0] : check.normalize([region])[0]);
}

export type CopperPlan = {
  smoothMode?: "fillet" | "chamfer";
  smoothRadius?: number;
  sharpRadius?: number;
  /** 只在层工作线程内构造，动态优先级铜形始终另行检查。 */
  localObstacles?: Candidates<CopperObstacle>;
  localTracks?: Candidates<Track>;
  trackKeys?: WeakMap<StrokePath, string>;
  staticOffsets?: WeakMap<Track | CopperObstacle, Map<number, CurveSet>>;
  higherWindows?: ReadonlyMap<string, BoxIndex>;
  /** 同批次前序任务已通过工程校验的 ACTUAL 及其精确半径偏移。外部已有铜皮不参与交换。 */
  upstreamOffsets?: WeakMap<CurveSet, Map<number, Float64Array>>;
  exportOffsets?: { remaining: number; data: Map<string, Map<number, Float64Array>> };
  /** 层内并行预计算只匹配原始 ACTUAL 身份、离散精度和精确扩边半径。 */
  preparedHigher?: { offsets: Map<CurveSet, Map<number, Float64Array>>; elapsed: number };
  frozenLayer?: boolean;
  /** 只在层工作线程内借用本批次的空闲线程额度。 */
  helpers?: Int32Array;
  /** 已解析的铜区级规则快照；不含数据库句柄或延迟解析器。 */
  ruleSnapshot?: Record<string, unknown>;
  limits?: { copperOut: CurveSet; routeOut: CurveSet; routeIn?: CurveSet };
  contacts?: CopperContact[];
  higherCopper?: CopperHigher[];
  base: CurveSet;
  board: CurveSet;
  /** 铜到板边的最小距离，单位 DBU。外边界内缩，板内开槽向外扩。 */
  boardClearance?: number;
  obstacles: CopperObstacle[];
  tracks: Track[];
  minWidth: number;
  altiumRemoveNecks?: boolean;
  /** 来源 KiCad 当前层已有填充时，完整保留其本身就小于最小宽度的独立 BASE 分量。 */
  preserveNarrowSource?: boolean;
  /** KiCad 来源填充证明可占用的重叠优先级范围；只裁优先级 BASE，不直接发布。 */
  priorityPermit?: CurveSet;
  anchors?: CurveSet;
  altium?: boolean;
  /** 已按优先级完成、经过失连过滤的同网实际铜。不能作为细颈、热桥或 Full 的种子。 */
  connectedCopper?: CurveSet;
  /** 未设置时保留全部，零删除全部失连岛，正数为失连岛保留面积下限（DBU²）。 */
  islandMinArea?: number;
  /** AD 按独立外环过滤，与接网状态和失连岛净面积策略相互独立。 */
  minPolygonArea?: number;
  minCopperArea?: number;
  thermals?: CopperThermal[];
};

/** Lite 铺铜流程。正式重铺注入 Clipper2 WASM 执行区域布尔，轮廓偏移使用 PCB 平面坐标。 */
export class CopperNativeRun {
  private math = new CurveMath();
  private readonly expanded = new Map<string, { curves: CurveSet; bytes: number }>();
  private expandedBytes = 0;
  private readonly expandedLimit = 64 * 1024 * 1024;
  // 每层 worker 独立持有。单独限额，避免大铜皮与普通焊盘互相淘汰。
  private readonly higherOffsets = new Map<string, { data: Float64Array; bytes: number; curves?: CurveSet }>();
  private readonly bandBoxes = new WeakMap<CurveEdge[], CurveBox>();
  private higherBytes = 0;
  private readonly actualIds = new WeakMap<CurveSet, number>();
  private nextActualId = 0;
  // 只标记本层已通过输出校验的直线铜岛；外部 ACTUAL 仍走完整输入规范化。
  private readonly checkedOutputs = new WeakSet<CurveSet>();
  private readonly actualBounds = new WeakMap<CurveSet, CurveBox>();
  private readonly obstacleInputs = new WeakMap<CurveSet, { source: CurveSet; box: CurveBox; key: string }>();
  private readonly limitIds = new WeakMap<CurveSet, number>();
  private readonly anchorIndexes = new WeakMap<CurveSet[number], { anchors: CurveSet; index: BoxIndex }>();
  private nextLimitId = 0;

  private actualKey(actual: CurveSet, frozen: boolean) {
    // 工作线程内每个已完成 ACTUAL 只读，替换曲线集合时自然分配新身份。
    // 独立调用方可原地修改几何，仍按完整内容匹配。
    if (frozen) {
      let id = this.actualIds.get(actual);
      if (id === undefined) this.actualIds.set(actual, id = ++this.nextActualId);
      return "f" + id;
    }
    const json = JSON.stringify(actual);
    return json.length > 4096 ? "z" + deflateRawSync(json, { level: 1 }).toString("latin1") : json;
  }
  constructor(private readonly clipper = new ClipRegionBool(), private readonly higherLimit = 64 * 1024 * 1024) {}

  /** 仅在同一次批次内复用完整输入一致的展开材料；按估算字节限制保留量。 */
  private material(key: string, build: () => CurveSet): CurveSet {
    const hit = this.expanded.get(key);
    if (hit) { this.expanded.delete(key); this.expanded.set(key, hit); return hit.curves; }
    const curves = build();
    // 缓存预算按顶点和环估算，不为测量大小再序列化一次完整几何。
    let bytes = 2 * key.length + 128;
    for (const region of curves) {
      bytes += 128 + 192 * region.outer.length;
      for (const hole of region.holes) bytes += 64 + 192 * hole.length;
    }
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

  /** 同层冻结几何按引用共享。索引只做粗筛，逐区间距、顺序和精确相交判断保持不变。 */
  indexLayer(plans: CopperPlan[]) {
    if (plans.length < 2) return;
    const check = new RegionCheck();
    const build = <T>(items: (plan: CopperPlan) => T[], key: (item: T) => object | string,
      margin: (item: T) => number, bounds: (item: T) => CurveBox,
      assign: (plan: CopperPlan, query: Candidates<T>) => void) => {
      if (!plans.some(plan => items(plan).length >= 64)) return;
      const ids = new Map<object | string, number>(), boxes: CurveBox[] = [], margins: number[] = [];
      const groups = plans.map(plan => {
        const rows = items(plan), positions = new Map<number, number>();
        for (const [i, item] of rows.entries()) {
          const shape = key(item), gap = margin(item);
          let id = ids.get(shape);
          if (id === undefined) {
            id = boxes.length;
            ids.set(shape, id);
            boxes.push(bounds(item));
            margins.push(gap);
          }
          margins[id] = Math.max(margins[id], gap);
          // 同区重复实体不能按引用消重，退回完整扫描。
          if (positions.has(id)) return;
          positions.set(id, i);
        }
        return { plan, rows, positions };
      });
      const index = new BoxIndex(boxes.map((b, i) => ({
        minX: b.minX - margins[i], maxX: b.maxX + margins[i],
        minY: b.minY - margins[i], maxY: b.maxY + margins[i],
      })));
      for (const group of groups) {
        if (!group) continue;
        const { plan, rows, positions } = group;
        assign(plan, (b, guard) => {
          const hits = index.query({ minX: b.minX - guard, maxX: b.maxX + guard,
            minY: b.minY - guard, maxY: b.maxY + guard });
          if (hits.length >= rows.length / 2) return rows;
          const selected = hits.map(id => positions.get(id)).filter(i => i !== undefined);
          return selected.sort((a, b) => a - b).map(i => rows[i]);
        });
      }
    };
    build<CopperObstacle>(p => p.obstacles, item => item.curves, item => {
      this.validateGap(item);
      return item.clearance;
    }, item => this.bounds(normalizeInput(check, item.curves).flatMap(r => r.outer)),
    (plan, query) => { plan.localObstacles = query; });
    const paths = new WeakMap<StrokePath, string>();
    const validated = new WeakSet<Track>();
    build<Track>(p => p.tracks, t => {
      if (!t.path) return t.edge;
      let key = paths.get(t.path);
      if (!key) paths.set(t.path, key = JSON.stringify(t.path));
      return key;
    }, t => {
      if (!validated.has(t)) { this.validateRadius(t); validated.add(t); }
      return t.radius;
    }, t => this.bounds(t.path?.edges ?? [t.edge]), (plan, query) => { plan.localTracks = query; plan.trackKeys = paths; });
  }

  private validateGap(item: CopperObstacle) {
    if (!Number.isSafeInteger(item.clearance) || item.clearance < 0) throw new Error("copper.native_clearance");
    const gap = item.baseClearance ?? item.clearance;
    if (!Number.isSafeInteger(gap) || gap < 0 || gap > item.clearance) throw new Error("copper.electrical_gap_range");
    return gap;
  }

  /** 等待同层上游期间，只展开冻结的原始障碍。实际命中仍由正式板域、间距和原序决定。 */
  warmStatic(plan: CopperPlan) {
    const clip = this.clipper, check = new RegionCheck();
    const extra = plan.minWidth ? Math.max(1, Math.floor(plan.minWidth / 2)) : 0;
    const table: NonNullable<CopperPlan["staticOffsets"]> = new WeakMap();
    let remaining = 1800000;
    const add = (item: Track | CopperObstacle, radius: number, build: (d: number) => CurveSet) => {
      const values = new Map<number, CurveSet>();
      for (const delta of extra ? [radius, radius + extra] : [radius]) {
        const curves = build(delta);
        for (const r of curves) {
          remaining -= r.outer.length;
          for (const h of r.holes) remaining -= h.length;
        }
        if (remaining < 0) return;
        values.set(delta, curves);
      }
      table.set(item, values);
    };
    // 区外图元也可能在候选中。预热失败时交还请求路径，由它判断是否必须报错。
    try {
      for (const item of plan.tracks) {
        if (remaining <= 0) break;
        this.validateRadius(item);
        add(item, item.radius + clip.constructionGuard, d =>
          item.path ? clip.strokePath(item.path, d) : clip.stroke(item.edge, d));
      }
      for (const item of plan.obstacles) {
        if (remaining <= 0) break;
        if (item.priorityId) continue;
        this.validateGap(item);
        const source = normalizeInput(check, item.curves);
        clip.withOffsetSource(source, () => add(item, item.clearance + clip.constructionGuard,
          d => clip.primitiveOffset(source, d)));
      }
    } catch { return; }
    plan.staticOffsets = table;
  }

  private validateRadius(track: Track) {
    const edges = track.path?.edges ?? [track.edge];
    if (!edges.length) throw new Error("copper.native_track_empty");
    for (const edge of edges) this.validateTrack(edge, track.radius);
    if (track.path) {
      const { halfWidth, closed, startCap, endCap } = track.path;
      if (!Number.isSafeInteger(halfWidth) || halfWidth <= 0 ||
          [startCap, endCap].some(cap => cap !== "round" && cap !== "butt") ||
          edges.some((edge, i) => i > 0 && (edge.a.x !== edges[i - 1].b.x || edge.a.y !== edges[i - 1].b.y)) ||
          (closed && (edges[0].a.x !== edges.at(-1)!.b.x || edges[0].a.y !== edges.at(-1)!.b.y)))
        throw new Error("copper.native_track_path");
    }
    const electrical = track.electricalRadius ?? track.radius;
    if (!Number.isFinite(electrical) || electrical <= 0 || electrical > track.radius ||
        (track.path && electrical < track.path.halfWidth)) throw new Error("copper.electrical_radius_range");
    return electrical;
  }

  run(plan: CopperPlan): { curves: CurveSet; report: CopperReport } {
    return this.clipper.withInputCache(() => this.runCached(plan));
  }

  private runCached(plan: CopperPlan): { curves: CurveSet; report: CopperReport } {
    const prepared = this.clipper.curveError === CLIP_CHORD_DBU ? plan.preparedHigher : undefined;
    const precomputed = prepared?.elapsed ?? 0;
    const start = performance.now() - precomputed, stages: Record<string, number> = {};
    let phase = start + precomputed;
    const stamp = (name: string) => { const now = performance.now(); stages[name] = now - phase; phase = now; };
    const check = new RegionCheck();
    const boolean = this.clipper, guard = boolean.constructionGuard;
    boolean.profile = newClipProfile();
    const normalized = normalizeInput(check, plan.base);
    const sourceBase = plan.smoothMode
      ? smoothBase(boolean, normalized, plan.smoothMode, plan.smoothRadius)
      : boolean.run("union", normalized);
    const contactBase = plan.smoothMode ? sourceBase : plan.base;
    let current = sourceBase;
    if (!current.length) throw new Error("copper.native_base");
    const physicalBoard = plan.board.length ? boolean.run("union", normalizeInput(check, plan.board)) : [];
    if (plan.board.length) current = boolean.run("intersection", current, physicalBoard);
    if (!current.length) throw new Error("geom.board_clip_empty");
    // 先区分板外非法 BASE 和规则导致的合法空铜。每次细化均从原板框计算，避免重复内缩。
    const edgeGap = plan.boardClearance ?? 0;
    if (!Number.isSafeInteger(edgeGap) || edgeGap < 0) throw new Error("copper.board_clearance");
    const board = edgeGap && physicalBoard.length ? boolean.offset(physicalBoard, -edgeGap) : physicalBoard;
    if (edgeGap && physicalBoard.length) current = boolean.run("intersection", current, board);
    const allowed = current;
    if (!Number.isSafeInteger(plan.minWidth) || plan.minWidth < 0) throw new Error("copper.native_min_width");
    const thermal = new ThermalGeometry(boolean);
    const pads = thermal.prepare(plan.thermals ?? [], contactBase);
    const nominalIsolation = thermal.isolation(pads);
    // 相关热外形可越过BASE，但物理板域仍独立裁切；普通铜从原BASE计算。
    let heatDomain = pads.length ? boolean.run("union", allowed, nominalIsolation) : allowed;
    if (pads.length && plan.board.length) heatDomain = boolean.run("intersection", heatDomain, board);
    const openingRadius = plan.minWidth ? Math.max(1, Math.floor(plan.minWidth / 2)) : 0;
    const heatSafeBase = heatDomain === allowed ? undefined : boolean.offset(heatDomain, -guard);
    const [safeBase, erodedBase] = boolean.withOffsetSource(allowed, () => {
      const safe = boolean.offset(allowed, -guard);
      return [safe, openingRadius ? boolean.offset(allowed, -guard - openingRadius) : safe];
    });
    const narrowSource = plan.preserveNarrowSource && openingRadius
      ? sourceBase.filter(region => !boolean.offset([region], -guard - openingRadius).length) : [];
    // 本区所有 BASE 分量共同开运算，其他铜区的边界不参与本区最小宽度恢复。
    current = safeBase;
    // 热许可域可超出普通铜，障碍粗筛覆盖两者。
    const bounds = this.bounds([...(heatSafeBase ?? safeBase), ...allowed].flatMap(region => region.outer));
    stamp("base_ms");
    const expansion: Record<string, number> = {};
    let expandStart = phase;
    const markExpansion = (key: string) => {
      const now = performance.now();
      expansion[key] = now - expandStart;
      expandStart = now;
    };
    const blockers: CurveSet = [], openedBlockers: CurveSet = [], physicalBlockers: CurveSet = [];
    const heatBlockers: CurveSet = [];
    // 热桥只能落在许可窗口中。按完整圆弧包围盒加电气半径、构造余量和采样误差预筛。
    // 普通铜及开运算的障碍始终保留。
    const windows = pads.length ? thermal.windowIndex(pads, plan.minWidth) : undefined;
    const nearHeat = (box: CurveBox, gap: number) => {
      if (!windows) return false;
      const margin = gap + guard + 2 * boolean.curveError + 4;
      return windows.query({ minX: box.minX - margin, maxX: box.maxX + margin,
        minY: box.minY - margin, maxY: box.maxY + margin }).length > 0;
    };
    let skippedVertices = 0;
    const inBand = (regions: CurveSet) => {
      if (pads.length) return regions;
      const selected = higherScanBands(regions, bounds, guard, plan.frozenLayer ? this.bandBoxes : undefined);
      const count = (set: CurveSet) => set.reduce((n, r) =>
        n + r.outer.length + r.holes.reduce((v, h) => v + h.length, 0), 0);
      skippedVertices += count(regions) - count(selected);
      return selected;
    };
    const copperOut = plan.limits?.copperOut ?? [];
    if (copperOut.length) {
      // 同一冻结层内，按禁铺几何身份和实际半径复用完整偏移，沿用材料缓存的容量限制。
      let id = this.limitIds.get(copperOut);
      if (plan.frozenLayer && id === undefined) this.limitIds.set(copperOut, id = ++this.nextLimitId);
      const expand = (delta: number) => plan.frozenLayer
        ? this.material("limits:" + id + ":" + delta, () => boolean.offset(copperOut, delta))
        : boolean.offset(copperOut, delta);
      blockers.push(...inBand(expand(guard)));
      if (openingRadius) openedBlockers.push(...inBand(expand(guard + openingRadius)));
    }
    markExpansion("limits_ms");
    const preheated = plan.frozenLayer && boolean.curveError === CLIP_CHORD_DBU ? plan.staticOffsets : undefined;
    const obstacles = plan.localObstacles
      ? plan.localObstacles(bounds, guard).concat(plan.obstacles.slice(plan.obstacles.length - (plan.higherCopper?.length ?? 0)))
      : plan.obstacles;
    for (const item of obstacles) {
      const gap = this.validateGap(item);
      // 冻结层内相同的静态障碍和优先级占位可跨区共享。每个真实几何身份仅规范化一次，
      // 仍分别缓存各半径的扩边，许可窗口在本区独立扣除。
      const frozen = plan.frozenLayer;
      const cached = frozen ? this.obstacleInputs.get(item.curves) : undefined;
      const source = cached?.source ?? normalizeInput(check, item.curves);
      const box = cached?.box ?? this.bounds(source.flatMap(region => region.outer));
      const key = cached?.key ?? (frozen ? "obstacle:" + this.actualKey(item.curves, true) + ":" : undefined);
      if (key && !cached) this.obstacleInputs.set(item.curves, { source, box, key });
      if (!this.intersects(bounds, box, item.clearance + guard)) continue;
      const clearance = item.clearance + guard;
      // 各间距仍分别查展开缓存；全部命中时无需构造中间并集。
      boolean.withOffsetSource(source, () => {
        const expand = (delta: number) => preheated?.get(item)?.get(delta) ??
          this.material(key ? key + delta : JSON.stringify(["offset", delta, source]),
          () => boolean.primitiveOffset(source, delta));
        if (!item.priorityId && nearHeat(box, gap)) {
          physicalBlockers.push(...expand(gap));
          heatBlockers.push(...expand(gap + guard));
        }
        const reserve = (delta: number) => {
          const material = expand(delta);
          return item.priorityId && plan.priorityPermit?.length
            ? boolean.run("difference", material, plan.priorityPermit) : material;
        };
        blockers.push(...reserve(clearance));
        if (openingRadius) openedBlockers.push(...reserve(clearance + openingRadius));
      });
    }
    markExpansion("obstacles_ms");
    const tracks = plan.localTracks?.(bounds, guard) ?? plan.tracks;
    for (const track of tracks) {
      const electrical = this.validateRadius(track);
      const box = this.bounds(track.path?.edges ?? [track.edge]);
      if (!this.intersects(bounds, box, track.radius + guard)) continue;
      const thermalTrack = nearHeat(box, electrical);
      const radius = track.radius + guard;
      const shape = (plan.frozenLayer && track.path ? plan.trackKeys?.get(track.path) : undefined)
        ?? JSON.stringify(track.path ?? track.edge);
      const expand = (r: number) => preheated?.get(track)?.get(r) ?? this.material(`track:${r}:${shape}`, () =>
        track.path ? this.clipper.strokePath(track.path, r) : this.clipper.stroke(track.edge, r));
      if (thermalTrack) physicalBlockers.push(...expand(electrical));
      blockers.push(...expand(radius));
      if (thermalTrack) heatBlockers.push(...expand(electrical + guard));
      if (openingRadius) openedBlockers.push(...expand(radius + openingRadius));
    }
    markExpansion("tracks_ms");
    const memo = { hits: 0, transferred: 0, misses: 0, empty: 0, evictions: 0, skipped: 0, retained_bytes: this.higherBytes };
    for (const high of plan.higherCopper ?? []) {
      const gap = high.baseClearance ?? high.clearance;
      if (!Number.isSafeInteger(gap) || gap < 0 || gap > high.clearance) throw new Error("copper.priority_gap_range");
      if (!high.actual.length) { memo.empty++; continue; }
      // 只对本层已校验的直线 ACTUAL 粗筛。计入开运算和构造余量，闭界相切仍完整展开。
      const upstream = boolean.curveError === CLIP_CHORD_DBU ? plan.upstreamOffsets?.get(high.actual) : undefined;
      const checked = plan.frozenLayer && (this.checkedOutputs.has(high.actual) || !!upstream);
      if (checked) {
        let box = this.actualBounds.get(high.actual);
        if (!box) {
          box = this.bounds(high.actual.flatMap(region => region.outer));
          this.actualBounds.set(high.actual, box);
        }
        // X 方向分离的远区仍可能引入同一高度的扫描线，影响整数交点舍入。
        const margin = high.clearance + guard + openingRadius + 4;
        if (box.minY > bounds.maxY + margin || box.maxY < bounds.minY - margin) continue;
      }
      const source = this.actualKey(high.actual, plan.frozenLayer === true);
      const expanded = (delta: number) => {
        const key = delta + ":" + source;
        const hit = this.higherOffsets.get(key);
        if (hit) {
          memo.hits++;
          this.higherOffsets.delete(key);
          this.higherOffsets.set(key, hit);
          return hit.curves ?? unpackOffset(hit.data);
        }
        // 外扩时孔只会内缩。缓存按本层全部下游铜区筛选，不能限于首个查询者。
        const windows = checked && delta > 0 && plan.higherWindows?.get(high.id);
        const transferred = checked ? upstream?.get(delta) : undefined;
        if (transferred) { memo.hits++; memo.transferred++; }
        else memo.misses++;
        const packed = transferred ?? (checked ? prepared?.offsets.get(high.actual)?.get(delta) : undefined);
        const input = !packed && windows ? higherScanBands(high.actual, windows, delta + guard, this.bandBoxes) : high.actual;
        const curves = packed ? unpackOffset(packed) :
          delta > 0 && checked ? boolean.growRegions(input, delta) : boolean.offset(input, delta);
        const overhead = 2 * key.length + 256;
        const data = packed ?? packOffset(curves, this.higherLimit - overhead);
        if (!data || data.byteLength + overhead > this.higherLimit) { memo.skipped++; return curves; }
        const bytes = overhead + data.byteLength;
        while (this.higherBytes + bytes > this.higherLimit) {
          const oldest = this.higherOffsets.keys().next().value!;
          this.higherBytes -= this.higherOffsets.get(oldest)!.bytes;
          this.higherOffsets.delete(oldest);
          memo.evictions++;
        }
        // 首次生成就保留只读环，避免第二次使用时重建所有边。按每顶点 192 字节
        // 及环开销估算，最多用一半预算，不与走线缓存竞争，不为保留解包值淘汰旧项。
        const decoded = data.byteLength * 14;
        const keep = checked && this.higherBytes + bytes + decoded <= this.higherLimit / 2;
        const retained = bytes + (keep ? decoded : 0);
        this.higherOffsets.set(key, { data, bytes: retained, curves: keep ? curves : undefined });
        this.higherBytes += retained;
        // 仅前序分组导出。两端采用全层的同一份消费窗口，交接时按验证过的 ACTUAL 身份重新绑定。
        const exchange = plan.exportOffsets;
        if (checked && exchange && bytes <= exchange.remaining && boolean.curveError === CLIP_CHORD_DBU) {
          const saved = exchange.data.get(high.id) ?? new Map<number, Float64Array>();
          saved.set(delta, data);
          exchange.data.set(high.id, saved);
          exchange.remaining -= bytes;
        }
        return curves;
      };
      // 缓存保留全层共用的偏移。当前铜区只取扫描高度可能相交的完整岛和孔，不改缓存。
      const expand = (delta: number) => {
        const regions = expanded(delta);
        return checked ? inBand(regions) : regions;
      };
      boolean.withOffsetSource(high.actual, () => {
        if (pads.length) physicalBlockers.push(...expand(gap));
        const heat = pads.length || high.clearance === gap ? expand(gap + guard) : [];
        if (pads.length) heatBlockers.push(...heat);
        // BASE 许可窗内仍必须避让本批真实高区导体及当前完整造型间距。
        blockers.push(...(high.clearance === gap ? heat : expand(high.clearance + guard)));
        if (openingRadius) openedBlockers.push(...expand(high.clearance + guard + openingRadius));
      });
    }
    memo.retained_bytes = this.higherBytes;
    // 热孔在恢复之前参与制造孔，热桥本体不作为普通铜进入ACTUAL。
    markExpansion("higher_actual_ms");
    const thermalOpenings = thermal.isolation(pads, guard + openingRadius);
    openedBlockers.push(...thermalOpenings);
    markExpansion("thermal_isolation_ms");
    stamp("expand_ms");
    expansion.higher_actual_ms += precomputed;
    stages.expand_ms += precomputed;
    const contacts = (plan.contacts ?? []).filter(c => c.connection.pattern === "full");
    const anchors = plan.anchors ?? [];
    const anchorIndex = () => {
      const previous = this.anchorIndexes.get(anchors[0]);
      if (previous && anchors.length === previous.anchors.length &&
          anchors.every((r, i) => r === previous.anchors[i])) return previous.index;
      const index = new BoxIndex(anchors.map(a => this.math.ringBox(a.outer)));
      if (anchors.length) this.anchorIndexes.set(anchors[0], { anchors, index });
      return index;
    };
    const shared = plan.frozenLayer && anchors.length >= 128 ? anchorIndex() : undefined;
    const ordinary = new OrdinaryCopper(boolean, { safe: current, eroded: erodedBase, frozenLayer: plan.frozenLayer,
      sharpRadius: plan.sharpRadius, nominalIsolation,
      cacheRecovery: contacts.length >= 64 && blockers.length >= 2000,
      neckAnchors: plan.altiumRemoveNecks && openingRadius ? anchors : undefined, anchorIndex: shared,
      meetsArea: plan.minPolygonArea === undefined ? undefined : ring => this.ringArea(ring) >= plan.minPolygonArea!,
      blockers, openedBlockers, thermalOpenings, narrowSource, radius: openingRadius, guard });
    // 大量失连时先用局部材料判定级联，再回到独立完整发布和审核。
    // 拒绝集合单调增长，失连对象只追加一次，禁止从上轮裁剪结果继续偏移。
    // 大量直连走线常有级联失连，首轮即建立分环恢复缓存，临时材料不直接发布。
    const trackCount = contacts.filter(c => c.kind === "track").length;
    const seedRings = !plan.sharpRadius && trackCount > 256;
    // 焊盘密集时仅预筛走线易增加完整发布轮数，直接让所有对象参与资格判定。
    const canUseEnvelope = !plan.sharpRadius && openingRadius > 0 && !narrowSource.length;
    let tracksOnly = canUseEnvelope &&
      trackCount >= 24 && contacts.length - trackCount <= (seedRings ? 256 : 128);
    const envelope = (seedRings || trackCount >= 16 && blockers.length >= 512) && canUseEnvelope;
    const padPrefilter = !trackCount && !pads.length && canUseEnvelope &&
      (contacts.length >= 64 || contacts.length > 0 && blockers.length >= 256);
    const init = performance.now();
    const full = new FullContact(plan.contacts ?? [], contactBase, boolean, plan.preserveNarrowSource === true,
      plan.altium ? copperOut : undefined);
    const initialize_ms = performance.now() - init;
    let candidates: Set<CopperContact> | undefined;
    const prepareEnvelope = () => ordinary.trackEnvelope((base, cuts) => candidates = full.candidates(base, cuts, tracksOnly));
    // 混合直连区先检查盘和过孔，保留同次查询中的走线供新增避让后局部复查。
    const mixed = !padPrefilter && !envelope && !tracksOnly && canUseEnvelope &&
      blockers.length >= 2000 && contacts.length >= 64;
    const external = padPrefilter ? full.externalPads() : [];
    let internal: CurveSet | undefined;
    let mixedCandidates: Set<CopperContact> | undefined;
    if (mixed) {
      mixedCandidates = full.candidates(erodedBase, openedBlockers, false);
      const pending = new Set([...mixedCandidates]
        .filter(o => o.kind !== "track" && o.center && Number.isSafeInteger(o.baseClearance) &&
          o.baseClearance! >= 0 && o.baseClearance! <= o.clearance));
      if (pending.size) {
        candidates = pending;
        internal = ordinary.viaEnvelope(pending).copper;
      }
    }
    // 纯焊盘层没有区外焊盘时，仅对少量内部过孔进行局部试算。
    if (padPrefilter && !external.length && blockers.length >= 1500) {
      const pending = full.candidates(erodedBase, openedBlockers, false);
      if (pending.size && pending.size <= 64 && [...pending].every(o => o.kind === "via" &&
          o.center && Number.isSafeInteger(o.baseClearance) && o.baseClearance! > 2 * guard && o.baseClearance! <= o.clearance)) {
        const { restored, copper } = ordinary.viaEnvelope(pending);
        const verified = full.interiorVias(pending, restored, copper);
        if (verified?.size) { candidates = verified; internal = copper; }
      }
    }
    const padTrial = !!internal || (padPrefilter && (contacts.length >= 64 || external.length > 0));
    current = padTrial ? internal ?? ordinary.externalEnvelope(external) :
      tracksOnly || envelope ? prepareEnvelope() : seedRings ? ordinary.material() : ordinary.publish(plan.helpers);
    stamp("opening_ms");
    // 初始化前移以取得区外焊盘，但计时仍归属 Full 阶段。
    stages.opening_ms -= initialize_ms;
    phase -= initialize_ms;
    const fullStages = { initialize_ms, contact_plane_ms: 0,
      scan_ms: 0, rejected_expand_ms: 0, ordinary_rebuild_ms: 0, publication_ms: 0, final_scan_ms: 0 };
    const isolation = nominalIsolation.length ? new IsolationCheck(nominalIsolation) : undefined;
    let auditPlane: CurveSet;
    let incremental = tracksOnly || envelope || seedRings || padTrial;
    full.calls.publications = incremental ? 0 : 1;
    full.calls.skipped_blocker_vertices = skippedVertices;
    for (;;) {
      const start = performance.now();
      const skip = isolation?.disjoint(current);
      auditPlane = isolation && !skip ? boolean.run("difference", current, nominalIsolation) : current;
      const scan = performance.now();
      fullStages.contact_plane_ms += scan - start;
      const missing = full.scan(auditPlane, !incremental, incremental && tracksOnly, {
        externalOnly: padTrial && !internal, candidates,
        gapMaterial: envelope ? object => ordinary.gapMaterial(object, auditPlane) : undefined,
      });
      const scanned = performance.now();
      if (!incremental && !missing.length) {
        fullStages.final_scan_ms = scanned - scan;
        full.timing.final_audit_ms = scanned - start;
        break;
      }
      fullStages.scan_ms += scanned - scan;
      if (incremental && internal && !mixed) full.calls.local_via_rejections = missing.length;
      if (full.rounds > contacts.length) throw new Error("copper.full_audit_nonconvergent");
      let changed = false;
      const appendMissing = (objects: CopperContact[]) => {
        // Full 仍记录所有失连对象。仅跳过最大扩边后仍在整个铜区扫描带之外的来源。
        // 同高度的远端对象可能改变 Clipper 的扫描线及交点取整，不能按 X 排除。
        const relevant = objects.filter(object => {
          const margin = object.clearance + guard + openingRadius + 2 * boolean.curveError + 4;
          return object.body.some(region => {
            const box = this.bounds(region.outer);
            return box.minY <= bounds.maxY + margin && box.maxY >= bounds.minY - margin;
          });
        });
        full.calls.skipped_offset_sources = (full.calls.skipped_offset_sources ?? 0) + objects.length - relevant.length;
        if (relevant.length) { ordinary.append(relevant); changed = true; }
      };
      if (missing.length) appendMissing(missing);
      if (incremental && mixedCandidates && trackCount && changed) {
        const covered = full.rejectCoveredTracks(mixedCandidates, track => ordinary.coveredTrack(track));
        if (covered.length) appendMissing(covered);
      }
      const rebuild = performance.now();
      fullStages.rejected_expand_ms += rebuild - scanned;
      // 预筛材料不能直接发布。若已有完整结果且此次拒绝未带来新障碍，仅重新全量审核。
      if (!incremental && !changed) {
        full.calls.unchanged_publications = (full.calls.unchanged_publications ?? 0) + 1;
        continue;
      }
      incremental = incremental && !padTrial && (envelope ? missing.length > 0 && full.rounds < 3 :
        missing.length > 32 && full.rounds < 2);
      if (incremental) {
        // 大量走线级联失连时，第二轮同时检查焊盘，避免完整发布后才发现遗漏。
        if (envelope) tracksOnly = false;
        current = tracksOnly || envelope ? prepareEnvelope() : ordinary.material();
        fullStages.ordinary_rebuild_ms += performance.now() - rebuild;
      } else {
        current = ordinary.publish(plan.helpers);
        full.calls.publications++;
        fullStages.publication_ms += performance.now() - rebuild;
      }
    }
    full.calls.isolation_skips = isolation?.skips ?? 0;
    // 保留原有中心严格在铜内的统计口径，另记完整审核免重建次数。
    full.calls.initial_publication_reused = !full.rounds && (plan.contacts ?? []).every(c =>
      c.connection.pattern !== "full" || (pads.length && c.kind !== "track" && c.center &&
        full.state(auditPlane, c.center) === 1)) ? 1 : 0;
    full.calls.audit_without_rebuild = full.rounds === 0 ? 1 : 0;
    full.calls.early_publication = full.rounds ? 1 : 0;
    const components = ordinary.report();
    full.calls.parallel_difference_hits = ordinary.parallelHits;
    // 身份命中属于环复用子集，初始差集命中按两个材料域独立计数。
    full.calls.restored_island_hits = components.islandHits;
    full.calls.ordinary_identity_hits = components.identityHits;
    full.calls.ordinary_initial_hits = ordinary.initialHits;
    // 有新增避让时只复用点列，区别于直接复用差集结果。
    full.calls.ordinary_prepared_hits = ordinary.preparedHits;
    full.calls.ordinary_components_updated = components.updated;
    full.calls.ordinary_components_reused = components.reused;
    full.calls.ordinary_rings_restored = components.restored;
    full.calls.ordinary_rings_restore_reused = components.restoreReused;
    stamp("full_contact_ms");
    // 复核已经物化了同一份扣除热隔离的普通铜，后续直接复用。
    current = auditPlane;
    if (full.rounds && boolean.run("intersection", current, ordinary.physical()).length) throw new Error("copper.full_output_domain");
    const thermalTiming: Record<string, number> = { physical_check_ms: performance.now() - phase };
    const thermalCounts: Record<string, number> = {};
    const safeStart = performance.now();
    const heatSafe = pads.length ? boolean.run("difference", heatSafeBase ?? safeBase, thermal.nearWindows(pads, plan.minWidth, heatBlockers, windows)) : [];
    // Full收敛后生成一次；BASE约束普通铜，高区ACTUAL还会在来源许可窗内恢复真实物理避让。
    thermalTiming.safe_domain_ms = performance.now() - safeStart;
    // V5 按主体外环判定，不能用热桥补足不合格的小铜岛。
    const areaFloor = plan.minCopperArea;
    let bodyFilter: CopperReport["body_filter"];
    if (areaFloor) {
      const bodies = plan.minWidth ? current : cutBodyNecks(current, boolean);
      current = bodies.filter(r => this.ringArea(r.outer) >= areaFloor);
      bodyFilter = { before: bodies.length, removed: bodies.length - current.length };
    }
    const generated = thermal.generate(pads, current, heatSafe, plan.minWidth, plan.limits,
      thermalTiming, thermalCounts);
    // 粗预算不足只触发从原始计划细化，不能把粗离散失败当作无桥证明。
    const refine = (thermalFailure: boolean, chordError = 100) => {
      const coarseMs = performance.now() - start;
      const refined = new CopperNativeRun(new ClipRegionBool(chordError)).run({ ...plan, preparedHigher: undefined });
      // 细化重算的总成本包含粗算，两套独立适配器只在返回时汇总一次。
      const profile = refined.report.wasm_profile;
      if (profile) for (const key of Object.keys(profile) as (keyof typeof profile)[]) {
        profile[key] += boolean.profile[key];
      }
      refined.report.thermal_refined = thermalFailure || !!refined.report.thermal_refined;
      refined.report.coarse_trial_ms = coarseMs + (refined.report.coarse_trial_ms ?? 0);
      refined.report.elapsed_ms = performance.now() - start;
      return refined;
    };
    if (boolean.curveError > 100 && generated.report.some(row => !row.ok)) return refine(true);
    current = generated.curves;
    stamp("thermal_ms");
    const checks: Record<string, number> = {};
    let checkPhase = performance.now();
    const checkStamp = (name: string) => { const now = performance.now(); checks[name] = now - checkPhase; checkPhase = now; };
    // 精确结果必须在许可域内且不穿障；不用整板周长乘容差掩盖局部越界。
    try { checkEngineeringOutput(current); } catch (error) {
      if (!(error instanceof Error)) throw error;
      // 仅对派生铜面的自交从原计划重算。100 DBU 仍自交时再减半一次，终检仍须通过。
      if (error.message === "geom.ring_self_intersection" && boolean.curveError > 50)
        return refine(false, boolean.curveError > 100 ? 100 : 50);
      if (error.message !== "geom.ring_area" || boolean.curveError <= 100) throw error;
      // 整数布尔输出环方向异常时从原始计划提高精度重算，不直接反转环或丢弃孔。
      return refine(false);
    }
    checkStamp("topology_ms");
    const outside = boolean.run("difference", current, heatDomain);
    checkStamp("outside_ms");
    // 普通铜由 clearance+guard 障碍域构造，物理障碍严格包含在该禁布预算内。
    // 后段只有热桥会新增材料；对新增量执行完整物理障碍审核即可覆盖可能的越界来源。
    const localPhysical = (query: CurveSet) => {
      const index = new BoxIndex(query.map(r => this.bounds(r.outer)));
      return physicalBlockers.filter(r => index.query(this.bounds(r.outer)).length);
    };
    const overlap = generated.additions.length
      ? boolean.run("intersection", generated.additions, localPhysical(generated.additions)) : [];
    checkStamp("obstacle_overlap_ms");
    // 从原来源按原间距重建验收材料；构造guard不作为间距放宽或面积容差。
    if (outside.length || overlap.length) throw new Error("copper.native_output_domain");
    // 与 CopperIntRows 一致，发布完整原整数点，禁止末尾取整或二次Union修面。
    const published = current;
    const filter = plan.islandMinArea !== undefined || plan.minPolygonArea !== undefined;
    const diagnose = plan.anchors !== undefined || filter || pads.length > 0;
    const regions = diagnose ? this.islandConnectivity(
      published, [...anchors, ...generated.roots], generated.roots.length ? undefined : shared) : undefined;
    const threshold = plan.islandMinArea;
    // 只查询仍需判断的铜岛，避免给大量已连接的小区重复合并整张电源层。
    if (threshold === 0 && plan.connectedCopper?.length && regions?.some(r => !r.connected)) {
      const intersect = boolean.localIntersection();
      const peers = plan.connectedCopper.map(r => ({ r, box: this.math.ringBox(r.outer) }));
      for (const region of regions) {
        if (region.connected) continue;
        const island = published[region.index], box = this.math.ringBox(island.outer);
        region.connected = peers.some(p => this.math.overlap(p.box, box) && intersect([island], [p.r]).length > 0);
      }
    }
    const curves = !filter ? published : published.filter((region, index) => {
      // AD 过滤也作用于已连接的小块，外环不扣孔。原有失连岛策略仍按净面积计算。
      if (plan.minPolygonArea !== undefined && this.ringArea(region.outer) < plan.minPolygonArea) {
        // AD 完整矩形恰好达到门槛时，构造内收与圆角不应使其降级。只比较资格，
        // 发布仍用经检查的真实铜形。任何避让、板边裁切或分裂都不能借用原矩形面积。
        if (!plan.altium || !regions![index].connected || published.length !== 1 || region.holes.length ||
            sourceBase.length !== 1 || sourceBase[0].holes.length || sourceBase[0].outer.length !== 4 ||
            !sourceBase[0].outer.every(e => !e.center && (e.a.x === e.b.x || e.a.y === e.b.y)) ||
            this.ringArea(sourceBase[0].outer) < plan.minPolygonArea ||
            boolean.run("difference", sourceBase, allowed).length) return false;
        const uncut = openingRadius ? boolean.run("intersection", boolean.growRegions(erodedBase, openingRadius), safeBase) : safeBase;
        if (uncut.length !== 1 || boolean.run("difference", uncut, published).length) return false;
      }
      if (threshold === undefined || regions![index].connected) return true;
      return threshold > 0 && this.ringArea(region.outer) - region.holes.reduce((s, h) => s + this.ringArea(h), 0) >= threshold;
    });
    if (plan.frozenLayer) this.checkedOutputs.add(curves);
    const emptyCause = curves.length ? "not_empty" as const
      : components.publication.safe_regions === 0 ? "blocker_cover" as const : "rule_removed" as const;
    const islands = regions && {
      connected: regions.filter(region => region.connected).length,
      isolated: regions.filter(region => !region.connected).length,
      regions,
      ...(filter ? { removed: published.length - curves.length } : {}),
    };
    checkStamp("island_connectivity_ms");
    stamp("check_ms");
    return { curves, report: { ok: true, offset_mode: "typescript_clipper2_wasm", material_representation: "line",
      chord_error_dbu: boolean.curveError, clearance_margin_dbu: guard,
      native_only: false, native_arcs: 0,
      engineering_alignment: "integer_dbu", coordinate_grid_dbu: 1, construction_guard_dbu: guard,
      source_domain_verified: true,
      full_contact_rounds: full.rounds, full_contact_rejected: full.denied.length,
      full_contact_scanned: full.scanned, separated_contacts: full.calls.separated ?? 0,
      obstacle_candidates: obstacles.length + tracks.length,
      obstacle_total: plan.obstacles.length + plan.tracks.length,
      wasm_profile: boolean.profile, ordinary_timing_ms: ordinary.timing, expand_timing_ms: expansion,
      higher_offset_cache: memo,
      full_timing_ms: fullStages, full_predicate_ms: full.timing,
      check_timing_ms: checks,
      publication_source_reused: true, publication_rounding: false,
      min_width_dbu: plan.minWidth, quantization_dbu: 0, empty_cause: emptyCause,
      ordinary_publication: components.publication, thermal: generated.report, islands,
      ...(bodyFilter && { body_filter: bodyFilter }),
      thermal_timing_ms: thermalTiming, thermal_counts: thermalCounts,
      thermal_refined: false, coarse_trial_ms: 0, thermal_isolation_before_opening: true, thermal_generation_passes: pads.length ? 1 : 0, island_filter_passes: filter ? 1 : 0,
      full_predicate_calls: full.calls, ...stages, elapsed_ms: performance.now() - start } };
  }

  /** 每个外环及其孔是一个铜岛。只有正面积交集才算接网。 */
  private islandConnectivity(curves: CurveSet, anchors: CurveSet,
    index = new BoxIndex(anchors.map(anchor => this.math.ringBox(anchor.outer)))) {
    return curves.map((region, ordinal) => {
      // 仅排除闭界严格分离的锚点；最终接触仍由真实几何正面积交集判断。
      const candidates = index.query(this.math.ringBox(region.outer)).map(i => anchors[i]);
      const roots = this.clipper.run("union", candidates);
      return { index: ordinal, connected: roots.length > 0 && this.clipper.run("intersection", [region], roots).length > 0 };
    });
  }

  /** 按局部原点计算发布直线环面积，避免大坐标抵消。面积单位为 DBU²。 */
  private ringArea(ring: CurveSet[number]["outer"]) {
    const origin = ring[0].a;
    return Math.abs(ring.reduce((sum, edge) => sum +
      this.math.cross(this.math.sub(edge.a, origin), this.math.sub(edge.b, origin)), 0)) / 2;
  }
}
