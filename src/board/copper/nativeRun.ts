import { IsolationCheck } from "./isolationCheck";
import { packOffset, unpackOffset } from "./packedOffset";
import { deflateRawSync } from "node:zlib";
import { performance } from "node:perf_hooks";
import { CurveMath } from "../../geometry/curveMath";
import { BoxIndex } from "../../geometry/boxIndex";
import { RegionCheck } from "../../geometry/regionCheck";
import { ClipRegionBool, newClipProfile } from "../../geometry/clipRegionBool";
import type { CurveBox, CurveEdge, CurveSet } from "../../geometry/curveTypes";
import { checkEngineeringOutput } from "../../geometry/engineeringOutput";
import { ThermalGeometry, type CopperThermal } from "./thermalGeometry";
import { FullContact } from "./fullContact";
import { OrdinaryCopper } from "./ordinaryCopper";
import type { CopperReport } from "./copperReport";
import type { CopperContact, CopperHigher } from "./planObjects";

export type CopperObstacle = { curves: CurveSet; clearance: number; baseClearance?: number; sampledPad?: boolean; priorityId?: string; mechanical?: boolean };
type Track = { edge: CurveEdge; radius: number; electricalRadius?: number };
type Candidates<T> = (bounds: CurveBox, guard: number) => T[];

export type CopperPlan = {
  /** 只在层工作线程内构造，动态优先级铜形始终另行检查。 */
  localObstacles?: Candidates<CopperObstacle>;
  localTracks?: Candidates<Track>;
  frozenLayer?: boolean;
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
  /** 来源 KiCad 当前层已有填充时，完整保留其本身就小于最小宽度的独立 BASE 分量。 */
  preserveNarrowSource?: boolean;
  /** KiCad 来源填充证明可占用的重叠优先级范围；只裁优先级 BASE，不直接发布。 */
  priorityPermit?: CurveSet;
  anchors?: CurveSet;
  /** 未设置时保留全部，零删除全部失连岛，正数为失连岛保留面积下限（DBU²）。 */
  islandMinArea?: number;
  thermals?: CopperThermal[];
};

/** Lite 铺铜流程。正式重铺注入 Clipper2 WASM 执行区域布尔，轮廓偏移使用 PCB 平面坐标。 */
export class CopperNativeRun {
  private math = new CurveMath();
  private readonly expanded = new Map<string, { curves: CurveSet; bytes: number }>();
  private expandedBytes = 0;
  private readonly expandedLimit = 16 * 1024 * 1024;
  // 每层 worker 独立持有。单独限额，避免大铜皮与普通焊盘互相淘汰。
  private readonly higherOffsets = new Map<string, { data: Float64Array; bytes: number }>();
  private higherBytes = 0;
  private readonly actualIds = new WeakMap<CurveSet, number>();
  private nextActualId = 0;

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
  constructor(private readonly turf = new ClipRegionBool(), private readonly higherLimit = 64 * 1024 * 1024) {}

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

