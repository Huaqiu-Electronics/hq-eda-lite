/** KiCad Fracture 使用整数纳米坐标，外环和孔须已完成布尔成面且绕向相反。 */
export type IPt = { x: number; y: number };
type Edge = { a: IPt; b: IPt; next: number };

/** 最左点取源顺序中的第一个。相同最小 X 的孔按整个孔的最小 Y 排序。 */
function holeInfo(points: IPt[]) {
  let left = 0;
  let minY = points[0].y;
  for (let i = 1; i < points.length; i++) {
    if (points[i].x < points[left].x) left = i;
    minY = Math.min(minY, points[i].y);
  }
  return { points, left, x: points[left].x, minY };
}

/** 对齐 KiCad rescale，分子乘积可能超出 JS 安全整数范围，半单位向远离零方向舍入。 */
function crossingX(a: IPt, b: IPt, y: number): number {
  if (a.y === b.y) return Math.max(a.x, b.x);
  const product = BigInt(b.x - a.x) * BigInt(y - a.y);
  const divisor = BigInt(b.y - a.y);
  const bias = (product < 0n) !== (divisor < 0n) ? -divisor / 2n : divisor / 2n;
  return a.x + Number((product + bias) / divisor);
}

/** 以数组索引串联闭环，插入切口时保留原边的搜索顺序。 */
function addRing(edges: Edge[], points: IPt[]): number {
  const first = edges.length;
  for (let i = 0; i < points.length; i++) {
    const next = (i + 1) % points.length;
    edges.push({ a: points[i], b: points[next], next: first + next });
  }
  return first;
}

/** 按 KiCad processHole 从孔向左作水平射线。仅已接入的边能作为下一条桥的落点。 */
export function fractureIsland(outer: IPt[], holes: IPt[][]): IPt[] | null {
  if (!holes.length) return outer.slice();
  const edges: Edge[] = [];
  addRing(edges, outer);
  const ordered = holes.map(holeInfo).sort((a, b) => a.x - b.x || a.minY - b.minY);
  for (const { points, left } of ordered) {
    const start = points[left];
    let hit: Edge | undefined;
    let hitX = -Infinity;
    for (const edge of edges) {
      const { a, b } = edge;
      if (start.y < Math.min(a.y, b.y) || start.y > Math.max(a.y, b.y)) continue;
      const x = crossingX(a, b, start.y);
      if (x <= start.x && x > hitX) {
        hit = edge;
        hitX = x;
      }
    }
    if (!hit) return null;

    // 切开命中边，沿孔走一周后原路返回。往返段对有向面积的贡献相互抵消。
    const cut = { x: hitX, y: start.y };
    const first = addRing(edges, points);
    const bridge = edges.length;
    edges.push({ a: cut, b: start, next: first + left });
    edges.push({ a: start, b: cut, next: bridge + 2 });
    edges.push({ a: cut, b: hit.b, next: hit.next });
    hit.b = cut;
    hit.next = bridge;
    edges[first + (left + points.length - 1) % points.length].next = bridge + 1;
  }

  // 射线正好命中端点时省去零长度边，保留非相邻的重访点。
  const ring: IPt[] = [];
  let index = 0;
  do {
    const { a, b, next } = edges[index];
    if (a.x !== b.x || a.y !== b.y) ring.push(a);
    index = next;
  } while (index !== 0);
  return ring;
}
