import { CurveMath } from "./curveMath";
import type { CurveBox, CurveSet } from "./curveTypes";

/** 命令内完整有向环快照；新增、删除和改动环的闭界覆盖全部变化内域。 */
export class MaterialChanges {
  private previous = new Map<string, CurveBox>();
  private unknown = true;
  private readonly math = new CurveMath();
  /** 比较实际完成的材料，不从障碍框猜测最小铜宽操作的影响；未知曲线回退全量。 */
  update(material: CurveSet): CurveBox[] | undefined {
    const next = new Map<string, CurveBox>();
    let bytes = 0;
    for (const region of material) for (const ring of [region.outer, ...region.holes]) {
      if (!ring.length || ring.some(e => e.center || ![e.a.x, e.a.y, e.b.x, e.b.y].every(Number.isSafeInteger))) {
        this.previous.clear(); this.unknown = true; return undefined;
      }
      const key = JSON.stringify(ring.map(e => [e.a.x, e.a.y, e.b.x, e.b.y]));
      bytes += key.length * 2;
      // 不用摘要代替完整身份；超预算或重复环不能证明未变化。
      if (bytes > 32 * 1024 * 1024 || next.has(key)) { this.previous.clear(); this.unknown = true; return undefined; }
      next.set(key, this.math.ringBox(ring));
    }
    const changed: CurveBox[] = [];
    for (const [key, box] of next) if (!this.previous.has(key)) changed.push(box);
    for (const [key, box] of this.previous) if (!next.has(key)) changed.push(box);
    this.previous = next;
    const unknown = this.unknown;
    this.unknown = false;
    return unknown ? undefined : changed;
  }
}
