import type { CurveEdge } from "../../geometry/curveTypes";

/** 走线 cx/cy 兼容圆心和弧上中点合同；输入、输出坐标及半径均为 DBU。 */
export function resolveCopperTraceArc(edge: CurveEdge): CurveEdge {
  const mid = edge.center;
  if (!mid) return edge;
  const startRadius = Math.hypot(edge.a.x - mid.x, edge.a.y - mid.y);
  const endRadius = Math.hypot(edge.b.x - mid.x, edge.b.y - mid.y);
  // 已满足解析圆支撑的来源继续使用既有圆心，不放宽后续几何校验。
  if (edge.radius > 0 && Math.abs(startRadius - edge.radius) <= 2 && Math.abs(endRadius - edge.radius) <= 2)
    return edge;
  const u = { x: mid.x - edge.a.x, y: mid.y - edge.a.y };
  const v = { x: edge.b.x - edge.a.x, y: edge.b.y - edge.a.y };
  // AD 短弧中点量化到弦中点时，三点外接圆会失真。仅在来源半径
  // 证明弓高不超过 1 DBU、且中点与弦中点相差不超过 1 DBU 时使用弦。
  const half = Math.hypot(v.x, v.y) / 2;
  if (half > 1 && Number.isSafeInteger(edge.radius) && edge.radius >= half &&
      Math.hypot(u.x - v.x / 2, u.y - v.y / 2) <= 1 &&
      half * half <= edge.radius + Math.sqrt(edge.radius ** 2 - half ** 2))
    return { a: edge.a, b: edge.b };
  let center: { x: number; y: number };
  if (v.x === 0 && v.y === 0) {
    // 起终点重合时，弧中点为直径另一端；方向仍由原记录提供。
    if (!(startRadius > 0)) throw new Error("copper.native_track_support");
    center = { x: edge.a.x + u.x / 2, y: edge.a.y + u.y / 2 };
  } else {
    // 在局部坐标求三点外接圆，避免大板坐标平方相减造成消减误差。
    const cross = u.x * v.y - u.y * v.x;
    if (!Number.isFinite(cross) || cross === 0) throw new Error("copper.native_track_support");
    const uu = u.x * u.x + u.y * u.y, vv = v.x * v.x + v.y * v.y;
    center = { x: edge.a.x + (uu * v.y - vv * u.y) / (2 * cross),
      y: edge.a.y + (u.x * vv - v.x * uu) / (2 * cross) };
    // 三点顺序决定经过中点的那一支圆弧，兼容大于半圆的弧。
    edge = { ...edge, clockwise: cross < 0 };
  }
  return { ...edge, center, radius: Math.hypot(edge.a.x - center.x, edge.a.y - center.y) };
}
