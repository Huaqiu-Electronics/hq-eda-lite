/**
 * Port of V5 KicadFillRings + KicadEdgeNode + KicadRingCheck.
 * Exact reverse-edge bridge decode → outer + holes; no remesh / fill rules.
 * DBU = mm×1e6; cross products use BigInt.
 */
import type { KicadPt } from "./types";
import { mmToStore } from "./layers";

export type FillRingIsland = { outer: KicadPt[]; holes: KicadPt[][] };

type Pt = { x: bigint; y: bigint };
type Edge = { start: Pt; end: Pt; kind: "line" | "arc" };

const LIM = 1000000000n;

const dbuPt = (p: KicadPt): Pt => ({
  x: BigInt(mmToStore(p.xMm)),
  y: BigInt(mmToStore(p.yMm)),
});
const toMm = (p: Pt): KicadPt => ({ xMm: Number(p.x) / 1e6, yMm: Number(p.y) / 1e6 });
const eq = (a: Pt, b: Pt) => a.x === b.x && a.y === b.y;

function ptsToEdges(pts: KicadPt[]): Edge[] {
  if (pts.length < 3) return [];
  let size = pts.length;
  if (eq(dbuPt(pts[0]), dbuPt(pts[size - 1]))) size -= 1;
  if (size < 3) return [];
  const edges: Edge[] = [];
  for (let i = 0; i < size; i++) {
    const incoming = pts[i + 1 < pts.length ? i + 1 : 0];
    edges.push({
      start: dbuPt(pts[i]),
      end: dbuPt(pts[(i + 1) % size]),
      kind: incoming.isArc ? "arc" : "line",
    });
  }
  return edges;
}

function edgeNode(edges: Edge[]): Edge[] | null {
  for (const e of edges) if (e.kind !== "line") return edges;
  const byX = new Map<bigint, Pt[]>();
  for (const e of edges) {
    const p = e.start;
    if (p.x < -LIM || p.x > LIM || p.y < -LIM || p.y > LIM) return null;
    const list = byX.get(p.x) ?? [];
    list.push(p);
    byX.set(p.x, list);
  }
  for (const list of byX.values()) {
    list.sort((a, b) => (a.y < b.y ? -1 : a.y > b.y ? 1 : 0));
    const uniq: Pt[] = [];
    for (const p of list) if (!uniq.length || !eq(uniq[uniq.length - 1], p)) uniq.push(p);
    list.length = 0;
    list.push(...uniq);
  }
  const xs = [...byX.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const output: Edge[] = [];
  for (const edge of edges) {
    const a = edge.start;
    const b = edge.end;
    const cuts: Pt[] = [a, b];
    const minX = a.x < b.x ? a.x : b.x;
    const maxX = a.x > b.x ? a.x : b.x;
    const minY = a.y < b.y ? a.y : b.y;
    const maxY = a.y > b.y ? a.y : b.y;
    for (const x of xs) {
      if (x < minX) continue;
      if (x > maxX) break;
      for (const p of byX.get(x)!) {
        if (p.y < minY || p.y > maxY) continue;
        if ((b.x - a.x) * (p.y - a.y) === (b.y - a.y) * (p.x - a.x)) cuts.push(p);
      }
    }
    cuts.sort((p, q) => {
      if (a.x !== b.x) return a.x < b.x ? (p.x < q.x ? -1 : p.x > q.x ? 1 : 0) : p.x > q.x ? -1 : p.x < q.x ? 1 : 0;
      return a.y < b.y ? (p.y < q.y ? -1 : p.y > q.y ? 1 : 0) : p.y > q.y ? -1 : p.y < q.y ? 1 : 0;
    });
    const uniq: Pt[] = [];
    for (const p of cuts) if (!uniq.length || !eq(uniq[uniq.length - 1], p)) uniq.push(p);
    for (let i = 1; i < uniq.length; i++) output.push({ ...edge, start: uniq[i - 1], end: uniq[i] });
  }
  return output;
}

function pairMates(edges: Edge[]): number[] | null {
  const directed = new Map<string, number>();
  const mates = edges.map(() => -1);
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    if (e.kind !== "line") continue;
    const key = `${e.start.x},${e.start.y},${e.end.x},${e.end.y}`;
    if (directed.has(key)) return null;
    directed.set(key, i);
  }
  for (const [key, i] of directed) {
    const [x1, y1, x2, y2] = key.split(",").map(BigInt);
    const j = directed.get(`${x2},${y2},${x1},${y1}`);
    if (j !== undefined) mates[i] = j;
  }
  return mates;
}

// 两倍有向面积保留半格平方的三角面。非零性和方向都在整数域判定。
function area2(ring: Pt[]): bigint {
  if (!ring.length) return 0n;
  const o = ring[0];
  let sum = 0n;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    sum += (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  }
  return sum;
}

