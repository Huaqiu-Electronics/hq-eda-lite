/**
 * KiCad SHAPE_POLY_SET::Fracture 同形构造：外环 + 孔 → 单个弱简单环（每孔一条零宽往返桥）。
 * 桥取「孔最左点 → 与全部环边无冲突、位于铜内、距离最近的环顶点」，只是拓扑构造，
 * 不改变面积；输出可被 fillRings.decodeFillRings 精确还原（反向同端点边配对）。
 * 坐标为 DBU 整数；叉积先用 double，近零时回退 BigInt，保证符号精确。
 */
export type IPt = { x: number; y: number };

/** sign((b-o) × (c-o))，|值|足够大时直接用 double。 */
function crossSign(o: IPt, a: IPt, b: IPt): number {
  const ax = a.x - o.x, ay = a.y - o.y, bx = b.x - o.x, by = b.y - o.y;
  const v = ax * by - ay * bx;
  if (v > 1e5) return 1;
  if (v < -1e5) return -1;
  const e = BigInt(ax) * BigInt(by) - BigInt(ay) * BigInt(bx);
  return e > 0n ? 1 : e < 0n ? -1 : 0;
}

/** sign(a*b - c*d)，整数输入。 */
function cmpProd(a: number, b: number, c: number, d: number): number {
  const v = a * b - c * d;
  if (v > 1e5) return 1;
  if (v < -1e5) return -1;
  const e = BigInt(a) * BigInt(b) - BigInt(c) * BigInt(d);
  return e > 0n ? 1 : e < 0n ? -1 : 0;
}

const same = (a: IPt, b: IPt) => a.x === b.x && a.y === b.y;
const onSeg = (a: IPt, b: IPt, p: IPt) =>
  Math.min(a.x, b.x) <= p.x && p.x <= Math.max(a.x, b.x) &&
  Math.min(a.y, b.y) <= p.y && p.y <= Math.max(a.y, b.y);

/** 闭合线段 PQ 与 AB 是否有任何公共点。 */
function touches(p: IPt, q: IPt, a: IPt, b: IPt): boolean {
  if (Math.max(p.x, q.x) < Math.min(a.x, b.x) || Math.max(a.x, b.x) < Math.min(p.x, q.x)) return false;
  if (Math.max(p.y, q.y) < Math.min(a.y, b.y) || Math.max(a.y, b.y) < Math.min(p.y, q.y)) return false;
  const d1 = crossSign(p, q, a), d2 = crossSign(p, q, b);
  const d3 = crossSign(a, b, p), d4 = crossSign(a, b, q);
  if (d1 * d2 < 0 && d3 * d4 < 0) return true;
  if (d1 === 0 && onSeg(p, q, a)) return true;
  if (d2 === 0 && onSeg(p, q, b)) return true;
  if (d3 === 0 && onSeg(a, b, p)) return true;
  if (d4 === 0 && onSeg(a, b, q)) return true;
  return false;
}

/** 桥线 PQ 与边 AB 冲突；仅允许在 PQ 端点与一条边端点相接且不共线。 */
function bridgeBlocked(p: IPt, q: IPt, a: IPt, b: IPt): boolean {
  if (!touches(p, q, a, b)) return false;
  for (const e of [p, q]) {
    const aHit = same(a, e), bHit = same(b, e);
    if (aHit === bHit) continue;
    return crossSign(p, q, aHit ? b : a) === 0;
  }
  return true;
}

/** 奇偶点包含；点取 2 倍坐标 (mx2,my2)，调用者保证不在边界上。 */
function insideRing(ring: IPt[], mx2: number, my2: number): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const ay = ring[j].y * 2, by = ring[i].y * 2;
    if (ay > my2 === by > my2) continue;
    const ax = ring[j].x * 2, bx = ring[i].x * 2;
    const s = cmpProd(mx2 - ax, by - ay, my2 - ay, bx - ax);
    if (by - ay > 0 ? s < 0 : s > 0) inside = !inside;
  }
  return inside;
}

function leftmost(h: IPt[]): number {
  let best = 0;
  for (let i = 1; i < h.length; i++)
    if (h[i].x < h[best].x || (h[i].x === h[best].x && h[i].y < h[best].y)) best = i;
  return best;
}

/** 按键值弹出最小下标的二叉堆（建堆 O(N)，每次弹出 O(log N)）。 */
class MinIdxHeap {
  private a: number[];
  constructor(private key: number[]) {
    this.a = key.map((_, i) => i);
    for (let i = (this.a.length >> 1) - 1; i >= 0; i--) this.down(i);
  }
  private down(i: number) {
    const a = this.a, k = this.key, n = a.length;
    for (;;) {
      let m = i;
      const l = 2 * i + 1, r = l + 1;
      if (l < n && k[a[l]] < k[a[m]]) m = l;
      if (r < n && k[a[r]] < k[a[m]]) m = r;
      if (m === i) return;
      [a[i], a[m]] = [a[m], a[i]];
      i = m;
    }
  }
  /** 弹出最小键下标；空时返回 -1。 */
  pop(): number {
    const a = this.a;
    if (!a.length) return -1;
    const top = a[0];
    const last = a.pop()!;
    if (a.length) {
      a[0] = last;
      this.down(0);
    }
    return top;
  }
}

/** 外环须为正向、孔反向（由调用者保证）；无法桥接时返回 null。 */
export function fractureIsland(outer: IPt[], holes: IPt[][]): IPt[] | null {
  let ring = outer.slice();
  const order = holes.map((_, i) => i).sort((a, b) => holes[a][leftmost(holes[a])].x - holes[b][leftmost(holes[b])].x);
  const done = new Array(holes.length).fill(false);
  for (const hi of order) {
    const hole = holes[hi];
    const j = leftmost(hole);
    const hv = hole[j];
    // 按距离逐个取候选：先算距离再用小根堆，避免对大外环整体排序。
    const dist = ring.map((p) => (p.x - hv.x) ** 2 + (p.y - hv.y) ** 2);
    const heap = new MinIdxHeap(dist);
    let found = -1;
    for (let ci = heap.pop(); ci >= 0; ci = heap.pop()) {
      const rv = ring[ci];
      if (same(rv, hv)) continue;
      let ok = true;
      const test = (poly: IPt[]) => {
        for (let i = 0, k = poly.length - 1; ok && i < poly.length; k = i++)
          if (bridgeBlocked(hv, rv, poly[k], poly[i])) ok = false;
      };
      test(ring);
      test(hole);
      for (let o = 0; ok && o < holes.length; o++) if (o !== hi && !done[o]) test(holes[o]);
      if (!ok) continue;
      const mx2 = hv.x + rv.x, my2 = hv.y + rv.y;
      if (!insideRing(ring, mx2, my2) || insideRing(hole, mx2, my2)) continue;
      let inOther = false;
      for (let o = 0; o < holes.length && !inOther; o++)
        if (o !== hi && !done[o]) inOther = insideRing(holes[o], mx2, my2);
      if (inOther) continue;
      found = ci;
      break;
    }
    if (found < 0) return null;
    const merged: IPt[] = [];
    for (let i = 0; i <= found; i++) merged.push(ring[i]);
    for (let k = 0; k < hole.length; k++) merged.push(hole[(j + k) % hole.length]);
    merged.push(hole[j]);
    merged.push(ring[found]);
    for (let i = found + 1; i < ring.length; i++) merged.push(ring[i]);
    ring = merged;
    done[hi] = true;
  }
  return ring;
}
