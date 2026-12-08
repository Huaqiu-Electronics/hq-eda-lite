/**
 * V5 TraceSegment 显示合同：`cx/cy` 为弧上中点（非圆心）。
 * 由圆心 + 扫向取角度中点；`radius` 入库仍写支撑圆半径（供 Gerber 圆心/中点双辨）。
 */
export function arcMidFromCenterCw(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  cx: number,
  cy: number,
  radius: number,
  clockwise: boolean,
): { x: number; y: number } {
  const r = radius > 0 ? radius : Math.hypot(x1 - cx, y1 - cy);
  let a0 = Math.atan2(y1 - cy, x1 - cx);
  let a1 = Math.atan2(y2 - cy, x2 - cx);
  let sweep = a1 - a0;
  if (clockwise && sweep > 0) sweep -= 2 * Math.PI;
  if (!clockwise && sweep < 0) sweep += 2 * Math.PI;
  if (!(r > 0) || !Number.isFinite(r) || !Number.isFinite(sweep)) {
    return { x: (x1 + x2) * 0.5, y: (y1 + y2) * 0.5 };
  }
  if (Math.abs(sweep) < 1e-15) {
    sweep = clockwise ? -2 * Math.PI : 2 * Math.PI;
  }
  const am = a0 + sweep * 0.5;
  return { x: cx + r * Math.cos(am), y: cy + r * Math.sin(am) };
}
