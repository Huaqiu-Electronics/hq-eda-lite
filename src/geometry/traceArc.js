"use strict";

/**
 * 起点 / 弧上中间点 / 终点 三点确定圆弧（平移原点避免大坐标相减失真）。
 * 量化后近共线的微弧返回 null。起终点重合时通过直径对端识别整圆。
 * @returns {{ cx: number, cy: number, radius: number, start: number, sweep: number } | null}
 */
function arcFromThreePoints(sx, sy, mx, my, ex, ey) {
  if (![sx, sy, mx, my, ex, ey].every(Number.isFinite)) return null;
  const ux = mx - sx;
  const uy = my - sy;
  const vx = ex - sx;
  const vy = ey - sy;
  const lu = Math.hypot(ux, uy);
  const lv = Math.hypot(vx, vy);
  // 整圆：起终点重合、中间点在直径对端。
  if (lv === 0) {
    if (lu === 0) return null;
    const cx = (sx + mx) / 2;
    const cy = (sy + my) / 2;
    const radius = lu / 2;
    if (!(radius > 0) || radius > 1e11) return null;
    return { cx, cy, radius, start: Math.atan2(sy - cy, sx - cx), sweep: Math.PI * 2 };
  }
  if (lu === 0) return null;
  const cross = ux * vy - uy * vx;
  if (Math.abs(cross) <= 1e-4 * lu * lv) return null;
  const uu = ux * ux + uy * uy;
  const vv = vx * vx + vy * vy;
  const ox = (uu * vy - vv * uy) / (2 * cross);
  const oy = (ux * vv - vx * uu) / (2 * cross);
  const radius = Math.hypot(ox, oy);
  if (!Number.isFinite(radius) || !(radius > 0) || radius > 1e10 || radius > 1000 * Math.max(lu, lv)) return null;
  const cx = sx + ox;
  const cy = sy + oy;
  const start = Math.atan2(sy - cy, sx - cx);
  const end = Math.atan2(ey - cy, ex - cx);
  const clockwise = (mx - sx) * (ey - my) - (my - sy) * (ex - mx) < 0;
  const TWO_PI = Math.PI * 2;
  let sweep = end - start;
  while (sweep <= -TWO_PI) sweep += TWO_PI;
  while (sweep > TWO_PI) sweep -= TWO_PI;
  if (clockwise && sweep >= 0) sweep -= TWO_PI;
  else if (!clockwise && sweep <= 0) sweep += TWO_PI;
  if (!Number.isFinite(sweep) || sweep === 0) return null;
  return { cx, cy, radius, start, sweep };
}

module.exports = { arcFromThreePoints };
