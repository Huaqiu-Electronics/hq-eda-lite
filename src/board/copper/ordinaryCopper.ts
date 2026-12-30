import { ClipRegionBool } from "../../geometry/clipRegionBool";
import type { CurveRing, CurveSet } from "../../geometry/curveTypes";
import type { CopperContact } from "./planObjects";
import { RegionDifference } from "../../geometry/regionDifference";
import { RingRestore } from "../../geometry/ringRestore";
import { CurveMath } from "../../geometry/curveMath";
import { LocalMaterial } from "../../geometry/localMaterial";
import type { BoxIndex } from "../../geometry/boxIndex";
import { trimAltiumNecks } from "./altiumNecks";
import { startDifference } from "./parallelDifference";
import { roundSharp } from "./corners";

/** 同次计算固定准备域；几何同步只读借用，不保存上轮恢复后的铜作为输入。 */
export type OrdinaryDomain = {
  frozenLayer?: boolean;
  sharpRadius?: number; nominalIsolation?: CurveSet;
  safe: CurveSet; eroded: CurveSet; blockers: CurveSet; openedBlockers: CurveSet;
  thermalOpenings: CurveSet; narrowSource: CurveSet; radius: number; guard: number;
  neckAnchors?: CurveSet;
  anchorIndex?: BoxIndex;
  cacheRecovery?: boolean;
  meetsArea?: (ring: CurveRing) => boolean;
};
type FullSource = { object: CopperContact; physical: CurveSet; blocked: CurveSet; opened: CurveSet };

/** 普通铜原配方与 Full 来源账本；分量仅服务资格，最终从完整来源发布。 */
export class OrdinaryCopper {
  /** 准备及发布阶段累计毫秒，包含在外层 opening 与 Full 耗时中。 */
  readonly timing: Record<string, number> = {};
  initialHits = 0;
  preparedHits = 0;
  parallelHits = 0;
  private measure(name: string, run: () => CurveSet): CurveSet {
    const start = performance.now();
    try { return run(); } finally {
      this.timing[name] = (this.timing[name] ?? 0) + performance.now() - start;
    }
  }

  // 新增 Full 后保持一次完整求差，避免改变交点取整顺序。
  private publishDifference(parts: RegionDifference, base: CurveSet, fixed: CurveSet, extra: CurveSet) {
    const initial = this.sources.length === 0 ? parts.initialDifference(true) : undefined;
    if (initial) { this.initialHits++; return initial; }
    const combined = parts.withAdditions(extra);
    if (combined) { this.preparedHits++; return combined; }
    return this.clip.run("difference", base, [...fixed, ...extra]);
  }

  private readonly fixed: OrdinaryDomain;
  private readonly sources: FullSource[] = [];
  private readonly seen = new Set<string>();
  private readonly safeParts: RegionDifference;
  private readonly erodedParts: RegionDifference;
  private readonly restore: RingRestore;
  private publication = { safe_regions: 0, eroded_regions: 0, restored_regions: 0, output_regions: 0 };
  constructor(private readonly clip: ClipRegionBool, fixed: OrdinaryDomain) {
    // 复制集合容器，隔离后续 push；环与边限定在当前同步命令内只读借用。
    this.fixed = { ...fixed, safe: [...fixed.safe], eroded: [...fixed.eroded],
      blockers: [...fixed.blockers], openedBlockers: [...fixed.openedBlockers], thermalOpenings: [...fixed.thermalOpenings],
      narrowSource: [...fixed.narrowSource] };
    this.safeParts = new RegionDifference(clip, this.fixed.safe, this.fixed.blockers);
    this.erodedParts = new RegionDifference(clip, this.fixed.eroded, this.fixed.openedBlockers);
    this.restore = new RingRestore(clip, fixed.radius);
  }

