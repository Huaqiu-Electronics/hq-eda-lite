import { BoxIndex } from "./boxIndex";
import { CurveMath } from "./curveMath";
import type { CurveEdge, CurveRing, CurveSet } from "./curveTypes";

type Point = { x: number; y: number };
const same = (a: Point, b: Point) => a.x === b.x && a.y === b.y;
// 只需要行列式符号。两个乘积都精确时直接比较，否则回退整数运算。
function orientation(ax: number, ay: number, bx: number, by: number) {
  const p = ax * by, q = ay * bx;
  if (Number.isSafeInteger(p) && Number.isSafeInteger(q)) return Math.sign(p - q);
  const exact = BigInt(ax) * BigInt(by) - BigInt(ay) * BigInt(bx);
  return exact > 0n ? 1 : exact < 0n ? -1 : 0;
}
const cross = (a: Point, b: Point, c: Point) =>
  orientation(b.x - a.x, b.y - a.y, c.x - a.x, c.y - a.y);

// 大外环按高度分带，查询孔的水平射线只遍历覆盖该高度的闭边。
function rayEdges(parent: CurveRing) {
  let low = Infinity, high = -Infinity;
  for (const {a} of parent) { low = Math.min(low, a.y); high = Math.max(high, a.y); }
  const bands: CurveRing[] = Array.from({ length: 256 }, () => []);
  const band = (y: number) => Math.max(0, Math.min(255, Math.floor((y - low) * 256 / (high - low + 1))));
  let budget = parent.length * 8;
  for (const edge of parent) {
    const first = band(Math.min(edge.a.y, edge.b.y)), last = band(Math.max(edge.a.y, edge.b.y));
    if ((budget -= last - first + 1) < 0) return undefined;
    for (let i = first; i <= last; i++) bands[i].push(edge);
  }
  return (y: number) => bands[band(y)];
}
const box = ({ a, b }: CurveEdge) => ({ minX: Math.min(a.x, b.x), minY: Math.min(a.y, b.y),
  maxX: Math.max(a.x, b.x), maxY: Math.max(a.y, b.y) });

/** 双倍坐标查询避免中点取整；边界歧义继续试原边，匹配 PilotForest 的父环侧证据。 */
function containment(ring: CurveRing, parent: CurveRing, query?: (y: number) => CurveRing): boolean | undefined {
  for (const edge of ring) for (const [x, y] of [[2 * edge.a.x, 2 * edge.a.y], [edge.a.x + edge.b.x, edge.a.y + edge.b.y]]) {
    let winding = 0, boundary = false;
    for (const { a, b } of query?.(y / 2) ?? parent) {
      // 射线高度不在闭区间内时不可能命中边界，也不贡献绕数。
      if (y < 2 * Math.min(a.y, b.y) || y > 2 * Math.max(a.y, b.y)) continue;
      const c = orientation(b.x - a.x, b.y - a.y, x - 2 * a.x, y - 2 * a.y);
      if (c === 0 && x >= 2 * Math.min(a.x, b.x) && x <= 2 * Math.max(a.x, b.x) &&
          y >= 2 * Math.min(a.y, b.y) && y <= 2 * Math.max(a.y, b.y)) { boundary = true; break; }
      if (2 * a.y <= y && 2 * b.y > y && c > 0) winding++;
      else if (2 * a.y > y && 2 * b.y <= y && c < 0) winding--;
    }
    if (!boundary) return winding !== 0;
  }
  return undefined;
}

function inside(ring: CurveRing, parent: CurveRing, query?: (y: number) => CurveRing): boolean {
  const result = containment(ring, parent, query);
  if (result === undefined) throw new Error("geom.hole_parent");
  return result;
}

