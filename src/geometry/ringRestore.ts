import { ClipRegionBool } from "./clipRegionBool";
import type { CurveRing, CurveSet } from "./curveTypes";

/** 按完整原环及孔角色复用恢复贡献，不将裁窗边界送入偏移。 */
export class RingRestore {
  private readonly cache = new Map<string, CurveSet>();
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
    // 键和偏移共用同一份完整有序整数路径，孔的负半径也进入键。
    const { key, run } = this.clip.prepareRingOffset(ring, hole ? -this.radius : this.radius);
    const found = this.cache.get(key);
    if (found) { identities.set(ring, found); this.reused++; return found; }
    const result = run();
    this.created++;
    let size = 2 * key.length + 128;
    for (const region of result) {
      size += 128 + 192 * region.outer.length;
      for (const hole of region.holes) size += 64 + 192 * hole.length;
    }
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
