import { ClipRegionBool } from "./clipRegionBool";
import { CurveMath } from "./curveMath";
import { EngineeringMaterial } from "./engineeringMaterial";
import type { CurveBox, CurveRegion, CurveSet } from "./curveTypes";

type CutGroup = { sources: CurveSet; box: CurveBox; value: CurveSet };

/** 一个固定原岛的内孔依赖闭包；外边界歧义时保守返回原完整差集。 */
export class InteriorCuts {
  private readonly math = new CurveMath();
  private readonly groups: CutGroup[] = [];
  private readonly full: CurveSet = [];
  private readonly outer: CurveSet;
  private boundary = false;
  unions = 0;
  constructor(private readonly clip: ClipRegionBool, private readonly source: CurveRegion) {
    this.outer = [{ outer: source.outer, holes: [] }];
    for (const ring of source.holes) {
      const outer = this.math.area(ring) < 0 ? this.math.reverseRing(ring) : ring;
      const value = [{ outer, holes: [] }];
      this.groups.push({ sources: value, value, box: this.math.ringBox(ring) });
    }
  }
  private overlap(a: CurveBox, b: CurveBox) {
    return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
  }
  private merge(a: CurveBox, b: CurveBox): CurveBox {
    return { minX: Math.min(a.minX, b.minX), minY: Math.min(a.minY, b.minY),
      maxX: Math.max(a.maxX, b.maxX), maxY: Math.max(a.maxY, b.maxY) };
  }
  /** 整盒无外环边界候选且盒角严格在内，才证明闭包完全属于该外环内域。 */
  private interior(box: CurveBox): boolean {
    for (const edge of this.source.outer) {
      if (edge.center || this.overlap(this.math.box(edge), box)) return false;
    }
    return new EngineeringMaterial().state(this.outer, { x: box.minX, y: box.minY }) === 1;
  }
  append(additions: CurveSet): void {
    this.full.push(...additions);
    if (this.boundary) return;
    for (const region of additions) {
      let box = this.math.ringBox(region.outer);
      const sources = [region], selected = new Set<number>();
      // 依赖取完整盒闭包，原孔和原新增来源始终保留，不重复 Union 上轮舍入产物。
      let grew = true;
      while (grew) {
        grew = false;
        this.groups.forEach((group, i) => {
          if (!selected.has(i) && this.overlap(box, group.box)) {
            selected.add(i); box = this.merge(box, group.box); sources.push(...group.sources); grew = true;
          }
        });
      }
      if (!this.interior(box)) { this.boundary = true; return; }
      const value = this.clip.run("union", sources); this.unions++;
      for (const i of [...selected].sort((a, b) => b - a)) this.groups.splice(i, 1);
      this.groups.push({ sources, box, value });
    }
  }
  /** 内孔并集中的孔是独立正铜岛；触边时不组装局部材料，完整原配方求差。 */
  material(): CurveSet {
    if (this.boundary) return this.clip.run("difference", [this.source], this.full);
    const holes = this.groups.flatMap(g => g.value.map(r => r.outer));
    const islands = this.groups.flatMap(g => g.value.flatMap(r => r.holes.map(outer => ({
      outer: this.math.reverseRing(outer), holes: [],
    }))));
    return [{ outer: this.source.outer, holes }, ...islands];
  }
}