  /** 新增已拒绝来源按原顺序保留参数和值几何；重复身份为调用合同错误。 */
  append(objects: CopperContact[]): void {
    const ids = new Set(this.seen);
    for (const object of objects) {
      if (ids.has(object.id)) throw new Error("copper.ordinary_source_duplicate");
      ids.add(object.id);
    }
    // 整批展开成功才登记，异常不能留下部分更新的来源账本。
    const additions = objects.map(source => {
      // 层任务独占冻结快照。独立调用仍需防止调用方随后修改原始接触对象。
      const object = this.fixed.frozenLayer ? source : structuredClone(source);
      const gap = object.clearance + this.fixed.guard;
      // 同一来源三种半径独立展开，仅复用偏移前的规范化输入。
      if (object.trackPath) {
        const path = object.trackPath;
        const grow = (delta: number) => this.clip.strokePath(path, path.halfWidth + delta);
        return { object, physical: grow(object.clearance), blocked: grow(gap),
          opened: this.fixed.radius ? grow(gap + this.fixed.radius) : [] };
      }
      return this.clip.withOffsetSource(object.body, () => ({ object, physical: this.clip.primitiveOffset(object.body, object.clearance),
        blocked: this.clip.primitiveOffset(object.body, gap),
        opened: this.fixed.radius ? this.clip.primitiveOffset(object.body, gap + this.fixed.radius) : [] }));
    });
    for (const entry of additions) {
      this.sources.push(entry); this.seen.add(entry.object.id);
      this.safeParts.invalidate(entry.blocked); this.erodedParts.invalidate(entry.opened);
    }
  }

  // 只用于失连预筛。最终普通铜是恢复域与安全域的交集；
  // 有窄源豁免时不能用单独的恢复域作上界。盘的间距命中还要局部裁回安全域。
  trackEnvelope(select?: (eroded: CurveSet, blockers: CurveSet) => Set<CopperContact>): CurveSet {
    const d = this.fixed;
    if (!d.radius || d.narrowSource.length) throw new Error("copper.invalid_track_envelope");
    const opened = this.sources.flatMap(s => s.opened);
    if (!select) return this.restore.material(this.erodedParts.material(opened));
    const blockers = opened.length ? d.openedBlockers.concat(opened) : d.openedBlockers;
    const candidates = select(d.eroded, blockers);
    if (!candidates.size) return [];
    const windows = [...candidates].flatMap(o => this.window(o, d.radius + d.guard + (o.kind === "track" ? 0 : o.baseClearance!)));
    // 窗口仅作索引查询，不切断边。完整保留影响候选本体、间距及恢复半径的输入。
    const eroded = this.measure("prepare_eroded_ms", () => this.clip.run("difference",
      this.local.near(d.eroded, windows), this.local.near(blockers, windows)));
    const nearby = this.local.forIntersection(eroded, windows);
    return this.measure("prepare_offset_ms", () => this.restore.material(nearby));
  }

  private readonly local = new LocalMaterial();
  /** 混合区的走线延后到盘/过孔预筛之后。只有整个走线窗口连同恢复半径和
   * 整数余量均被内缩域的障碍覆盖，恢复后的普通铜才不可能碰到走线。
   * 复用 viaEnvelope 的固定索引，新增避让只查本轮账本。不裁切障碍环或孔。 */
  coveredTrack(object: CopperContact): boolean {
    const d = this.fixed;
    if (!d.radius || d.narrowSource.length || d.sharpRadius || !object.body.length) return false;
    const windows = this.window(object, d.radius + d.guard);
    const cuts = this.local.near(d.openedBlockers, windows);
    for (const source of this.sources) cuts.push(...this.local.near(source.opened, windows));
    return cuts.length > 0 && !this.clip.run("difference", windows, cuts).length;
  }

  private window(object: CopperContact, pad: number): CurveSet {
    const math = new CurveMath();
    return object.body.map(r => {
      const box = math.ringBox(r.outer), center = object.center ?? r.outer[0].a;
      const x = Math.min(box.minX, center.x) - pad, y = Math.min(box.minY, center.y) - pad;
      const u = Math.max(box.maxX, center.x) + pad, v = Math.max(box.maxY, center.y) + pad;
      return { outer: math.lines([{ x, y }, { x: u, y }, { x: u, y: v }, { x, y: v }]), holes: [] };
    });
  }

