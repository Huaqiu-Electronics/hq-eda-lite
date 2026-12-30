import { BoxIndex } from "../../geometry/boxIndex";
import type { ClipRegionBool } from "../../geometry/clipRegionBool";
import { CurveMath } from "../../geometry/curveMath";
import type { CurvePoint, CurveRing, CurveSet } from "../../geometry/curveTypes";

const math = new CurveMath();
const dot = (a: CurvePoint, b: CurvePoint) => a.x * b.x + a.y * b.y;

/** 内缩域的锐角对应两侧避让边界相遇的端部。恢复时用直边收尾，避免再伸出半圆。
 * 仅考虑沿凹边形成的尖端，不改变普通矩形、等宽走廊或独立圆孔。 */
function ends(ring: CurveRing, radius: number) {
  const n = ring.length;
  const corners: number[] = [];
  const tangent = (i: number) => math.tangent(ring[(i + n) % n], 0);
  const turn = (i: number) => math.cross(tangent(i - 1), tangent(i));
  if (!n) return [];
  let previous = tangent(-1);
  for (let i = 0; i < n; i++) {
    const b = tangent(i);
    if (math.cross(previous, b) > 0 && dot(previous, b) < Math.SQRT1_2) corners.push(i);
    previous = b;
  }
  const result: { center: CurvePoint; normal: CurvePoint; depth: number }[] = [];
  for (let k = 0; k < corners.length; k++) {
    const i = corners[k], j = corners[(k + 1) % corners.length];
    const a = tangent(i - 1), b = tangent(i), c = tangent(j);
    const p = ring[i].a, q = ring[j].a;
    if (turn(i - 1) >= 0 && turn(i + 1) >= 0) continue;
    // 两个折角间的短端面封住一段向内收窄的铜舌。沿环量长度，不能跨越孔或远端回折。
    // 用两端转角之和判断是否折返，避免内侧圆弧的离散弦令近乎平行的侧边误分。
    if (i !== j && dot(a, c) < 0 && dot(a, b) + dot(tangent(j - 1), c) < 0 &&
        math.distance(p, q) < 2 * radius) {
      let length = 0;
      for (let t = i; t !== j && length < 2 * radius; t = (t + 1) % n)
        length += math.distance(ring[t].a, ring[t].b);
      if (length < 2 * radius) {
        result.push({ center: { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2 },
          normal: { x: a.x - c.x, y: a.y - c.y }, depth: -radius });
        continue;
      }
    }
    if (dot(a, b) >= 0) continue;
    // 单个锐角在内缩域顶点处垂直于角平分线截平，侧边仍按原半径恢复。
    result.push({ center: p, normal: { x: a.x - b.x, y: a.y - b.y }, depth: 0 });
  }
  return result;
}

export function trimAltiumNecks(clip: ClipRegionBool, eroded: CurveSet, copper: CurveSet,
  radius: number, anchors: CurveSet, meetsArea?: (ring: CurveRing) => boolean, anchorIndex?: BoxIndex): CurveSet {
  if (!copper.length || radius <= clip.curveError) return copper;
  const tips = eroded.flatMap(r => [r.outer, ...r.holes].flatMap(ring => ends(ring, radius)));
  if (!tips.length) return copper;
  const roots = anchorIndex ?? new BoxIndex(anchors.map(r => math.ringBox(r.outer)));
  const cuts = tips.map(tip => {
    const { center, normal, depth } = tip;
    const len = Math.hypot(normal.x, normal.y), x = normal.x / len, y = normal.y / len;
    const width = 2 * radius;
    const point = (u: number, v: number) => ({ x: Math.round(center.x + x * u - y * v),
      y: Math.round(center.y + y * u + x * v) });
    const outer = math.lines([point(depth, -width), point(width, -width), point(width, width), point(depth, width)]);
    return { outer, box: math.ringBox(outer), center, x, y, depth, crossings: 0, blocked: false,
      boundary: undefined as CurveRing | undefined, owner: undefined as CurveSet[number] | undefined };
  }).filter(c => !roots.query(c.box).length);
  if (!cuts.length) return copper;
  // 截面只允许穿过同一端部的两条边。旁边的铜岛、孔或通道触及其余三边时放弃该处。
  const index = new BoxIndex(cuts.map(c => c.box));
  const limit = 2 * radius;
  const inspect = (cut: typeof cuts[number], region: CurveSet[number], ring: CurveRing, edge: CurveRing[number]) => {
    const { x, y, center, depth } = cut;
    const a = math.sub(edge.a, center), b = math.sub(edge.b, center);
    const u = x * a.x + y * a.y, v = x * b.x + y * b.y;
    const s = x * a.y - y * a.x, t = x * b.y - y * b.x;
    if (Math.max(u, v) < depth || Math.min(u, v) > limit ||
        Math.min(s, t) > limit || Math.max(s, t) < -limit) return;
    if (cut.boundary && cut.boundary !== ring) { cut.blocked = true; return; }
    cut.boundary = ring;
    cut.owner = region;
    const crosses = (u >= depth) !== (v >= depth);
    if (crosses) {
      const at = s + (t - s) * (depth - u) / (v - u);
      if (Math.abs(at) >= limit - 1) { cut.blocked = true; return; }
      cut.crossings++;
    }
    if (Math.max(u, v) >= limit - 1 || u >= depth && Math.abs(s) >= limit - 1 ||
        v >= depth && Math.abs(t) >= limit - 1) cut.blocked = true;
  };
  // 恢复后的圆角由很多相邻短边组成。先按连续边的闭包围盒查一次，
  // 命中后仍逐边复核。长边跨过密集区时退回单边查询，避免候选数放大。
  for (const region of copper) for (const ring of [region.outer, ...region.holes]) {
    for (let first = 0; first < ring.length; first += 16) {
      const end = Math.min(first + 16, ring.length);
      const bounds = math.ringBox(ring, first, end);
      const hits = index.query(bounds);
      if (!hits.length) continue;
      for (let i = first; i < end; i++) {
        const edge = ring[i], box = math.box(edge);
        for (const id of hits.length > 8 ? index.query(box) : hits) {
          const cut = cuts[id];
          if (!cut.blocked && math.overlap(box, cut.box)) inspect(cut, region, ring, edge);
        }
      }
    }
  }
  // 只裁剪命中的原岛。若多个相邻尖端同时收尾会断开通道、消灭整岛或改变孔数，保留原恢复结果。
  const groups = new Map<CurveSet[number], CurveSet>();
  for (const cut of cuts) {
    if (cut.blocked || cut.crossings !== 2 || !cut.owner) continue;
    const masks = groups.get(cut.owner) ?? [];
    masks.push({ outer: cut.outer, holes: [] });
    groups.set(cut.owner, masks);
  }
  if (!groups.size) return copper;
  return copper.map(region => {
    const masks = groups.get(region);
    if (!masks) return region;
    const trimmed = clip.run("difference", [region], masks);
    if (trimmed.length !== 1 || trimmed[0].holes.length !== region.holes.length) return region;
    // 端部修剪不应让原本达到面积下限的接网铜块整块消失。原已低于下限的仍按面积规则删除。
    if (meetsArea && !meetsArea(trimmed[0].outer) && meetsArea(region.outer)) {
      const nearby = roots.query(math.ringBox(region.outer)).map(i => anchors[i]);
      if (nearby.length && clip.run("intersection", [region], nearby).length) return region;
    }
    return trimmed[0];
  });
}