// 边界返回 -1，严格内部为 1，外部为 0。共点两环不能由这个共点确定归属。
function inside(ring: Pt[], point: Pt): number {
  let parity = false;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    const cross = (b.x - a.x) * (point.y - a.y) - (b.y - a.y) * (point.x - a.x);
    if (
      cross === 0n &&
      point.x >= (a.x < b.x ? a.x : b.x) &&
      point.x <= (a.x > b.x ? a.x : b.x) &&
      point.y >= (a.y < b.y ? a.y : b.y) &&
      point.y <= (a.y > b.y ? a.y : b.y)
    )
      return -1;
    if (a.y > point.y === b.y > point.y) continue;
    if (cross > 0n === b.y > a.y) parity = !parity;
  }
  return parity ? 1 : 0;
}

function walk(edges: Edge[], mates: number[]): Pt[][] | null {
  const n = edges.length;
  const visited = new Array(n).fill(false);
  const rings: Pt[][] = [];
  for (let first = 0; first < n; first++) {
    if (mates[first] >= 0 || visited[first]) continue;
    const ring: Pt[] = [];
    let current = first;
    do {
      if (visited[current] || mates[current] >= 0) return null;
      visited[current] = true;
      ring.push(edges[current].start);
      let next = (current + 1) % n;
      let hops = 0;
      while (mates[next] >= 0 && ++hops <= n) next = (mates[next] + 1) % n;
      if (hops > n || !eq(edges[current].end, edges[next].start)) return null;
      current = next;
    } while (current !== first);
    if (ring.length < 3 || area2(ring) === 0n) return null;
    rings.push(ring);
  }
  return rings.length ? rings : null;
}

function splitTouch(ringEdges: Edge[]): Pt[][] | null {
  const seen = new Map<string, number>();
  const path: Edge[] = [];
  const rings: Pt[][] = [];
  const key = (p: Pt) => `${p.x},${p.y}`;
  for (const edge of ringEdges) {
    seen.set(key(edge.start), path.length);
    path.push(edge);
    const found = seen.get(key(edge.end));
    if (found === undefined) continue;
    const pts: Pt[] = [];
    for (let i = found; i < path.length; i++) {
      pts.push(path[i].start);
      seen.delete(key(path[i].start));
    }
    if (pts.length < 3 || area2(pts) === 0n) return null;
    rings.push(pts);
    path.length = found;
  }
  return path.length ? null : rings;
}

function side(a: Pt, b: Pt, p: Pt): number {
  const cross = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
  return cross > 0n ? 1 : cross < 0n ? -1 : 0;
}

// 只证明包围盒的内部不相交，允许两盒共边或共点。返回 false 时仍可能互斥。
function bboxSeparate(a: Pt[], b: Pt[]): boolean {
  if (!a.length || !b.length) return false;
  let loX = a[0].x, hiX = a[0].x, loY = a[0].y, hiY = a[0].y;
  for (const p of a) {
    if (p.x < loX) loX = p.x;
    if (p.x > hiX) hiX = p.x;
    if (p.y < loY) loY = p.y;
    if (p.y > hiY) hiY = p.y;
  }
  let oLoX = b[0].x, oHiX = b[0].x, oLoY = b[0].y, oHiY = b[0].y;
  for (const p of b) {
    if (p.x < oLoX) oLoX = p.x;
    if (p.x > oHiX) oHiX = p.x;
    if (p.y < oLoY) oLoY = p.y;
    if (p.y > oHiY) oHiY = p.y;
  }
  return hiX <= oLoX || oHiX <= loX || hiY <= oLoY || oHiY <= loY;
}

function pointTouch(a0: Pt, a1: Pt, b0: Pt, b1: Pt): boolean {
  const atStart = eq(a0, b0) || eq(a0, b1);
  const atEnd = eq(a1, b0) || eq(a1, b1);
  if (atStart === atEnd) return false;
  const p = atStart ? a0 : a1;
  const u = atStart ? a1 : a0;
  const v = eq(p, b0) ? b1 : b0;
  if (side(p, u, v) !== 0) return true;
  return (u.x - p.x) * (v.x - p.x) + (u.y - p.y) * (v.y - p.y) < 0n;
}

function edgesTouch(a0: Pt, a1: Pt, b0: Pt, b1: Pt): boolean {
  const u = side(a0, a1, b0), v = side(a0, a1, b1);
  const x = side(b0, b1, a0), y = side(b0, b1, a1);
  return (u === 0 || v === 0 || u !== v) && (x === 0 || y === 0 || x !== y);
}