  // 首轮只检查中心在 BASE 外的盘。选入离本体一个恢复半径内的完整环，不用窗口切边。
  externalEnvelope(objects: CopperContact[]): CurveSet {
    const d = this.fixed;
    if (!d.radius || d.narrowSource.length || this.sources.length) throw new Error("copper.invalid_external_envelope");
    const windows = objects.flatMap(o => this.window(o, d.radius + d.guard));
    if (!windows.length) return [];
    const eroded = this.measure("prepare_eroded_ms", () => this.clip.run("difference",
      this.local.near(d.eroded, windows), this.local.near(d.openedBlockers, windows)));
    const nearby = this.local.forIntersection(eroded, windows);
    return this.measure("prepare_offset_ms", () => this.clip.growRegions(nearby, d.radius));
  }

  /** 直连盘和过孔的局部材料仅供预筛。保留完整来源环，窗口覆盖间距、恢复和端部修剪。
   * 非零开运算半径下热隔离已包含在 openedBlockers，名义隔离仍由调用方在扫描前扣除。 */
  viaEnvelope(objects: Set<CopperContact>) {
    const d = this.fixed;
    if (!d.radius || d.narrowSource.length || this.sources.length)
      throw new Error("copper.invalid_via_envelope");
    const windows = [...objects].flatMap(o => this.window(o, o.baseClearance! + d.guard + 5 * d.radius));
    const near = (set: CurveSet) => this.local.near(set, windows);
    const eroded = this.measure("prepare_eroded_ms", () =>
      this.clip.run("difference", near(d.eroded), near(d.openedBlockers)));
    const nearby = this.local.forIntersection(eroded, windows);
    const restored = this.measure("prepare_offset_ms", () => this.clip.growRegions(nearby, d.radius));
    const copper = this.measure("prepare_via_ms", () => {
      const safe = this.clip.run("difference", near(d.safe), near(d.blockers));
      const allowed = this.clip.run("intersection", restored, safe);
      return d.neckAnchors ? trimAltiumNecks(this.clip, nearby, allowed, d.radius, d.neckAnchors, d.meetsArea) : allowed;
    });
    return { restored, copper };
  }

  // 恢复域中有铜不代表安全域允许。只有存在失连候选时才在盘的间距窗口复核。
  gapMaterial(object: CopperContact, plane: CurveSet): CurveSet {
    const d = this.fixed, window = this.window(object, object.baseClearance! + d.guard);
    const nearby = (set: CurveSet) => this.local.forIntersection(set, window);
    const patch = this.clip.run("intersection", window, nearby(plane));
    if (!patch.length) return [];
    const blockers = [...nearby(d.blockers), ...this.sources.flatMap(s => nearby(s.blocked))];
    const safe = this.clip.run("difference", nearby(d.safe), blockers);
    return this.clip.run("intersection", patch, safe);
  }

