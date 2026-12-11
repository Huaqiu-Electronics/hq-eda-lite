import { BoxIndex } from "./boxIndex";
import { CurveMath } from "./curveMath";
import type { CurveSet } from "./curveTypes";

/** 同次计算内按材料身份建立铜岛索引；只排除闭界严格分离的完整岛。 */
export class LocalMaterial {
  private readonly indexes = new WeakMap<CurveSet, BoxIndex>();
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
}
