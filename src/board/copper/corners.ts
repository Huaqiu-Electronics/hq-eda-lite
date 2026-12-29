import type { ClipRegionBool } from "../../geometry/clipRegionBool";
import { CurveMath } from "../../geometry/curveMath";
import type { CurveEdge, CurvePoint, CurveRing, CurveSet } from "../../geometry/curveTypes";
import { engineeringRound as round } from "../../geometry/engineeringPrecision";
import { checkEngineeringOutput } from "../../geometry/engineeringOutput";

const math = new CurveMath();
const dot = (a: CurvePoint, b: CurvePoint) => a.x * b.x + a.y * b.y;
const move = (p: CurvePoint, d: CurvePoint, t: number) => ({ x: p.x + d.x * t, y: p.y + d.y * t });
const integer = (p: CurvePoint) => ({ x: round(p.x), y: round(p.y) });
const normal = (v: CurvePoint) => ({ x: -v.y, y: v.x });
const sharpCosine = Math.cos(89.9 * Math.PI / 180);

// V5 RegionEdit 按轮廓端点计算。两边各最多消费 49%，相邻角不会抢占同一段。
function smoothRing(ring: CurveRing, mode: "fillet" | "chamfer", radius: number): CurveRing {
  if (ring.length < 3) return ring;
  const corners = ring.map(({ a: tip, b: next }, i): CurveEdge => {
    const prev = ring[(i + ring.length - 1) % ring.length].a;
    const l = math.distance(tip, prev), r = math.distance(tip, next);
    const unchanged = { a: tip, b: tip };
    if (l < 1 || r < 1) return unchanged;
    const u = { x: (prev.x - tip.x) / l, y: (prev.y - tip.y) / l };
    const v = { x: (next.x - tip.x) / r, y: (next.y - tip.y) / r };
    const cosine = dot(u, v);
    if (mode === "fillet" && Math.abs(cosine) > 0.999) return unchanged;
    const tan = Math.tan(Math.acos(Math.max(-1, Math.min(1, cosine))) / 2);
    const cut = Math.min(0.49 * Math.min(l, r), mode === "fillet" ? radius / tan : radius);
    const along = (w: CurvePoint) => ({ x: tip.x + round(w.x * cut), y: tip.y + round(w.y * cut) });
    const a = along(u), b = along(v);
    if (math.near(a, b) || math.near(a, tip) || math.near(b, tip)) return unchanged;
    if (mode === "chamfer") return { a, b };
    const center = along({ x: (u.x + v.x) / (1 + cosine), y: (u.y + v.y) / (1 + cosine) });
    if (math.near(a, center) || math.near(b, center)) return unchanged;
    const arc = { a, b, center, radius: math.distance(center, a), clockwise: math.cross(u, v) > 0 };
    const sweep = Math.abs(math.sweep(arc));
    return sweep < 1e-3 || sweep > Math.PI + 1e-3 ? unchanged : arc;
  });
  const result: CurveRing = [];
  corners.forEach((corner, i) => {
    if (corner.a !== corner.b) result.push(corner);
    result.push({ a: corner.b, b: corners[(i + 1) % corners.length].a });
  });
  return result;
}

export function smoothBase(clip: ClipRegionBool, base: CurveSet, mode: "fillet" | "chamfer", radius: number) {
  if (!Number.isSafeInteger(radius) || radius <= 0 || !["fillet", "chamfer"].includes(mode))
    throw new Error("copper.invalid_smoothing");
  const edit = (ring: CurveRing) => smoothRing(ring, mode, radius);
  const smoothed = base.map(r => ({ outer: edit(r.outer), holes: r.holes.map(edit) }));
  // 凹角和孔边平滑不能在原始 BASE 以外补铜。
  return clip.run("intersection", smoothed, base);
}

