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
  // 只存原始整数坐标，避免随机探测时重复读取分散的边对象。
  const used = new Uint8Array(capacity);
  let xs: Int32Array | Float64Array = new Int32Array(capacity);
  let ys: Int32Array | Float64Array = new Int32Array(capacity);
  // 哈希只定位槽位，碰撞时比较完整 DBU 坐标。探测过长时回退原生树。
  for (const ring of rings) for (const { a } of ring) {
    let hash = Math.imul(a.x, 0x9e3779b1) ^ Math.imul(a.y, 0x85ebca77);
    hash = Math.imul(hash ^ (hash >>> 16), 0x7feb352d);
    let i = (hash ^ (hash >>> 15)) & (capacity - 1);
    // 临时偏移环可能越过 32 位边界，保留完整坐标后再比较哈希碰撞。
    if (xs instanceof Int32Array && ((a.x | 0) !== a.x || (a.y | 0) !== a.y)) {
      xs = new Float64Array(xs);
      ys = new Float64Array(ys);
    }
    for (let probes = 0; used[i]; probes++) {
      if (probes >= 128 || (xs[i] === a.x && ys[i] === a.y)) return false;
      i = (i + 1) & (capacity - 1);
    }
    used[i] = 1; xs[i] = a.x; ys[i] = a.y;
  }
  return true;
}