function ringCheck(rings: Pt[][]): boolean {
  type E = { a: Pt; b: Pt; ring: number; minX: bigint };
  const edges: E[] = [];
  for (let r = 0; r < rings.length; r++) {
    const ring = rings[r];
    for (const p of ring) if (p.x < -LIM || p.x > LIM || p.y < -LIM || p.y > LIM) return false;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i], b = ring[(i + 1) % ring.length];
      edges.push({ a, b, ring: r, minX: a.x < b.x ? a.x : b.x });
    }
  }
  edges.sort((p, q) => (p.minX < q.minX ? -1 : p.minX > q.minX ? 1 : 0));
  for (let i = 0; i < edges.length; i++) {
    const a = edges[i];
    const aMaxX = a.a.x > a.b.x ? a.a.x : a.b.x;
    for (let j = i + 1; j < edges.length; j++) {
      const b = edges[j];
      if ((b.a.x < b.b.x ? b.a.x : b.b.x) > aMaxX) break;
      if (a.ring === b.ring) continue;
      const aMaxY = a.a.y > a.b.y ? a.a.y : a.b.y;
      const aMinY = a.a.y < a.b.y ? a.a.y : a.b.y;
      const bMaxY = b.a.y > b.b.y ? b.a.y : b.b.y;
      const bMinY = b.a.y < b.b.y ? b.a.y : b.b.y;
      if (aMaxY < bMinY || bMaxY < aMinY) continue;
      if (!edgesTouch(a.a, a.b, b.a, b.b)) continue;
      if (pointTouch(a.a, a.b, b.a, b.b) && bboxSeparate(rings[a.ring], rings[b.ring])) continue;
      return false;
    }
  }
  return true;
}

function assemble(rings: Pt[][]): FillRingIsland[] | null {
  const areas = rings.map((r) => area2(r));
  const parents = rings.map(() => -1);
  for (let i = 0; i < rings.length; i++) {
    for (let j = 0; j < rings.length; j++) {
      const aj = areas[j] < 0n ? -areas[j] : areas[j];
      const ai = areas[i] < 0n ? -areas[i] : areas[i];
      if (aj <= ai) continue;
      if (parents[i] >= 0) {
        const ap = areas[parents[i]];
        const apAbs = ap < 0n ? -ap : ap;
        if (aj >= apAbs) continue;
      }
      let relation = -1;
      for (const point of rings[i]) {
        relation = inside(rings[j], point);
        if (relation !== -1) break;
      }
      if (relation === -1) return null;
      if (relation === 1) parents[i] = j;
    }
  }
  const depth = rings.map(() => 0);
  const outputIdx = rings.map(() => -1);
  const islands: FillRingIsland[] = [];
  for (let i = 0; i < rings.length; i++) {
    for (let p = parents[i]; p >= 0; p = parents[p]) depth[i]++;
    if (parents[i] >= 0 && areas[i] > 0n === areas[parents[i]] > 0n) return null;
    if (depth[i] % 2 === 0) {
      outputIdx[i] = islands.length;
      islands.push({ outer: rings[i].map(toMm), holes: [] });
    }
  }
  for (let i = 0; i < rings.length; i++) {
    if (depth[i] % 2 === 0) continue;
    islands[outputIdx[parents[i]]].holes.push(rings[i].map(toMm));
  }
  return islands;
}

/** Decode one filled_polygon into outer(+holes). null = format failure. */
export function decodeFillRings(pts: KicadPt[]): FillRingIsland[] | null {
  const source = ptsToEdges(pts);
  if (source.length < 3) return null;
  for (let i = 0; i < source.length; i++) {
    const e = source[i];
    const next = source[(i + 1) % source.length];
    if (!eq(e.end, next.start)) return null;
    if (e.kind === "line" && eq(e.start, e.end)) return null;
  }
  const noded = edgeNode(source);
  if (!noded) return null;
  const mates = pairMates(noded);
  if (!mates) return null;
  let bridge = false;
  for (const m of mates) if (m >= 0) bridge = true;
  if (!bridge && noded.length === source.length) {
    const seen = new Set<string>();
    let repeated = false;
    for (const e of noded) {
      const k = `${e.start.x},${e.start.y}`;
      if (seen.has(k)) repeated = true;
      else seen.add(k);
    }
    if (!repeated) return [{ outer: pts, holes: [] }];
  }
  for (const e of noded) {
    if (e.start.x < -LIM || e.start.x > LIM || e.start.y < -LIM || e.start.y > LIM) return null;
    if (e.kind !== "line") return null;
  }
  let walks: Edge[][];
  if (bridge) {
    const walked = walk(noded, mates);
    if (!walked) return null;
    walks = walked.map((ringPts) => {
      const es: Edge[] = [];
      for (let i = 0; i < ringPts.length; i++) {
        es.push({ start: ringPts[i], end: ringPts[(i + 1) % ringPts.length], kind: "line" });
      }
      return es;
    });
  } else {
    walks = [noded];
  }
  const rings: Pt[][] = [];
  for (const wEdges of walks) {
    const parts = splitTouch(wEdges);
    if (!parts) return null;
    rings.push(...parts);
  }
  if (!ringCheck(rings)) return null;
  return assemble(rings);
}

