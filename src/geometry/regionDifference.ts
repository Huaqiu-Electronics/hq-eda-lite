import { BoxIndex } from "./boxIndex";
import { CurveMath } from "./curveMath";
import { ClipRegionBool } from "./clipRegionBool";
import { LocalMaterial } from "./localMaterial";
import { InteriorCuts } from "./interiorCuts";
import type { CurveSet } from "./curveTypes";

/** 固定障碍可能将一个原岛切成多个独立正岛。每个正岛只维护自身的直接孔和 Full 来源。 */
class PreparedCuts {
  private index?: BoxIndex;
  private readonly frames: InteriorCuts[];
  private readonly values: CurveSet[];
  private readonly math = new CurveMath();

  constructor(clip: ClipRegionBool, private readonly prepared: CurveSet) {
    this.frames = prepared.map(region => new InteriorCuts(clip, region));
    this.values = this.frames.map(frame => frame.material());
  }

  /** 只排除闭界严格分离的来源；切边、跨岛、包围整岛均交给原几何算法判定。 */
  update(additions: CurveSet): CurveSet {
    // 零轮 Full 的铜区无需为所有准备岛扫描边界和建树。
    if (!additions.length || !this.frames.length) return this.values.flat();
    this.index ??= new BoxIndex(this.prepared.map(region => this.math.ringBox(region.outer)));
    const pending = new Map<number, CurveSet>();
    for (const region of additions) {
      for (const index of this.index.query(this.math.ringBox(region.outer))) {
        const batch = pending.get(index) ?? [];
        batch.push(region);
        pending.set(index, batch);
      }
    }
    // 同一正岛按原始来源顺序整批更新一次；即使上轮被裁空也不改变固定索引。
    for (const [index, batch] of pending) {
      const frame = this.frames[index];
      frame.append(batch);
      this.values[index] = frame.material();
    }
    // 按准备域顺序装配，避免空间索引命中顺序改变孔内独立岛的贡献。
    return this.values.flat();
  }
}

/** 固定原岛差集缓存；完整外环与孔一起重算，不使用上一轮派生铜作输入。 */
export class RegionDifference {
  private readonly index: BoxIndex;
  private readonly dirty = new Set<number>();
  private readonly values: CurveSet[];
  private readonly math = new CurveMath();
  private readonly local = new LocalMaterial();
  private readonly fixedParts: CurveSet[];
  private readonly cuts: (PreparedCuts | undefined)[];
  private readonly consumed: number[];
  // 仅保存输入完整同序的差集原值，局部组装结果不能直接发布。
  private initial?: CurveSet;
  // 只有单岛且固定障碍未被空间索引筛掉时，才可用首次准备的点列完整发布。
  private difference?: (extra: CurveSet) => CurveSet;
  private readonly exactInput: boolean;
  updates = 0;
  reused = 0;
  constructor(private readonly clip: ClipRegionBool, private readonly source: CurveSet,
    fixed: CurveSet) {
    this.index = new BoxIndex(source.map(r => this.math.ringBox(r.outer)));
    this.values = source.map(() => []);
    this.cuts = source.map(() => undefined);
    this.consumed = source.map(() => 0);
    // 单岛只查询一次。顺序遍历和 near 的闭包围盒判断相同，无需为整板障碍建树再排序。
    if (source.length === 1) {
      const bounds = this.math.ringBox(source[0].outer);
      this.fixedParts = [fixed.filter(r => this.math.overlap(bounds, this.math.ringBox(r.outer)))];
    } else this.fixedParts = source.map(region => this.local.near(fixed, [region]));
    this.exactInput = source.length === 1 && this.fixedParts[0].length === fixed.length
      && fixed.every((region, i) => region === this.fixedParts[0][i]);
    source.forEach((_, i) => this.dirty.add(i));
  }
  /** 仅供无新增来源的同步发布只读借用；缺失时必须完整求差。 */
  initialDifference(prepare = false): CurveSet | undefined {
    // 完整发布先于增量时也保留固定差集；仅当索引未裁掉任何来源时可复用。
    if (prepare && !this.initial && this.exactInput) {
      this.difference = this.clip.prepareDifference(this.source, this.fixedParts[0]);
      this.initial = this.difference([]);
    }
    return this.initial;
  }

  /** 保留固定输入与累计来源的联合求差；未准备或多岛场景交给调用方走完整路径。 */
  withAdditions(extra: CurveSet): CurveSet | undefined { return this.difference?.(extra); }

  /** 新增完整避让的闭界仅用于失效；求差保留所有可能相交的完整固定及累计原来源。 */
  invalidate(additions: CurveSet): void {
    for (const region of additions) for (const i of this.index.query(this.math.ringBox(region.outer))) this.dirty.add(i);
  }
  /** 保留每个原岛的直接孔归属，孔内独立子岛仍是独立正贡献。 */
  material(full: CurveSet): CurveSet {
    for (let i = 0; i < this.source.length; i++) {
      if (!this.dirty.has(i)) { this.reused++; continue; }
      const target = [this.source[i]];
      if (!this.cuts[i]) {
        if (this.exactInput && !this.difference) this.difference = this.clip.prepareDifference(target, this.fixedParts[i]);
        const prepared = this.initial ?? this.difference?.([]) ?? this.clip.run("difference", target, this.fixedParts[i]);
        if (this.exactInput) this.initial = prepared;
        this.cuts[i] = new PreparedCuts(this.clip, prepared);
      }
      const additions = this.local.near(full.slice(this.consumed[i]), target);
      this.values[i] = this.cuts[i]!.update(additions);
      this.consumed[i] = full.length;
      this.updates++;
    }
    this.dirty.clear();
    return this.values.flat();
  }
}
