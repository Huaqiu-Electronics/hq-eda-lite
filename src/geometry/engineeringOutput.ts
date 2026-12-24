import { BoxIndex } from "./boxIndex";
import type { CurveEdge, CurveRing, CurveSet } from "./curveTypes";

type Point = { x: number; y: number };
const same = (a: Point, b: Point) => a.x === b.x && a.y === b.y;
const cross = (a: Point, b: Point, c: Point) =>
  BigInt(b.x - a.x) * BigInt(c.y - a.y) - BigInt(b.y - a.y) * BigInt(c.x - a.x);
const box = ({ a, b }: CurveEdge) => ({ minX: Math.min(a.x, b.x), minY: Math.min(a.y, b.y),
  maxX: Math.max(a.x, b.x), maxY: Math.max(a.y, b.y) });

/** 双倍坐标查询避免中点取整；边界歧义继续试原边，匹配 PilotForest 的父环侧证据。 */
function inside(ring: CurveRing, parent: CurveRing): boolean {
  for (const edge of ring) for (const [x, y] of [[2 * edge.a.x, 2 * edge.a.y], [edge.a.x + edge.b.x, edge.a.y + edge.b.y]]) {
    let winding = 0, boundary = false;
    for (const { a, b } of parent) {
      // 射线高度不在闭区间内时不可能命中边界，也不贡献绕数。
      if (y < 2 * Math.min(a.y, b.y) || y > 2 * Math.max(a.y, b.y)) continue;
      const c = BigInt(b.x - a.x) * BigInt(y - 2 * a.y) - BigInt(b.y - a.y) * BigInt(x - 2 * a.x);
      if (c === 0n && x >= 2 * Math.min(a.x, b.x) && x <= 2 * Math.max(a.x, b.x) &&
          y >= 2 * Math.min(a.y, b.y) && y <= 2 * Math.max(a.y, b.y)) { boundary = true; break; }
      if (2 * a.y <= y && 2 * b.y > y && c > 0n) winding++;
      else if (2 * a.y > y && 2 * b.y <= y && c < 0n) winding--;
    }
    if (!boundary) return winding !== 0;
  }
  throw new Error("geom.hole_parent");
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
      const x = cross(a, b, c), y = cross(a, b, d), u = cross(c, d, a), v = cross(c, d, b);
      if (x === 0n && y === 0n) {
        if (Math.min(Math.max(a.x, b.x), Math.max(c.x, d.x)) > Math.max(Math.min(a.x, b.x), Math.min(c.x, d.x)) ||
            Math.min(Math.max(a.y, b.y), Math.max(c.y, d.y)) > Math.max(Math.min(a.y, b.y), Math.min(c.y, d.y)))
          throw new Error("geom.output_overlapping_edges");
        continue;
      }
      if (same(a, c) || same(a, d) || same(b, c) || same(b, d)) continue;
      if (((x >= 0n && y <= 0n) || (x <= 0n && y >= 0n)) &&
          ((u >= 0n && v <= 0n) || (u <= 0n && v >= 0n))) throw new Error("geom.ring_self_intersection");
    }
    if (!index) { active.length = count; active.push(i); }
  }
  for (const region of material) {
    const boxes = region.holes.map(ring => ring.reduce((bounds, edge) => ({ minX: Math.min(bounds.minX, edge.a.x),
      minY: Math.min(bounds.minY, edge.a.y), maxX: Math.max(bounds.maxX, edge.a.x), maxY: Math.max(bounds.maxY, edge.a.y) }),
      { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity }));
    const holes = new BoxIndex(boxes);
    for (const [i, hole] of region.holes.entries()) {
      if (!inside(hole, region.outer)) throw new Error("geom.hole_outside");
      for (const j of holes.query(boxes[i])) if (j < i && (inside(hole, region.holes[j]) || inside(region.holes[j], hole)))
        throw new Error("geom.holes_overlap");
    }
  }
  return material;
}