/**
 * 把一组 Clipper2 输出环（外环 Area>0，孔 Area<0）按包含关系装配为 外环+孔。
 * 与 decodeFillRings 共用同一 assemble；坐标先取整到 DBU，再回 mm。
 */
export function assembleRingsMm(rings: KicadPt[][]): FillRingIsland[] | null {
  const pts = rings.map((r) => r.map(dbuPt)).filter((r) => r.length >= 3 && area2(r) !== 0n);
  if (!pts.length) return [];
  return assemble(pts);
}

/** 只处理制造 BASE 的直线布尔结果。ACTUAL 的往返桥和热连接保持原有段序。 */
export function assembleBaseRingsMm(paths: KicadPt[][]): FillRingIsland[] | null {
  const rings: Pt[][] = [];
  for (const path of paths) {
    // 同一点出入多次时拆出完整的有向闭环。相反绕向的子环可能是与外环共点的内孔。
    const parts = splitTouch(ptsToEdges(path));
    if (!parts?.length) return null;
    rings.push(...parts);
  }
  // 在完整集合中按严格包含和相对绕向恢复归属，顶点位于边界时使用下一非边界点。
  return assemble(rings);
}

/**
 * 单一真交点把闭路径分成两条闭链。若两链内部不相交，各自的绕数绝对值为 1。
 * 宿主 Clipper 只合并相同顶点，WASM 还会丢弃含一格短边的三角形。
 * 在 DBU 上直接分离这两个面，其余拓扑仍交给完整的非零布尔。
 */
export function splitCrossedBase(path: KicadPt[]): FillRingIsland[] | null {
  const pts = path.map(dbuPt), n = pts.length;
  // 仅对投影有交集的边求交，保留原边索引以便按输入方向切开两个回路。
  const edges = pts.map((a, index) => {
    const b = pts[(index + 1) % n];
    return { a, b, index, lo: a.x < b.x ? a.x : b.x, hi: a.x > b.x ? a.x : b.x,
      bottom: a.y < b.y ? a.y : b.y, top: a.y > b.y ? a.y : b.y };
  }).sort((u, v) => u.lo < v.lo ? -1 : u.lo > v.lo ? 1 : 0);
  let crossing: { i: number; j: number; point: Pt } | undefined;
  for (let k = 0; k < n; k++) {
    const u = edges[k], { a, b } = u;
    for (let l = k + 1; l < n && edges[l].lo <= u.hi; l++) {
      const v = edges[l], { a: c, b: d } = v;
      const gap = Math.abs(u.index - v.index);
      if (gap === 1 || gap === n - 1 || u.top < v.bottom || v.top < u.bottom) continue;
      const ab = side(a, b, c) * side(a, b, d), cd = side(c, d, a) * side(c, d, b);
      if (ab > 0 || cd > 0) continue;
      // 端点接触、重叠、多个交点不能按两个独立外环处理。
      if (ab === 0 || cd === 0 || crossing) return null;
      const dx = b.x - a.x, dy = b.y - a.y, ex = d.x - c.x, ey = d.y - c.y;
      const den = dx * ey - dy * ex, num = (c.x - a.x) * ey - (c.y - a.y) * ex;
      // 先算有理交点的绝对坐标，再按宿主整数转换向零截断。负坐标也只截断一次。
      const point = { x: (a.x * den + dx * num) / den, y: (a.y * den + dy * num) / den };
      // 量化后落到端点会产生零长边，须由完整布尔按接触拓扑处理。
      if ([a, b, c, d].some(p => eq(p, point))) return null;
      crossing = { i: Math.min(u.index, v.index), j: Math.max(u.index, v.index), point };
    }
  }
  if (!crossing) return null;
  const { i, j, point } = crossing;
  // 两环共享同一个整数交点，闭合边从各自末端返回它，不额外写桥。
  const first = [point, ...pts.slice(i + 1, j + 1)];
  const second = [point, ...pts.slice(j + 1), ...pts.slice(0, i + 1)];
  // 只有已证明两环内部互斥，才可把反向的环也作为材料岛独立定向。
  if (!bboxSeparate(first, second)) return null;
  for (const ring of [first, second]) {
    const area = area2(ring);
    if (!area) return null;
    if (area < 0n) ring.reverse();
  }
  return assemble([first, second]);
}
