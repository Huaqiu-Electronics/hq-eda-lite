import type { AltiumPt } from "../types.js";

/** 非相邻边相触也可能形成多个环。按左端排序，仅检查横向投影重叠的线段。 */
function maskRingIntersects(ring: readonly AltiumPt[]): boolean {
  const n = ring.length;
  const edges = ring.map((a, i) => {
    const b = ring[(i + 1) % n]!;
    return { i, a, b, left: Math.min(a.xMm, b.xMm), right: Math.max(a.xMm, b.xMm) };
  }).sort((a, b) => a.left - b.left);
  const side = (a: AltiumPt, b: AltiumPt, c: AltiumPt) =>
    (b.xMm - a.xMm) * (c.yMm - a.yMm) - (b.yMm - a.yMm) * (c.xMm - a.xMm);
  for (let k = 0; k < n; k++) {
    const { i, a, b, right } = edges[k]!;
    for (let l = k + 1; l < n; l++) {
      const { i: j, a: c, b: d, left } = edges[l]!;
      if (left > right) break;
      if ((i + 1) % n === j || (j + 1) % n === i) continue;
      // 共线时还要检查纵向投影，不能把同一直线上的分离线段当作相交。
      if (Math.max(c.yMm, d.yMm) < Math.min(a.yMm, b.yMm) ||
          Math.max(a.yMm, b.yMm) < Math.min(c.yMm, d.yMm)) continue;
      if (side(a, b, c) * side(a, b, d) <= 0 && side(c, d, a) * side(c, d, b) <= 0) return true;
    }
  }
  return false;
}

/**
 * 单环偏移自交时，用每条边的扫掠面与原面并集表示外扩。
 * 两个半圆按 ARCRESOLUTION 以四段为一组离散。首尾点沿法线，直边与端帽连续。
 */
export function maskEdgeSweep(a: AltiumPt, b: AltiumPt, gap: number, resolution: number): AltiumPt[] | undefined {
  if (!(gap > 0 && resolution > 0) || (a.xMm === b.xMm && a.yMm === b.yMm)) return undefined;
  const groups = Math.ceil(Math.PI * gap / (4 * resolution));
  if (!(groups >= 1 && groups <= (0x7fffffff - 2) / 8)) return undefined;
  const count = 4 * groups;
  const step = Math.PI / count;
  const radius = gap / Math.cos(step / 2);
  const normal = Math.atan2(b.yMm - a.yMm, b.xMm - a.xMm) + Math.PI / 2;
  const ring: AltiumPt[] = [];
  // 两端绕同一方向走半圈，闭合边由正式区域表补齐。
  for (const [end, center] of [a, b].entries()) {
    for (let k = 0; k <= count; k++) {
      const angle = normal + Math.PI * end + k * step;
      ring.push({
        xMm: center.xMm + radius * Math.cos(angle),
        yMm: center.yMm + radius * Math.sin(angle),
        isArc: false, cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false,
      });
    }
  }
  return ring;
}

/** 直边区域的阻焊外扩。圆角以源 ARCRESOLUTION 定段，每段与半径 gapMm 的圆相切。 */
export function offsetLinearMaskRegion(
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

  // 总转角给出绕向，局部反向的顶点为凹角。
  const directions = ring.map((point, i) => {
    const next = ring[(i + 1) % ring.length]!;
    return Math.atan2(next.yMm - point.yMm, next.xMm - point.xMm);
  });
  const turns = directions.map((angle, i) => {
    const delta = angle - directions[(i + ring.length - 1) % ring.length]!;
    return Math.atan2(Math.sin(delta), Math.cos(delta));
  });
  const winding = Math.round(turns.reduce((sum, turn) => sum + turn, 0) / (2 * Math.PI));
  if (Math.abs(winding) !== 1 || turns.some((turn) => Math.abs(turn) >= Math.PI)) {
    return undefined;
  }

  const outline: AltiumPt[] = [];
  let concave = false;
  for (let i = 0; i < ring.length; i++) {
    const center = ring[i]!;
    const turn = turns[i]!;
    const start = directions[(i + ring.length - 1) % ring.length]! - winding * Math.PI / 2;
    const steps = Math.max(1, Math.ceil(Math.abs(turn) * gapMm / arcResolutionMm));
    if (!Number.isSafeInteger(steps)) return undefined;
    const step = turn / steps;
    // 采样点是相邻切线的交点，因此使用外接半径。
    const radius = gapMm / Math.cos(step / 2);
    if (turn * winding < 0) {
      // 凹角处两条偏移边在外法线的角平分线上相交，不生成反向圆弧。
      concave = true;
      const mid = start + turn / 2;
      const distance = radius / Math.cos(turn / 2);
      outline.push({
        ...center,
        xMm: center.xMm + distance * Math.cos(mid),
        yMm: center.yMm + distance * Math.sin(mid),
      });
      continue;
    }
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
  // 狭槽闭合时改用原面加边扫掠面，不能截取其中一个岛。
  if (concave && (maskRingIntersects(ring) || maskRingIntersects(outline))) return undefined;
  return outline;
}

/**
 * 反向重合的直边可能是单环记录中连接外环与孔的切口。
 * 仅当切口两侧是严格包含、方向相反的凸环时拆开，其他拓扑交给原路径。
 * 在源坐标上匹配切口，不能把绘图取整后重合的窄槽当成孔。
 */
export function splitMaskBridge(points: AltiumPt[], linearize: (ring: AltiumPt[], hole: boolean) => AltiumPt[]) {
  const same = (a: AltiumPt, b: AltiumPt) => a.xMm === b.xMm && a.yMm === b.yMm;
  const n = points.length;
  if (n < 6) return;
  const ring = points.slice();
  if (same(ring[0]!, ring[n - 1]!)) ring[0] = ring.pop()!;
  const edges = new Map<string, number>();
  const key = (a: AltiumPt, b: AltiumPt) => [a.xMm, a.yMm, b.xMm, b.yMm].join(",");
  // 沿一个方向检查所有半平面。外环可以有共线点，孔不允许接触外边界。
  const inside = (polygon: AltiumPt[], samples: AltiumPt[], sign: number, strict: boolean) =>
    polygon.every((a, i) => {
      const b = polygon[(i + 1) % polygon.length]!;
      if (a.isArc || same(a, b)) return false;
      return samples.every(p => {
        const cross = sign * ((b.xMm-a.xMm)*(p.yMm-a.yMm) - (b.yMm-a.yMm)*(p.xMm-a.xMm));
        return strict ? cross > 0 : cross >= 0;
      });
    });
  for (let i = 0; i < ring.length; ++i) {
    const a = ring[i]!, b = ring[(i+1) % ring.length]!;
    if (b.isArc || same(a, b)) continue;
    const j = edges.get(key(b, a));
    edges.set(key(a, b), i);
    if (j === undefined) continue;
    // 端点携带到达弧，切掉两条连接边时保留真实轮廓最后的到达点。
    const first = ring.slice(j+2, i+1);
    const second = ring.slice(i+2).concat(ring.slice(0, j+1));
    if (i === ring.length-1) second.shift();
    for (const [outer, inner] of [[first, second], [second, first]] as const) {
      const boundary = linearize(outer, false), hole = linearize(inner, true);
      if (boundary.length < 3 || hole.length < 3) continue;
      for (const sign of [-1, 1]) {
        if (inside(boundary, hole, sign, true) && inside(boundary, boundary, sign, false)
            && inside(hole, hole, -sign, false) && !maskRingIntersects(boundary) && !maskRingIntersects(hole)) {
          return { boundary, hole };
        }
      }
    }
  }
}