  material(complete = false, helpers?: Int32Array): CurveSet {
    const d = this.fixed;
    const blocked = this.sources.flatMap(s => s.blocked);
    const phase = complete ? "publish_" : "prepare_";
    // 只并行完整发布。固定障碍和所有轮次新增的 Full 避让按原序一起提交，不分段求差。
    const take = helpers && complete && d.radius && !d.narrowSource.length && d.blockers.length >= 2000 &&
      d.blockers.reduce((n, r) => n + r.outer.length + r.holes.reduce((m, h) => m + h.length, 0), 0) >= 140000
      ? startDifference(helpers, this.clip, d.safe, blocked.length ? d.blockers.concat(blocked) : d.blockers) : undefined;
    let opening: ReturnType<OrdinaryCopper["openMaterial"]> | undefined, failure: unknown;
    if (take) {
      try { opening = this.openMaterial(complete, phase); }
      catch (error) { failure = error; }
    }
    let packed: ReturnType<ClipRegionBool["intersectionTarget"]> | undefined;
    const safe = this.measure(phase + "safe_ms", () => {
      const result = take?.();
      if (result) { this.parallelHits++; packed = this.clip.intersectionTarget(result); return []; }
      return complete ? this.publishDifference(this.safeParts, d.safe, d.blockers, blocked)
        : this.safeParts.material(blocked);
    });
    const safeCount = packed?.count ?? safe.length;
    if (complete) this.publication = { safe_regions: safeCount, eroded_regions: 0, restored_regions: 0, output_regions: 0 };
    if (!safeCount) return [];
    if (!d.radius) {
      const output = this.measure(phase + "thermal_ms", () => this.clip.run("difference", safe, d.thermalOpenings));
      if (complete) this.publication = { safe_regions: safe.length, eroded_regions: safe.length,
        restored_regions: safe.length, output_regions: output.length };
      return output;
    }
    // 安全域为空时沿用串行路径的提前返回。否则继续传播内缩或恢复错误。
    if (take && !opening) throw failure;
    const { eroded, restored } = opening ?? this.openMaterial(complete, phase);
    let output = this.measure(phase + "intersection_ms", () => packed
      ? packed.intersect(restored) : this.clip.run("intersection", restored, safe));
    // 局部预筛仍使用恢复域上界。每次完整发布时修剪，随后执行原有的同网连接审核。
    if (complete && d.neckAnchors) output = this.measure("neck_trim_ms", () =>
      trimAltiumNecks(this.clip, eroded, output, d.radius, d.neckAnchors, d.meetsArea, d.anchorIndex));
    // KiCad 已有填充证明整个小 BASE 是有意材料；只豁免该分量自身的开运算，仍服从所有实际障碍和热隔离。
    if (d.narrowSource.length) {
      let retained = this.clip.run("intersection", safe, d.narrowSource);
      if (d.thermalOpenings.length) retained = this.clip.run("difference", retained, d.thermalOpenings);
      if (retained.length) output = this.clip.run("union", output, retained);
    }
    if (complete) this.publication = { safe_regions: safeCount, eroded_regions: eroded.length,
      restored_regions: restored.length, output_regions: output.length };
    return output;
  }

  private openMaterial(complete: boolean, phase: string) {
    const d = this.fixed, opened = this.sources.flatMap(s => s.opened);
    const eroded = this.measure(phase + "eroded_ms", () => complete
      ? this.publishDifference(this.erodedParts, d.eroded, d.openedBlockers, opened)
      : this.erodedParts.material(opened));
    // 发布从完整差集逐环恢复。只有同半径、同序的完整路径能命中，整区并集和裁界照常执行。
    const restored = this.measure(phase + "offset_ms", () => complete && !d.cacheRecovery && !this.restore.created
      ? this.clip.growRegions(eroded, d.radius) : this.restore.material(eroded));
    return { eroded, restored };
  }

  /** 完整物理避让形状仅用于最终输出域核对，不作为普通铜输入。 */
  physical(): CurveSet { return this.sources.flatMap(source => source.physical); }

  /** 分量资格材料不直接发布；最终从完整原始来源独立物化，不重复执行迁移期几何对照。 */
  publish(helpers?: Int32Array): CurveSet {
    const material = this.material(true, helpers);
    const d = this.fixed;
    if (!d.sharpRadius || !material.length) return material;
    // 每轮直连审核前独立从普通铜造型；不能用上一轮圆角结果重建避让。
    return this.measure("sharp_ms", () => roundSharp(this.clip, material, d.sharpRadius, d.safe,
      [...d.blockers, ...this.sources.flatMap(s => s.blocked), ...(d.nominalIsolation ?? [])]));
  }

  /** 统计只说明实际工作量，不参与接受几何。 */
  report() { return { updated: this.safeParts.updates + this.erodedParts.updates,
    reused: this.safeParts.reused + this.erodedParts.reused,
    islandHits: this.restore.islandHits, identityHits: this.restore.identityHits, restored: this.restore.created, restoreReused: this.restore.reused,
    publication: { ...this.publication } }; }

  /** 供回归核对来源身份和规则；返回深拷贝，调用者不能修改账本。 */
  ledger(): CopperContact[] { return structuredClone(this.sources.map(source => source.object)); }
}