// 平移到首点后分段累加，乘积或和超出安全整数范围时以 BigInt 保留精确值。
export function signedDoubleArea(ring: CurveRing) {
  if (!ring.length) return 0n;
  const origin = ring[0].a;
  let sum = 0;
  let high = 0n;
  for (const { a, b } of ring) {
    // 用短边向量替代第二个长向量，行列式相同。只对超范围的单项使用 BigInt。
    const x = a.x - origin.x, y = a.y - origin.y, dx = b.x - a.x, dy = b.y - a.y;
    const p = x * dy, q = y * dx, term = p - q;
    if (!Number.isSafeInteger(p) || !Number.isSafeInteger(q) || !Number.isSafeInteger(term)) {
      high += BigInt(x) * BigInt(dy) - BigInt(y) * BigInt(dx);
    } else {
      if (!Number.isSafeInteger(sum + term)) { high += BigInt(sum); sum = 0; }
      sum += term;
    }
  }
  return high + BigInt(sum);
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
      query: undefined as ReturnType<typeof rayEdges>, indexed: false };
  });
  const roots: number[] = [];
  for (const [i, node] of nodes.entries()) {
    if (!node.size) return;
    const b = boxes[i];
    for (const j of index.query({ minX: b.minX, maxX: b.minX, minY: b.minY, maxY: b.minY })) {
      const candidate = nodes[j], p = boxes[j];
      if (candidate.size <= node.size || p.maxX < b.maxX || p.maxY < b.maxY) continue;
      if (node.parent >= 0 && candidate.size > nodes[node.parent].size) continue;
      if (!candidate.indexed && candidate.ring.length >= 512) {
        candidate.query = rayEdges(candidate.ring);
        candidate.indexed = true;
      }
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

// 大型铺铜的 X 扫描按 Y 分带。每条边登记覆盖的全部闭区间，
// 一对边仅在第一条公共带测试。跨度过大时沿用空间树，避免长边大量复制。
function checkBanded(edges: CurveEdge[]) {
  const n = edges.length;
  if (n < 8192) return false;
  const minX = new Int32Array(n), maxX = new Int32Array(n);
  const minY = new Int32Array(n), maxY = new Int32Array(n);
  let low = Infinity, high = -Infinity;
  for (let i = 0; i < n; i++) {
    const { a, b } = edges[i];
    minX[i] = Math.min(a.x, b.x); maxX[i] = Math.max(a.x, b.x);
    low = Math.min(low, minY[i] = Math.min(a.y, b.y));
    high = Math.max(high, maxY[i] = Math.max(a.y, b.y));
  }
  const bands = 128, scale = bands / (high - low + 1);
  const first = new Uint8Array(n), last = new Uint8Array(n);
  let cost = 0;
  for (let i = 0; i < n; i++) {
    first[i] = (minY[i] - low) * scale;
    last[i] = (maxY[i] - low) * scale;
    if ((cost += last[i] - first[i]) > 3 * n) return false;
  }
  // 保留 minX 相同时的来源顺序。坐标已检查在有符号 32 位 DBU 内。
  const tmp = new Uint32Array(n), order = new Uint32Array(n);
  const lo = new Uint32Array(65536), hi = new Uint32Array(65536);
  for (let i = 0; i < n; i++) {
    lo[minX[i] & 65535]++;
    hi[(minX[i] >>> 16) ^ 32768]++;
  }
  for (let i = 1; i < lo.length; i++) { lo[i] += lo[i - 1]; hi[i] += hi[i - 1]; }
  for (let i = n - 1; i >= 0; i--) tmp[--lo[minX[i] & 65535]] = i;
  for (let i = n - 1; i >= 0; i--) {
    const j = tmp[i];
    order[--hi[(minX[j] >>> 16) ^ 32768]] = j;
  }
  const active: number[][] = Array.from({ length: bands }, () => []);
  for (let k = 0; k < n; k++) {
    const i = order[k];
    for (let band = first[i]; band <= last[i]; band++) {
      const list = active[band];
      let count = 0;
      if (list.length > 4096) return false;
      for (let t = 0; t < list.length; t++) {
        const j = list[t];
        if (maxX[j] < minX[i]) continue;
        list[count++] = j;
        if ((band !== first[i] && band !== first[j]) || maxY[j] < minY[i] || minY[j] > maxY[i]) continue;
        checkPair(edges[i], edges[j]);
      }
      list.length = count;
      list.push(i);
    }
  }
  return true;
}

function checkPair({ a, b }: CurveEdge, { a: c, b: d }: CurveEdge) {
  const x = cross(a, b, c), y = cross(a, b, d);
  if (x === 0 && y === 0) {
    if (Math.min(Math.max(a.x, b.x), Math.max(c.x, d.x)) > Math.max(Math.min(a.x, b.x), Math.min(c.x, d.x)) ||
        Math.min(Math.max(a.y, b.y), Math.max(c.y, d.y)) > Math.max(Math.min(a.y, b.y), Math.min(c.y, d.y)))
      throw new Error("geom.output_overlapping_edges");
    return;
  }
  if (same(a, c) || same(a, d) || same(b, c) || same(b, d) || x * y > 0) return;
  if (cross(c, d, a) * cross(c, d, b) <= 0) throw new Error("geom.ring_self_intersection");
}

function checkEdges(edges: CurveEdge[]) {
  if (checkBanded(edges)) return;
  // 按 X 扫描闭区间，保留端点相切。区间过密时回退空间树，避免全量两两扫描。
  const boxes = edges.map(box);
  const order = edges.map((_, i) => i).sort((a, b) => boxes[a].minX - boxes[b].minX);
  const active: number[] = [];
  let index: BoxIndex | undefined;
  for (const i of order) {
    const bounds = boxes[i];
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
      checkPair(edges[i], edges[j]);
    }
    if (!index) { active.length = count; active.push(i); }
  }
}

/** V5 EngCheck 输出合同：整数、原值、闭合；允许共端点，拒绝内部交叉及正长度重叠。
 * 仅用于 Clipper 已授予孔归属的输出；原 BASE 仍走 RegionCheck 的严格输入校验。
 */
export function checkEngineeringOutput(material: CurveSet): CurveSet {
  const edges: CurveEdge[] = [];
  const valid = (n: number) => Number.isSafeInteger(n) && Math.abs(n) <= 0x7fffffff;
  for (const region of material) for (const [part, ring] of [region.outer, ...region.holes].entries()) {
    if (ring.length < 3) throw new Error("geom.ring_empty");
    for (let i = 0; i < ring.length; i++) {
      const edge = ring[i];
      if (edge.center || !valid(edge.a.x) || !valid(edge.a.y) || !valid(edge.b.x) || !valid(edge.b.y))
        throw new Error("copper.dto_value_changed");
      if (!same(edge.b, ring[(i + 1) % ring.length].a)) throw new Error("geom.ring_open");
      if (same(edge.a, edge.b)) throw new Error("geom.zero_line");
      edges.push(edge);
    }
    const area = signedDoubleArea(ring);
    if (area === 0n || (area > 0n) !== (part === 0)) throw new Error("geom.ring_area");
  }
  checkEdges(edges);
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
