import type { AltiumPt } from "../types.js";

/** 直边凸区域的阻焊外扩。圆角以源 ARCRESOLUTION 定段，每段与半径 gapMm 的圆相切。 */
export function offsetConvexMaskRegion(
  points: readonly AltiumPt[],
  gapMm: number,
  arcResolutionMm: number,
): AltiumPt[] | undefined {
  if (!(gapMm > 0 && arcResolutionMm > 0) || points.some((point) => point.isArc)) {
    return undefined;
  }
  const ring = points.filter((point, i) => {
    const previous = points[(i + points.length - 1) % points.length]!;
    return point.xMm !== previous.xMm || point.yMm !== previous.yMm;
  });
  if (ring.length < 3) return undefined;

  // 计算边方向，再用转角方向及总转角验证轮廓是简单凸环。
  const directions = ring.map((point, i) => {
    const next = ring[(i + 1) % ring.length]!;
    return Math.atan2(next.yMm - point.yMm, next.xMm - point.xMm);
  });
  const turns = directions.map((angle, i) => {
    const delta = angle - directions[(i + ring.length - 1) % ring.length]!;
    return Math.atan2(Math.sin(delta), Math.cos(delta));
  });
  const winding = Math.round(turns.reduce((sum, turn) => sum + turn, 0) / (2 * Math.PI));
  if (Math.abs(winding) !== 1 || turns.some((turn) => turn * winding < 0 || Math.abs(turn) >= Math.PI)) {
    return undefined;
  }

  const outline: AltiumPt[] = [];
  for (let i = 0; i < ring.length; i++) {
    const center = ring[i]!;
    const turn = turns[i]!;
    const start = directions[(i + ring.length - 1) % ring.length]! - winding * Math.PI / 2;
    const steps = Math.max(1, Math.ceil(Math.abs(turn) * gapMm / arcResolutionMm));
    if (!Number.isSafeInteger(steps)) return undefined;
    const step = turn / steps;
    // 采样点是相邻切线的交点，因此使用外接半径。
    const radius = gapMm / Math.cos(step / 2);
    for (let k = 0; k <= (turn === 0 ? 0 : steps); k++) {
      const angle = start + k * step;
      outline.push({
        xMm: center.xMm + radius * Math.cos(angle),
        yMm: center.yMm + radius * Math.sin(angle),
        isArc: false,
        cxMm: 0,
        cyMm: 0,
        radiusMm: 0,
        clockwise: false,
      });
    }
  }
  return outline;
}