function uniqueVertices(rings: CurveRing[]) {
  const count = rings.reduce((n, ring) => n + ring.length, 0);
  if (count > (1 << 23)) return false;
  const capacity = 2 ** Math.ceil(Math.log2(Math.max(2, count * 2)));
  const slots = new Array<Point | undefined>(capacity);
  // 哈希只定位槽位，碰撞时比较完整 DBU 坐标。探测过长时回退原生树。
  for (const ring of rings) for (const { a } of ring) {
    let hash = Math.imul(a.x, 0x9e3779b1) ^ Math.imul(a.y, 0x85ebca77);
    hash = Math.imul(hash ^ (hash >>> 16), 0x7feb352d);
    let i = (hash ^ (hash >>> 15)) & (capacity - 1);
    for (let probes = 0; slots[i]; probes++) {
      if (probes >= 128 || same(slots[i]!, a)) return false;
      i = (i + 1) & (capacity - 1);
    }
    slots[i] = a;
  }
  return true;
}

// 平移到首点后，小环通常可用精确整数完成累加。任一乘积或和越界则从头计算。
export function signedDoubleArea(ring: CurveRing) {
  if (!ring.length) return 0n;
  const origin = ring[0].a;
  let sum = 0;
  for (const { a, b } of ring) {
    const p = (a.x - origin.x) * (b.y - origin.y);
    const q = (a.y - origin.y) * (b.x - origin.x);
    const term = p - q;
    sum += term;
    if (!Number.isSafeInteger(p) || !Number.isSafeInteger(q) ||
        !Number.isSafeInteger(term) || !Number.isSafeInteger(sum)) {
      let area = 0n;
      for (const { a, b } of ring) area += BigInt(a.x) * BigInt(b.y) - BigInt(a.y) * BigInt(b.x);
      return area;
    }
  }
  return BigInt(sum);
}

/** 仅用于 Clipper64 ExecutePath 已裁剪的闭合直线环，不接受原始相交多边形。
 * 包围盒只筛选候选，整数绕数判定包含。无法唯一确定归属时交回 ExecutePoly。
 */
export function nestClipperPaths(rings: CurveRing[]): CurveSet | undefined {
  // 相切或自接触可能涉及 Clipper 的分环归属。此时保留原生树的裁决。
  if (!uniqueVertices(rings)) return;
  const math = new CurveMath();
  const boxes = rings.map(r => math.ringBox(r));
  const index = new BoxIndex(boxes);
  const nodes = rings.map(ring => {
    const area = signedDoubleArea(ring);
    return { ring, hole: area < 0n, size: area < 0n ? -area : area, parent: -1, children: [] as number[],
      query: ring.length >= 512 ? rayEdges(ring) : undefined };
  });
  const roots: number[] = [];
  for (const [i, node] of nodes.entries()) {
    if (!node.size) return;
    const b = boxes[i];
    for (const j of index.query({ minX: b.minX, maxX: b.minX, minY: b.minY, maxY: b.minY })) {
      const candidate = nodes[j], p = boxes[j];
      if (candidate.size <= node.size || p.maxX < b.maxX || p.maxY < b.maxY) continue;
      if (node.parent >= 0 && candidate.size > nodes[node.parent].size) continue;
      const contained = containment(node.ring, candidate.ring, candidate.query);
      if (contained === undefined) return;
      if (!contained) continue;
      if (node.parent >= 0 && candidate.size === nodes[node.parent].size) return;
      node.parent = j;
    }
    // 后出现的父环可能由分裂合并产生，其子环次序需由 Clipper 内部记录恢复。
    if (node.parent >= i || (node.parent < 0 ? node.hole : node.hole === nodes[node.parent].hole)) return;
    (node.parent < 0 ? roots : nodes[node.parent].children).push(i);
  }
  // 保留兄弟环的原始次序，按 PolyTree 深度优先遍历孔内岛。
  const result: CurveSet = [], pending = roots.reverse();
  while (pending.length) {
    const node = nodes[pending.pop()!];
    if (!node.hole) result.push({ outer: node.ring, holes: node.children.map(i => nodes[i].ring) });
    for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]);
  }
  return result;
}