  /** 同层冻结几何按引用共享。索引只做粗筛，逐区间距、顺序和精确相交判断保持不变。 */
  indexLayer(plans: CopperPlan[]) {
    if (plans.length < 2) return;
    const check = new RegionCheck();
    const build = <T>(items: (plan: CopperPlan) => T[], key: (item: T) => object,
      margin: (item: T) => number, bounds: (item: T) => CurveBox,
      assign: (plan: CopperPlan, query: Candidates<T>) => void) => {
      if (!plans.some(plan => items(plan).length >= 64)) return;
      const ids = new Map<object, number>(), boxes: CurveBox[] = [], margins: number[] = [];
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
    }, item => this.bounds(check.normalize(item.curves).flatMap(r => r.outer)),
    (plan, query) => { plan.localObstacles = query; });
    build<Track>(p => p.tracks, t => t.edge, t => {
      this.validateRadius(t);
      return t.radius;
    }, t => this.bounds([t.edge]), (plan, query) => { plan.localTracks = query; });
  }

  private validateGap(item: CopperObstacle) {
    if (!Number.isSafeInteger(item.clearance) || item.clearance < 0) throw new Error("copper.native_clearance");
    const gap = item.baseClearance ?? item.clearance;
    if (!Number.isSafeInteger(gap) || gap < 0 || gap > item.clearance) throw new Error("copper.electrical_gap_range");
    return gap;
  }

  private validateRadius(track: Track) {
    this.validateTrack(track.edge, track.radius);
    const electrical = track.electricalRadius ?? track.radius;
    if (!Number.isFinite(electrical) || electrical <= 0 || electrical > track.radius) throw new Error("copper.electrical_radius_range");
    return electrical;
  }

  run(plan: CopperPlan): { curves: CurveSet; report: CopperReport } {
    return this.turf.withInputCache(() => this.runCached(plan));
  }

  private runCached(plan: CopperPlan): { curves: CurveSet; report: CopperReport } {
    const start = performance.now(), stages: Record<string, number> = {};
    let phase = start;
    const stamp = (name: string) => { const now = performance.now(); stages[name] = now - phase; phase = now; };
    const check = new RegionCheck();
    const boolean = this.turf, guard = boolean.constructionGuard;
    boolean.profile = newClipProfile();
    const sourceBase = boolean.run("union", check.normalize(plan.base));
    let current = sourceBase;
    if (!current.length) throw new Error("copper.native_base");
    const physicalBoard = plan.board.length ? boolean.run("union", check.normalize(plan.board)) : [];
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
    const pads = thermal.prepare(plan.thermals ?? [], plan.base);
    const nominalIsolation = thermal.isolation(pads);
    // 相关热外形可越过BASE，但物理板域仍独立裁切；普通铜从原BASE计算。
    let heatDomain = pads.length ? boolean.run("union", allowed, nominalIsolation) : allowed;
    if (pads.length && plan.board.length) heatDomain = boolean.run("intersection", heatDomain, board);
    const heatSafeBase = boolean.offset(heatDomain, -guard);
    const openingRadius = plan.minWidth ? Math.max(1, Math.floor(plan.minWidth / 2)) : 0;
    const narrowSource = plan.preserveNarrowSource && openingRadius
      ? sourceBase.filter(region => !boolean.offset([region], -guard - openingRadius).length) : [];
    // 本区所有 BASE 分量共同开运算，其他铜区的边界不参与本区最小宽度恢复。
    const erodedBase = boolean.offset(allowed, -guard - openingRadius);
    current = heatDomain === allowed ? heatSafeBase : boolean.offset(allowed, -guard);
    // 热许可域可超出普通铜，障碍粗筛覆盖两者。
    const bounds = this.bounds([...heatSafeBase, ...allowed].flatMap(region => region.outer));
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
    const copperOut = plan.limits?.copperOut ?? [];
    if (copperOut.length) {
      blockers.push(...boolean.offset(copperOut, guard));
      if (openingRadius) openedBlockers.push(...boolean.offset(copperOut, guard + openingRadius));
    }
    markExpansion("limits_ms");
    const obstacles = plan.localObstacles
      ? plan.localObstacles(bounds, guard).concat(plan.obstacles.slice(plan.obstacles.length - (plan.higherCopper?.length ?? 0)))
      : plan.obstacles;
    for (const item of obstacles) {
      const gap = this.validateGap(item);
      const source = check.normalize(item.curves);
      if (!this.intersects(bounds, this.bounds(source.flatMap(region => region.outer)), item.clearance + guard)) continue;
      const clearance = item.clearance + guard;
      // 各间距仍分别查展开缓存；全部命中时无需构造中间并集。
      boolean.withOffsetSource(source, () => {
        const expand = (delta: number) => this.material(JSON.stringify(["offset", delta, source]),
          () => boolean.offset(source, delta));
        if (!item.priorityId) {
          physicalBlockers.push(...expand(gap));
          if (pads.length) heatBlockers.push(...expand(gap + guard));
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
      if (!this.intersects(bounds, this.bounds([track.edge]), track.radius + guard)) continue;
      const radius = track.radius + guard;
      physicalBlockers.push(...this.material(JSON.stringify(["track", electrical, track.edge]), () => this.turf.stroke(track.edge, electrical)));
      const heatTrack = this.material(JSON.stringify(["track", radius, track.edge]), () => this.turf.stroke(track.edge, radius));
      blockers.push(...heatTrack);
      if (pads.length) heatBlockers.push(...this.material(JSON.stringify(["track", electrical + guard, track.edge]),
        () => this.turf.stroke(track.edge, electrical + guard)));
      if (openingRadius) openedBlockers.push(...this.material(JSON.stringify(["track", radius + openingRadius, track.edge]),
        () => this.turf.stroke(track.edge, radius + openingRadius)));
    }
    markExpansion("tracks_ms");
    const memo = { hits: 0, misses: 0, empty: 0, evictions: 0, skipped: 0, retained_bytes: this.higherBytes };
    for (const high of plan.higherCopper ?? []) {
      const gap = high.baseClearance ?? high.clearance;
      if (!Number.isSafeInteger(gap) || gap < 0 || gap > high.clearance) throw new Error("copper.priority_gap_range");
      if (!high.actual.length) { memo.empty++; continue; }
      const source = this.actualKey(high.actual, plan.frozenLayer === true);
      const expand = (delta: number) => {
        const key = delta + ":" + source;
        const hit = this.higherOffsets.get(key);
        if (hit) {
          memo.hits++;
          this.higherOffsets.delete(key);
          this.higherOffsets.set(key, hit);
          return unpackOffset(hit.data);
        }
        memo.misses++;
        const curves = boolean.offset(high.actual, delta);
        const overhead = 2 * key.length + 256;
        const data = packOffset(curves, this.higherLimit - overhead);
        if (!data) { memo.skipped++; return curves; }
        const bytes = overhead + data.byteLength;
        while (this.higherBytes + bytes > this.higherLimit) {
          const oldest = this.higherOffsets.keys().next().value!;
          this.higherBytes -= this.higherOffsets.get(oldest)!.bytes;
          this.higherOffsets.delete(oldest);
          memo.evictions++;
        }
        this.higherOffsets.set(key, { data, bytes });
        this.higherBytes += bytes;
        return curves;
      };
      boolean.withOffsetSource(high.actual, () => {
        physicalBlockers.push(...expand(gap));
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
    const ordinary = new OrdinaryCopper(boolean, { safe: current, eroded: erodedBase,
      blockers, openedBlockers, thermalOpenings, narrowSource, radius: openingRadius, guard });
    // 无直连走线时先按完整发布配方计算。若所有直连中心均在扣除热隔离后的
    // 普通铜内，来源账本不会变化，可直接复用该完整结果。否则回到原迭代。
    const contacts = (plan.contacts ?? []).filter(c => c.connection.pattern === "full");
    const trial = (!contacts.length || (pads.length && contacts.every(c => c.kind !== "track" && c.center)))
      ? ordinary.publish() : undefined;
    current = trial ?? ordinary.material();
    stamp("opening_ms");
    const fullStart = performance.now();
    // Full 表示直连意图，所有来源都需要在普通铜上完成接触资格检查。
    const full = new FullContact(plan.contacts ?? [], plan.base, boolean, plan.preserveNarrowSource === true);
    const fullStages: Record<string, number> = { initialize_ms: performance.now() - fullStart, contact_plane_ms: 0,
      scan_ms: 0, rejected_expand_ms: 0, ordinary_rebuild_ms: 0 };
    const trialPlane = trial && (nominalIsolation.length ? boolean.run("difference", trial, nominalIsolation) : trial);
    const reuse = trialPlane !== undefined && contacts.every(c => full.state(trialPlane, c.center!) === 1);
    if (trial && !reuse) current = ordinary.material();
    const isolation = !reuse && nominalIsolation.length ? new IsolationCheck(nominalIsolation) : undefined;
    // 资格只读取普通铜减去完整热隔离区；后续生成的新热桥不能反向证明 Full。

    let verified: CurveSet | undefined;
    let attempted = false;
    while (!reuse) {
      let tick = performance.now();
      const contactPlane = isolation && !isolation.disjoint(current)
        ? boolean.run("difference", current, nominalIsolation) : current;
      fullStages.contact_plane_ms += performance.now() - tick;
      tick = performance.now();
      const added = full.scan(contactPlane);
      fullStages.scan_ms += performance.now() - tick;
      if (!added.length) break;
      tick = performance.now();
      ordinary.append(added);
      fullStages.rejected_expand_ms += performance.now() - tick;
      // 少量新增或进入第二轮时，尝试一次完整发布。只有独立全量审核通过才
      // 省去末轮临时恢复与裁剪，失败后仍由原增量路径决定后续失连来源。
      if (!attempted && (added.length <= 8 || full.rounds >= 2)) {
        attempted = true;
        const start = performance.now();
        const candidate = ordinary.publish();
        const built = performance.now();
        const plane = nominalIsolation.length ? boolean.run("difference", candidate, nominalIsolation) : candidate;
        if (!full.scan(plane, "probe").length) {
          verified = plane;
          fullStages.publication_ms = built - start;
          fullStages.final_scan_ms = performance.now() - built;
          full.timing.final_audit_ms = performance.now() - start;
          break;
        }
        fullStages.failed_probe_ms = performance.now() - start;
      }
      tick = performance.now();
      current = ordinary.material();
      fullStages.ordinary_rebuild_ms += performance.now() - tick;
    }
    // 局部失效证明不能替代最终完整材料验收；发现遗漏必须停止发布。
    let auditPlane = verified;
    if (!auditPlane) {
      const auditStart = performance.now();
      if (!reuse) current = ordinary.publish();
      fullStages.publication_ms = performance.now() - auditStart;
      const finalScanStart = performance.now();
      auditPlane = reuse ? trialPlane : nominalIsolation.length ? boolean.run("difference", current, nominalIsolation) : current;
      let missing = full.scan(auditPlane, true), fallbackRounds = 0, fallbackSources = 0;
      // 增量变化查询可能保守漏过级联失连。全量审核已经给出权威遗漏来源，
      // 将其加入原始来源账本后重新完整发布；每轮至少消费一个未拒绝 Full，
      // 因此轮数受联系人总数约束，不以局部派生铜作为下一轮输入。
      while (missing.length) {
        if (++fallbackRounds > contacts.length) throw new Error("copper.full_audit_nonconvergent");
        fallbackSources += missing.length;
        ordinary.append(missing);
        const publishStart = performance.now();
        current = ordinary.publish();
        fullStages.publication_ms += performance.now() - publishStart;
        auditPlane = nominalIsolation.length ? boolean.run("difference", current, nominalIsolation) : current;
        missing = full.scan(auditPlane, true);
      }
      full.calls.audit_fallback_rounds = fallbackRounds;
      full.calls.audit_fallback_sources = fallbackSources;
      fullStages.final_scan_ms = performance.now() - finalScanStart;
      full.timing.final_audit_ms = performance.now() - auditStart;
    }
    full.calls.initial_publication_reused = reuse ? 1 : 0;
    full.calls.early_publication = verified ? 1 : 0;
    full.calls.isolation_skips = isolation?.skips ?? 0;
    const components = ordinary.report();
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
    if (boolean.run("intersection", current, ordinary.physical()).length) throw new Error("copper.full_output_domain");
    const thermalTiming: Record<string, number> = { physical_check_ms: performance.now() - phase };
    const thermalCounts: Record<string, number> = {};
    const safeStart = performance.now();
    const heatSafe = pads.length ? boolean.run("difference", heatSafeBase, heatBlockers) : [];
    // Full收敛后生成一次；BASE约束普通铜，高区ACTUAL还会在来源许可窗内恢复真实物理避让。
    thermalTiming.safe_domain_ms = performance.now() - safeStart;
    const generated = thermal.generate(pads, current, heatSafe, plan.minWidth, plan.limits,
      thermalTiming, thermalCounts);
    // 粗预算不足只触发从原始计划细化，不能把粗离散失败当作无桥证明。
    if (boolean.curveError > 100 && generated.report.some(row => !row.ok)) {
      const coarseMs = performance.now() - start;
      const refined = new CopperNativeRun(new ClipRegionBool(100)).run(plan);
      // 细化重算的总成本包含粗算，两套独立适配器只在返回时汇总一次。
      const profile = refined.report.wasm_profile;
      if (profile) for (const key of Object.keys(profile) as (keyof typeof profile)[]) {
        profile[key] += boolean.profile[key];
      }
      refined.report.thermal_refined = true;
      refined.report.coarse_trial_ms = coarseMs;
      refined.report.elapsed_ms = performance.now() - start;
      return refined;
    }
    current = generated.curves;
    stamp("thermal_ms");
    const checks: Record<string, number> = {};
    let checkPhase = performance.now();
    const checkStamp = (name: string) => { const now = performance.now(); checks[name] = now - checkPhase; checkPhase = now; };
    // 精确结果必须在许可域内且不穿障；不用整板周长乘容差掩盖局部越界。
    checkEngineeringOutput(current);
    checkStamp("topology_ms");
    const outside = boolean.run("difference", current, heatDomain);
    checkStamp("outside_ms");
    // 普通铜由 clearance+guard 障碍域构造，物理障碍严格包含在该禁布预算内。
    // 后段只有热桥会新增材料；对新增量执行完整物理障碍审核即可覆盖可能的越界来源。
    const overlap = generated.additions.length
      ? boolean.run("intersection", generated.additions, physicalBlockers) : [];
    checkStamp("obstacle_overlap_ms");
    // 从原来源按原间距重建验收材料；构造guard不作为间距放宽或面积容差。
    if (outside.length || overlap.length) throw new Error("copper.native_output_domain");
    // 与 CopperIntRows 一致，发布完整原整数点，禁止末尾取整或二次Union修面。
    const published = current;
    const diagnose = plan.anchors !== undefined || plan.islandMinArea !== undefined || pads.length > 0;
    const regions = diagnose ? this.islandConnectivity(
      published, [...(plan.anchors ?? []), ...generated.roots]) : undefined;
    const threshold = plan.islandMinArea;
    // 只认真实电气根和显式面积下限；整区都无连接时也允许得到空 ACTUAL。
    const curves = threshold === undefined ? published : published.filter((region, index) =>
      regions![index].connected || (threshold > 0 && this.islandArea(region) >= threshold));
    const emptyCause = curves.length ? "not_empty" as const
      : components.publication.safe_regions === 0 ? "blocker_cover" as const : "rule_removed" as const;
    const islands = regions && {
      connected: regions.filter(region => region.connected).length,
      isolated: regions.filter(region => !region.connected).length,
      regions,
      ...(threshold === undefined ? {} : { removed: published.length - curves.length }),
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
      thermal_timing_ms: thermalTiming, thermal_counts: thermalCounts,
      thermal_refined: false, coarse_trial_ms: 0, thermal_isolation_before_opening: true, thermal_generation_passes: pads.length ? 1 : 0, island_filter_passes: threshold === undefined ? 0 : 1,
      full_predicate_calls: full.calls, ...stages, elapsed_ms: performance.now() - start } };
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
