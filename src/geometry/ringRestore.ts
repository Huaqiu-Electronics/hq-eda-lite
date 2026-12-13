import { ClipRegionBool } from "./clipRegionBool";
import { CurveMath } from "./curveMath";
import type { CurveRing, CurveSet } from "./curveTypes";

/** 按完整原环及孔角色复用恢复贡献，不将裁窗边界送入偏移。 */
export class RingRestore {
  private readonly cache = new Map<string, CurveSet>();
  private readonly math = new CurveMath();
  private bytes = 0;
  created = 0;
  reused = 0;
  constructor(private readonly clip: ClipRegionBool, private readonly radius: number) {}

  private part(ring: CurveRing, hole: boolean): CurveSet {
    const key = JSON.stringify([hole, ring]);
    const found = this.cache.get(key);
    if (found) { this.reused++; return found; }
    const outer = this.math.area(ring) < 0 ? this.math.reverseRing(ring) : ring;
    const result = this.clip.offset([{ outer, holes: [] }], hole ? -this.radius : this.radius);
    this.created++;
    const size = 2 * (key.length + JSON.stringify(result).length);
    // 完整键预算不足时只取消缓存，不能退成散列身份或改变几何。
    if (this.bytes + size <= 64 * 1024 * 1024) { this.cache.set(key, result); this.bytes += size; }
    return result;
  }

  /** 每个外岛仅扣自己的直接孔，孔内独立岛随后作为正贡献合入。 */
  material(raw: CurveSet): CurveSet {
    const contributions = raw.flatMap(region => {
      const outer = this.part(region.outer, false);
      const holes = region.holes.flatMap(ring => this.part(ring, true));
      return holes.length ? this.clip.run("difference", outer, holes) : outer;
    });
    return this.clip.run("union", contributions);
  }
}