// 普通铜是 Clipper 整数直线环。两支撑线向转角内侧平移指定半径，交点为圆心。
function tangentArc(left: CurveEdge, right: CurveEdge, side: number, radius: number): CurveEdge | undefined {
  if (left.center || right.center) return;
  const u = math.tangent(left, 0), v = math.tangent(right, 0);
  const cross = math.cross(u, v);
  if (cross * side <= 1e-9) return;
  const p = move(left.a, normal(u), side * radius), q = move(right.a, normal(v), side * radius);
  const center = move(p, u, math.cross(math.sub(q, p), v) / cross);
  const t = dot(math.sub(center, left.a), u), s = dot(math.sub(center, right.a), v);
  const l = math.distance(left.a, left.b), r = math.distance(right.a, right.b);
  if (t <= l * 1e-7 || t > l || s < 0 || s >= r * (1 - 1e-7)) return;
  const a = integer(move(left.a, u, t)), b = integer(move(right.a, v, s)), c = integer(center);
  if (math.near(a, b) || math.near(a, left.a) || math.near(b, right.b) ||
      Math.abs(math.distance(c, a) - radius) > 4 || Math.abs(math.distance(c, b) - radius) > 4) return;
  const arc = { a, b, center: c, radius, clockwise: side < 0 };
  const sweep = Math.abs(math.sweep(arc));
  return sweep < 1e-4 || sweep > Math.PI + 1e-4 ? undefined : arc;
}

function roundRing(ring: CurveRing, hole: boolean, radius: number, canAdd: boolean): CurveRing {
  let edges = ring;
  for (let pass = 0; pass < ring.length; pass++) {
    const n = edges.length;
    let changed = false;
    for (let i = 0; i < n && !changed; i++) {
      const prev = (i + n - 1) % n;
      const u = math.tangent(edges[prev], 1), v = math.tangent(edges[i], 0);
      const turn = math.cross(u, v);
      if (Math.abs(turn) < 1e-9 || (turn < 0 && (!hole || !canAdd)) ||
          -dot(u, v) <= sharpCosine) continue;
      // 被布尔求交切碎的直边按累计长度向外借边，不越过已提交的圆弧。
      let l = prev, r = i;
      const length = (k: number) => math.distance(edges[k].a, edges[k].b);
      let dl = length(l), dr = length(r);
      for (let step = 0; step < n - 2 && !changed; step++) {
        if (edges[l].center || edges[r].center) break;
        for (const [a, b] of step ? [[l, r], [l, i], [prev, r]] : [[l, r]]) {
          const arc = tangentArc(edges[a], edges[b], Math.sign(turn), radius);
          if (!arc) continue;
          const start = { ...edges[a], b: arc.a }, end = { ...edges[b], a: arc.b };
          edges = a < b ? [...edges.slice(0, a), start, arc, end, ...edges.slice(b + 1)]
            : [end, ...edges.slice(b + 1, a), start, arc];
          changed = true;
          break;
        }
        if (changed || (dl > 16 * radius && dr > 16 * radius)) break;
        if (dl <= dr) { l = (l + n - 1) % n; dl += length(l); }
        else { r = (r + 1) % n; dr += length(r); }
      }
    }
    if (!changed) break;
  }
  return edges;
}

export function roundSharp(clip: ClipRegionBool, copper: CurveSet, radius: number, safe: CurveSet, forbidden: CurveSet) {
  if (!Number.isSafeInteger(radius) || radius <= 0) throw new Error("copper.invalid_sharp_radius");
  const result = copper.map(region => {
    const outer = roundRing(region.outer, false, radius, false);
    // 各孔独立检查，某一个孔被障碍保护时，不撤销其他环中已验证的圆角。
    const holes = region.holes.map(h => {
      const edited = roundRing(h, true, radius, forbidden.length > 0);
      if (edited === h) return h;
      const patch = clip.run("difference", [{ outer: h, holes: [] }], [{ outer: edited, holes: [] }]);
      if (patch.length && (!forbidden.length || clip.run("difference", patch, safe).length ||
          clip.run("intersection", patch, forbidden).length)) return h;
      return edited;
    });
    if (outer === region.outer && holes.every((h, i) => h === region.holes[i])) return region;
    const candidate = clip.contactPolygon([{ outer, holes }]);
    try { checkEngineeringOutput(candidate); }
    catch (error) {
      if (error instanceof Error && error.message.startsWith("geom.")) return region;
      throw error;
    }
    // 孔的凸角可能新增铜。只接受完整位于许可域且不触碰避让域的结果。
    const added = clip.run("difference", candidate, [region]);
    if (added.length && (!forbidden.length || clip.run("difference", added, safe).length ||
        clip.run("intersection", added, forbidden).length)) return region;
    return candidate[0];
  });
  return result.every((r, i) => r === copper[i]) ? copper : clip.run("intersection", result, safe);
}
