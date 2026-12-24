import { ClipRegionBool } from "./clipRegionBool";
import { CurveMath } from "./curveMath";
import type { CurveRing, CurveSet } from "./curveTypes";

/** 按完整原环及孔角色复用恢复贡献，不将裁窗边界送入偏移。 */
export class RingRestore {
  private readonly cache = new Map<string, CurveSet>();
  private readonly math = new CurveMath();
  // 同步计算期间原环只读，半径固定；孔和外环按相反方向偏移，不能共用身份。
  private readonly outerCache = new WeakMap<CurveRing, CurveSet>();
  private readonly holeCache = new WeakMap<CurveRing, CurveSet>();
  // 固定半径下 part 返回只读几何。按外环和有序孔的全部身份匹配，
  // 只保存上一轮，孔增删、重排或任一偏移改变都重新扣孔。
  private previous = new Map<CurveSet, { holes: CurveSet[]; value: CurveSet }>();
  islandHits = 0;
  identityHits = 0;
  private bytes = 0;
  created = 0;
  reused = 0;
  constructor(private readonly clip: ClipRegionBool, private readonly radius: number) {}

  private part(ring: CurveRing, hole: boolean): CurveSet {
    const identities = hole ? this.holeCache : this.outerCache;
    const hit = identities.get(ring);
    if (hit) { this.identityHits++; this.reused++; return hit; }
    const key = JSON.stringify([hole, ring]);
    const found = this.cache.get(key);
    if (found) { identities.set(ring, found); this.reused++; return found; }
    const outer = this.math.area(ring) < 0 ? this.math.reverseRing(ring) : ring;
    const result = this.clip.offset([{ outer, holes: [] }], hole ? -this.radius : this.radius);
    this.created++;
    const size = 2 * (key.length + JSON.stringify(result).length);
    // 完整键预算不足时只取消缓存，不能退成散列身份或改变几何。
    if (this.bytes + size <= 64 * 1024 * 1024) {
      this.cache.set(key, result); identities.set(ring, result); this.bytes += size;
    }
    return result;
  }

  /** 每个外岛仅扣自己的直接孔，孔内独立岛随后作为正贡献合入。 */
  material(raw: CurveSet): CurveSet {
    const next = new Map<CurveSet, { holes: CurveSet[]; value: CurveSet }>();
    const contributions = raw.flatMap(region => {
      const outer = this.part(region.outer, false);
      if (!region.holes.length) return outer;
      const holes = region.holes.map(ring => this.part(ring, true));
      const hit = this.previous.get(outer);
      if (hit && holes.length === hit.holes.length && holes.every((hole, i) => hole === hit.holes[i])) {
        this.islandHits++;
        next.set(outer, hit);
        return hit.value;
      }
      const cuts = holes.flat();
      const value = cuts.length ? this.clip.run("difference", outer, cuts) : outer;
      next.set(outer, { holes, value });
      return value;
    });
    this.previous = next;
    return this.clip.run("union", contributions);
  }
}
