import { BoxIndex } from "./boxIndex";
import { CurveMath } from "./curveMath";
import type { CurveSet } from "./curveTypes";

/** 同次计算内按材料身份建立铜岛索引；只排除闭界严格分离的完整岛。 */
export class LocalMaterial {
  private readonly indexes = new WeakMap<CurveSet, BoxIndex>();
  private readonly holeIndexes = new WeakMap<CurveSet[number], BoxIndex>();
  private readonly math = new CurveMath();

  /** 保留入选岛的全部外环与孔，不切边、不用外接框代替真实材料。 */
  near(material: CurveSet, body: CurveSet): CurveSet {
    if (!material.length || !body.length) return [];
    let index = this.indexes.get(material);
    if (!index) {
      index = new BoxIndex(material.map(region => this.math.ringBox(region.outer)));
      this.indexes.set(material, index);
    }
    const found = new Set<number>();
    for (const region of body) {
      for (const ordinal of index.query(this.math.ringBox(region.outer))) found.add(ordinal);
    }
    return [...found].sort((a, b) => a - b).map(ordinal => material[ordinal]);
  }

  /** 仅用于求交。与查询体闭界分离的孔在查询范围内绕数为零。
   * 保留相切、包围和跨界的完整孔环；不得用于发布或替换原始材料。 */
  forIntersection(material: CurveSet, body: CurveSet): CurveSet {
    const nearby = this.near(material, body);
    if (!nearby.some(region => region.holes.length >= 8)) return nearby;
    const boxes = body.map(region => this.math.ringBox(region.outer));
    return nearby.map(region => {
      if (region.holes.length < 8) return region;
      let index = this.holeIndexes.get(region);
      if (!index) {
        index = new BoxIndex(region.holes.map(hole => this.math.ringBox(hole)));
        this.holeIndexes.set(region, index);
      }
      const hits = new Set<number>();
      for (const box of boxes) for (const i of index.query(box)) hits.add(i);
      const holes = [...hits].sort((a, b) => a - b).map(i => region.holes[i]);
      return { outer: region.outer, holes };
    });
  }
}
