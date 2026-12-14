import { BoxIndex } from "./boxIndex";
import { CurveMath } from "./curveMath";
import { ClipRegionBool } from "./clipRegionBool";
import { LocalMaterial } from "./localMaterial";
import { InteriorCuts } from "./interiorCuts";
import type { CurveSet } from "./curveTypes";

/** 固定原岛差集缓存；完整外环与孔一起重算，不使用上一轮派生铜作输入。 */
export class RegionDifference {
  private readonly index: BoxIndex;
  private readonly dirty = new Set<number>();
  private readonly values: CurveSet[];
  private readonly math = new CurveMath();
  private readonly local = new LocalMaterial();
  private readonly fixedParts: CurveSet[];
  private readonly cuts: (InteriorCuts[] | undefined)[];
  private readonly consumed: number[];
  // 仅保存输入完整同序的差集原值，局部组装结果不能直接发布。
  private initial?: CurveSet;
  private readonly exactInput: boolean;
  updates = 0;
  reused = 0;
  constructor(private readonly clip: ClipRegionBool, private readonly source: CurveSet,
    fixed: CurveSet) {
    this.index = new BoxIndex(source.map(r => this.math.ringBox(r.outer)));
    this.values = source.map(() => []);
    this.cuts = source.map(() => undefined);
    this.consumed = source.map(() => 0);
    this.fixedParts = source.map(region => this.local.near(fixed, [region]));
    this.exactInput = source.length === 1 && this.fixedParts[0].length === fixed.length
      && fixed.every((region, i) => region === this.fixedParts[0][i]);
    source.forEach((_, i) => this.dirty.add(i));
  }
  /** 仅供无新增来源的同步发布只读借用；缺失时必须完整求差。 */
  initialDifference(): CurveSet | undefined { return this.initial; }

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
        const prepared = this.clip.run("difference", target, this.fixedParts[i]);
        if (this.exactInput) this.initial = prepared;
        this.cuts[i] = prepared.map(region => new InteriorCuts(this.clip, region));
      }
      const additions = this.local.near(full.slice(this.consumed[i]), target);
      for (const cuts of this.cuts[i]!) cuts.append(additions);
      this.consumed[i] = full.length;
      this.values[i] = this.cuts[i]!.flatMap(cuts => cuts.material());
      this.updates++;
    }
    this.dirty.clear();
    return this.values.flat();
  }
}