/** V5 EngCheck 输出合同：整数、原值、闭合；允许共端点，拒绝内部交叉及正长度重叠。
 * 仅用于 Clipper 已授予孔归属的输出；原 BASE 仍走 RegionCheck 的严格输入校验。
 */
export function checkEngineeringOutput(material: CurveSet): CurveSet {
  const edges: CurveEdge[] = [];
  for (const region of material) for (const [part, ring] of [region.outer, ...region.holes].entries()) {
    if (ring.length < 3) throw new Error("geom.ring_empty");
    let area = 0n;
    for (let i = 0; i < ring.length; i++) {
      const edge = ring[i];
      if (edge.center || [edge.a, edge.b].some(p => ![p.x, p.y].every(n => Number.isSafeInteger(n) && Math.abs(n) <= 0x7fffffff)))
        throw new Error("copper.dto_value_changed");
      if (!same(edge.b, ring[(i + 1) % ring.length].a)) throw new Error("geom.ring_open");
      if (same(edge.a, edge.b)) throw new Error("geom.zero_line");
      area += BigInt(edge.a.x) * BigInt(edge.b.y) - BigInt(edge.a.y) * BigInt(edge.b.x);
      edges.push(edge);
    }
    if (area === 0n || (area > 0n) !== (part === 0)) throw new Error("geom.ring_area");
  }
  // 按 X 扫描闭区间，保留端点相切。区间过密时回退空间树，避免全量两两扫描。
  const boxes = edges.map(box);
  const order = edges.map((_, i) => i).sort((a, b) => boxes[a].minX - boxes[b].minX);
  const active: number[] = [];
  let index: BoxIndex | undefined;
  for (const i of order) {
    const { a, b } = edges[i], bounds = boxes[i];
    if (!index && active.length > 1024) index = new BoxIndex(boxes);
    let count = 0;
    for (const j of index ? index.query(bounds) : active) {
      const other = boxes[j];
      if (index) {
        if (other.minX > bounds.minX || (other.minX === bounds.minX && j >= i)) continue;
      } else {
        if (other.maxX < bounds.minX) continue;
        active[count++] = j;
        if (other.maxY < bounds.minY || other.minY > bounds.maxY) continue;
      }
      const { a: c, b: d } = edges[j];
      const x = cross(a, b, c), y = cross(a, b, d);
      if (x === 0 && y === 0) {
        if (Math.min(Math.max(a.x, b.x), Math.max(c.x, d.x)) > Math.max(Math.min(a.x, b.x), Math.min(c.x, d.x)) ||
            Math.min(Math.max(a.y, b.y), Math.max(c.y, d.y)) > Math.max(Math.min(a.y, b.y), Math.min(c.y, d.y)))
          throw new Error("geom.output_overlapping_edges");
        continue;
      }
      if (same(a, c) || same(a, d) || same(b, c) || same(b, d)) continue;
      if (x * y > 0) continue;
      if (cross(c, d, a) * cross(c, d, b) <= 0) throw new Error("geom.ring_self_intersection");
    }
    if (!index) { active.length = count; active.push(i); }
  }
  for (const region of material) {
    const boxes = region.holes.map(ring => ring.reduce((bounds, edge) => ({ minX: Math.min(bounds.minX, edge.a.x),
      minY: Math.min(bounds.minY, edge.a.y), maxX: Math.max(bounds.maxX, edge.a.x), maxY: Math.max(bounds.maxY, edge.a.y) }),
      { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity }));
    const holes = new BoxIndex(boxes);
    const query = region.outer.length >= 512 && region.holes.length >= 16 ? rayEdges(region.outer) : undefined;
    for (const [i, hole] of region.holes.entries()) {
      if (!inside(hole, region.outer, query)) throw new Error("geom.hole_outside");
      for (const j of holes.query(boxes[i])) if (j < i && (inside(hole, region.holes[j]) || inside(region.holes[j], hole)))
        throw new Error("geom.holes_overlap");
    }
  }
  return material;
}
