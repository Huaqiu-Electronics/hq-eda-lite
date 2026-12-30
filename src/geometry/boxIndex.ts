import type { CurveBox } from "./curveTypes";

type Node = { box: CurveBox; indexes?: number[]; left?: Node; right?: Node };

/** 只排除严格分离的闭界；查询结果保持来源顺序，不代替几何判定。 */
export class BoxIndex {
  private root?: Node;
  constructor(private readonly boxes: CurveBox[]) {
    if (!boxes.length) return;
    const ids = boxes.map((_, index) => index);
    if (ids.length < 256) this.root = this.build(ids);
    else {
      // 两轴各排序一次。递归时按较宽轴的中位切分，另一轴稳定分配到两侧。
      const x = ids.slice().sort((a, b) => boxes[a].minX + boxes[a].maxX - boxes[b].minX - boxes[b].maxX || a - b);
      const y = ids.sort((a, b) => boxes[a].minY + boxes[a].maxY - boxes[b].minY - boxes[b].maxY || a - b);
      this.root = this.build(x, y, new Uint8Array(boxes.length));
    }
  }
  private overlap(a: CurveBox, b: CurveBox) {
    return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
  }
  private build(indexes: number[], byY?: number[], side?: Uint8Array): Node {
    const box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    for (const index of indexes) {
      const b = this.boxes[index];
      box.minX = Math.min(box.minX, b.minX); box.minY = Math.min(box.minY, b.minY);
      box.maxX = Math.max(box.maxX, b.maxX); box.maxY = Math.max(box.maxY, b.maxY);
    }
    if (indexes.length <= 8) return { box, indexes };
    const x = box.maxX - box.minX >= box.maxY - box.minY;
    const middle = Math.floor(indexes.length / 2);
    if (byY && side) {
      const main = x ? indexes : byY;
      for (let i = 0; i < main.length; i++) side[main[i]] = i < middle ? 0 : 1;
      const left: number[] = [], right: number[] = [];
      for (const id of x ? byY : indexes) (side[id] ? right : left).push(id);
      const split = (a: number[], b: number[]) => x ? this.build(a, b, side) : this.build(b, a, side);
      return { box, left: split(main.slice(0, middle), left), right: split(main.slice(middle), right) };
    }
    indexes.sort((a, b) => {
      const p = this.boxes[a], q = this.boxes[b];
      return (x ? p.minX + p.maxX - q.minX - q.maxX : p.minY + p.maxY - q.minY - q.maxY) || a - b;
    });
    return { box, left: this.build(indexes.slice(0, middle)), right: this.build(indexes.slice(middle)) };
  }
  query(box: CurveBox): number[] {
    const result: number[] = [], pending = this.root ? [this.root] : [];
    while (pending.length) {
      const node = pending.pop()!;
      if (!this.overlap(node.box, box)) continue;
      if (node.indexes) {
        for (const index of node.indexes) if (this.overlap(this.boxes[index], box)) result.push(index);
      }
      else { if (node.left) pending.push(node.left); if (node.right) pending.push(node.right); }
    }
    return result.length > 1 ? result.sort((a, b) => a - b) : result;
  }
}
