import { ClipRegionBool } from "../../geometry/clipRegionBool";
import type { CurveSet } from "../../geometry/curveTypes";
import type { CopperContact } from "./planObjects";
import { RegionDifference } from "../../geometry/regionDifference";
import { RingRestore } from "../../geometry/ringRestore";

/** 同次计算固定准备域；几何同步只读借用，不保存上轮恢复后的铜作为输入。 */
export type OrdinaryDomain = {
  safe: CurveSet; eroded: CurveSet; blockers: CurveSet; openedBlockers: CurveSet;
  thermalOpenings: CurveSet; radius: number; guard: number;
};
type FullSource = { object: CopperContact; physical: CurveSet; blocked: CurveSet; opened: CurveSet };

/** 普通铜原配方与 Full 来源账本；分量仅服务资格，最终从完整来源发布。 */
export class OrdinaryCopper {
  /** 准备及发布阶段累计毫秒，包含在外层 opening 与 Full 耗时中。 */
  readonly timing: Record<string, number> = {};
  initialHits = 0;
  preparedHits = 0;
  private measure(name: string, run: () => CurveSet): CurveSet {
    const start = performance.now();
    try { return run(); } finally {
      this.timing[name] = (this.timing[name] ?? 0) + performance.now() - start;
    }
  }

  // 新增 Full 后保持一次完整求差，避免改变交点取整顺序。
  private publishDifference(parts: RegionDifference, base: CurveSet, fixed: CurveSet, extra: CurveSet) {
    const initial = this.sources.length === 0 ? parts.initialDifference() : undefined;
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
  constructor(private readonly clip: ClipRegionBool, fixed: OrdinaryDomain) {
    // 复制集合容器，隔离后续 push；环与边限定在当前同步命令内只读借用。
    this.fixed = { ...fixed, safe: [...fixed.safe], eroded: [...fixed.eroded],
      blockers: [...fixed.blockers], openedBlockers: [...fixed.openedBlockers], thermalOpenings: [...fixed.thermalOpenings] };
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
      const object = structuredClone(source), gap = object.clearance + this.fixed.guard;
      // 同一来源三种半径独立展开，仅复用偏移前的规范化输入。
      return this.clip.withOffsetSource(object.body, () => ({ object, physical: this.clip.offset(object.body, object.clearance),
        blocked: this.clip.offset(object.body, gap),
        opened: this.fixed.radius ? this.clip.offset(object.body, gap + this.fixed.radius) : [] }));
    });
    for (const entry of additions) {
      this.sources.push(entry); this.seen.add(entry.object.id);
      this.safeParts.invalidate(entry.blocked); this.erodedParts.invalidate(entry.opened);
    }
  }

  /** 原固定障碍先于累计 Full 来源；恢复、热孔及最终裁界顺序与原整区算法完全一致。 */
  material(complete = false): CurveSet {
    const d = this.fixed;
    const blocked = this.sources.flatMap(s => s.blocked);
    const phase = complete ? "publish_" : "prepare_";
    const safe = this.measure(phase + "safe_ms", () => complete
      ? this.publishDifference(this.safeParts, d.safe, d.blockers, blocked)
      : this.safeParts.material(blocked));
    if (!safe.length) return safe;
    if (!d.radius) return this.measure(phase + "thermal_ms",
      () => this.clip.run("difference", safe, d.thermalOpenings));
    const opened = this.sources.flatMap(s => s.opened);
    const eroded = this.measure(phase + "eroded_ms", () => complete
      ? this.publishDifference(this.erodedParts, d.eroded, d.openedBlockers, opened)
      : this.erodedParts.material(opened));
    // 即使差集命中也保留整区偏移、最终裁界和调用方的接触复核。
    const restored = this.measure(phase + "offset_ms", () => complete
      ? this.clip.offset(eroded, d.radius) : this.restore.material(eroded));
    return this.measure(phase + "intersection_ms", () => this.clip.run("intersection", restored, safe));
  }

  /** 完整物理避让形状仅用于最终输出域核对，不作为普通铜输入。 */
  physical(): CurveSet { return this.sources.flatMap(source => source.physical); }

  /** 分量资格材料不直接发布；最终从完整原始来源独立物化，不重复执行迁移期几何对照。 */
  publish(): CurveSet { return this.material(true); }

  /** 统计只说明实际工作量，不参与接受几何。 */
  report() { return { updated: this.safeParts.updates + this.erodedParts.updates,
    reused: this.safeParts.reused + this.erodedParts.reused,
    identityHits: this.restore.identityHits, restored: this.restore.created, restoreReused: this.restore.reused }; }

  /** 供回归核对来源身份和规则；返回深拷贝，调用者不能修改账本。 */
  ledger(): CopperContact[] { return structuredClone(this.sources.map(source => source.object)); }
}
