import type { AltiumPt } from "./types.js";
import { mmToStore } from "./layers.js";

type Point = { x: number; y: number };

const dbu = (point: AltiumPt): Point => ({ x: mmToStore(point.xMm), y: mmToStore(point.yMm) });
const distance2 = (a: Point, b: Point) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2;
const side = (a: Point, b: Point, c: Point) => {
  const value = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
  return value > 0 ? 1 : value < 0 ? -1 : 0;
};

/** 仅去除重复点。固定铜需保留原始边序，以便按绕向还原岛和孔。 */
export function compactAltiumRing(source: AltiumPt[]): AltiumPt[] {
  // 弧参数属于到达顶点，重排顶点会破坏其合同；V5 对混合弧同样保持原样。
  if (source.length < 2 || source.some(point => point.isArc)) return source;
  // 只折叠已经量化到同一 DBU 的重复点；纳米级合法小孔仍须保留。
  // 长对角 X 的修复不依赖 V5 针对特定坏板使用的 15 µm 启发式阈值。
  const points = source.filter((point, index) => !index || distance2(dbu(source[index - 1]!), dbu(point)) > 0);
  if (points.length > 1 && distance2(dbu(points[0]!), dbu(points.at(-1)!)) === 0) points.pop();
  return points;
}

/** V5 AltiumRingClean 的直线环子集：合并近重点并解开导入器错连的长对角 X。 */
export function cleanAltiumRing(source: AltiumPt[], preserveArea = false): AltiumPt[] {
  let points = compactAltiumRing(source);
  if (points.length < 4 || points.some(point => point.isArc)) return points;

  const crosses = (p: Point[], i: number, j: number) => {
    const n = p.length;
    if (n < 4 || i === j || (i + 1) % n === j || (j + 1) % n === i) return false;
    const a = p[i]!, b = p[(i + 1) % n]!, c = p[j]!, d = p[(j + 1) % n]!;
    if (Math.max(a.x, b.x) < Math.min(c.x, d.x) || Math.max(c.x, d.x) < Math.min(a.x, b.x) ||
        Math.max(a.y, b.y) < Math.min(c.y, d.y) || Math.max(c.y, d.y) < Math.min(a.y, b.y)) return false;
    return side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0;
  };
  const firstCrossing = (p: Point[]): [number, number] | undefined => {
    const edges = p.map((a, index) => {
      const b = p[(index + 1) % p.length]!;
      return { index, minX: Math.min(a.x, b.x), maxX: Math.max(a.x, b.x),
        minY: Math.min(a.y, b.y), maxY: Math.max(a.y, b.y) };
    }).sort((a, b) => a.minX - b.minX || a.index - b.index);
    let best: [number, number] | undefined;
    for (let left = 0; left < edges.length; left++) {
      const a = edges[left]!;
      for (let right = left + 1; right < edges.length; right++) {
        const b = edges[right]!;
        if (b.minX > a.maxX) break;
        if (b.minY > a.maxY || a.minY > b.maxY) continue;
        const i = Math.min(a.index, b.index), j = Math.max(a.index, b.index);
        if (best && (i > best[0] || i === best[0] && j >= best[1])) continue;
        if (crosses(p, i, j)) best = [i, j];
      }
    }
    return best;
  };
  const simple = (ring: AltiumPt[]) => {
    return !firstCrossing(ring.map(dbu));
  };
  const area = (ring: AltiumPt[]) => ring.map(dbu).reduce((sum, a, index, all) => {
    const b = all[(index + 1) % all.length]!;
    return sum + a.x * b.y - b.x * a.y;
  }, 0) / 2;
  const remove = (ring: AltiumPt[], index: number) => ring.filter((_, i) => i !== index);

  // 与 V5 dropShortX 一致：先尝试删除交叉边端点；若无法成为简单环，反转两边间的开链。
  while (points.length >= 4) {
    const p = points.map(dbu);
    const pair = firstCrossing(p);
    if (!pair) break;
    const [first, second] = pair, n = points.length;
    const length = (index: number) => distance2(p[index]!, p[(index + 1) % n]!);
    const edges = length(first) <= length(second) ? [first, second] : [second, first];
    let repaired: AltiumPt[] | undefined;
    for (const edge of edges) for (const candidate of [(edge + 1) % n, edge]) {
      const trial = remove(points, candidate);
      if (trial.length >= 3 && simple(trial)) { repaired = trial; break; }
    }
    if (preserveArea && repaired) {
      // 删点改变的面积不能超过沿轮廓移动一个 DBU 的误差预算。
      // 超出时交还原始边序，由固定铜写入器按非零绕数拆分，不再猜测接缝。
      const perimeter = p.reduce((sum, a, i) => sum + Math.sqrt(distance2(a, p[(i + 1) % n]!)), 0);
      if (Math.abs(area(repaired) - area(points)) > perimeter) return compactAltiumRing(source);
    }
    if (!repaired) {
      const candidates: AltiumPt[][] = [];
      const direct = [...points];
      direct.splice(first + 1, second - first, ...direct.slice(first + 1, second + 1).reverse());
      if (simple(direct) && Math.abs(area(direct)) >= 1) candidates.push(direct);
      const rotated = [...points.slice(second), ...points.slice(0, second)];
      const other = (first - second + n) % n;
      if (other > 0) {
        rotated.splice(1, other, ...rotated.slice(1, other + 1).reverse());
        const shift = (n - second) % n;
        const back = [...rotated.slice(shift), ...rotated.slice(0, shift)];
        if (simple(back) && Math.abs(area(back)) >= 1) candidates.push(back);
      }
      repaired = candidates.sort((a, b) => Math.abs(area(b)) - Math.abs(area(a)))[0];
      if (repaired && area(repaired) < 0) repaired.reverse();
    }
    if (!repaired) break;
    points = repaired;
  }
  return points;
}
