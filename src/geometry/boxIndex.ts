import type { CurveBox } from "./curveTypes";

type Node = { box: CurveBox; indexes?: number[]; left?: Node; right?: Node };

/** 只排除严格分离的闭界；查询结果保持来源顺序，不代替几何判定。 */
export class BoxIndex {
  private root?: Node;
  constructor(private readonly boxes: CurveBox[]) {
    if (boxes.length) this.root = this.build(boxes.map((_, index) => index));
  }
  private overlap(a: CurveBox, b: CurveBox) {
    return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
  }
  private build(indexes: number[]): Node {
    const box = indexes.reduce((out, index) => {
      const b = this.boxes[index];
      return { minX: Math.min(out.minX, b.minX), minY: Math.min(out.minY, b.minY),
        maxX: Math.max(out.maxX, b.maxX), maxY: Math.max(out.maxY, b.maxY) };
    }, { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity });
    if (indexes.length <= 8) return { box, indexes };
    const x = box.maxX - box.minX >= box.maxY - box.minY;
    indexes.sort((a, b) => {
      const p = this.boxes[a], q = this.boxes[b];
      return (x ? p.minX + p.maxX - q.minX - q.maxX : p.minY + p.maxY - q.minY - q.maxY) || a - b;
    });
    const middle = Math.floor(indexes.length / 2);
    return { box, left: this.build(indexes.slice(0, middle)), right: this.build(indexes.slice(middle)) };
  }
  query(box: CurveBox): number[] {
    const result: number[] = [], pending = this.root ? [this.root] : [];
    while (pending.length) {
      const node = pending.pop()!;
      if (!this.overlap(node.box, box)) continue;
      if (node.indexes) result.push(...node.indexes.filter(index => this.overlap(this.boxes[index], box)));
      else { if (node.left) pending.push(node.left); if (node.right) pending.push(node.right); }
    }
    return result.sort((a, b) => a - b);
  }
}
