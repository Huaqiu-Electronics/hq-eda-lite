import { CurveMath } from "./curveMath";
import type { CurveEdge, CurvePoint, CurveSet } from "./curveTypes";
import { ENGINEERING_ERROR_DBU, engineeringArcCount, engineeringRound } from "./engineeringPrecision";

/** 直线段的 Clipper 输入。仅缓存未经平移和取整的圆帽相对坐标；
 * 先加中心再按原算法取整，保证半 DBU、负坐标和最后一个采样点与 EngStroke 一致。 */
export class StraightStroke {
  private readonly caps = new Map<number, number[]>();
  constructor(private readonly error: number) {}

  paths(edge: CurveEdge, width: number): number[][] | undefined {
    if (edge.center || width < 16) return;
    const { a, b } = edge, dx = b.x - a.x, dy = b.y - a.y, length = Math.hypot(dx, dy);
    // 对很短的线段或很细的线，端点取整可能合并顶点，交给原路径去重和验向。
    if (!(length >= 16)) return;
    const nx = -dy / length * width, ny = dx / length * width;
    // 原矩形按负方向构建后 reverseRing，反向仍从 a + n 开始。退化情况交给通用路径。
    const body = [a.x + nx, a.y + ny, a.x - nx, a.y - ny,
      b.x - nx, b.y - ny, b.x + nx, b.y + ny].map(engineeringRound);
    let offsets = this.caps.get(width);
    if (!offsets) {
      const sweep = 2 * Math.PI, count = engineeringArcCount(width, sweep, this.error);
      if (count > 512) return;
      const radius = width / Math.cos(sweep / (2 * count));
      offsets = [];
      for (let i = 0; i <= count; i++) {
        const t = sweep * i / count;
        offsets.push(radius * Math.cos(t), radius * Math.sin(t));
      }
      if (this.caps.size === 128) this.caps.delete(this.caps.keys().next().value!);
      this.caps.set(width, offsets);
    }
    const result = [body];
    for (const center of [a, b]) {
      const cap: number[] = [];
      for (let i = 0; i < offsets.length; i += 2)
        cap.push(engineeringRound(center.x + offsets[i]), engineeringRound(center.y + offsets[i + 1]));
      if (cap[0] !== cap[cap.length - 2] || cap[1] !== cap[cap.length - 1]) return;
      cap.length -= 2;
      result.push(cap);
    }
    return result;
  }
}

/** V5 EngStroke 单段 Round 走线：先解析扩宽，再离散外/内边界与圆帽。 */
export function engineeringStroke(edge: CurveEdge, width: number, error = ENGINEERING_ERROR_DBU): CurveSet {
  const math = new CurveMath(), parts: CurveSet = [];
  const trace = (center: CurvePoint, radius: number, angle: number, sweep: number, outside: boolean) => {
    const count = engineeringArcCount(radius, sweep, error);
    const vertexRadius = outside ? radius / Math.cos(Math.abs(sweep) / (2 * count)) : radius;
    return Array.from({ length: count + 1 }, (_, i) => {
      const t = angle + sweep * i / count;
      return { x: engineeringRound(center.x + vertexRadius * Math.cos(t)),
        y: engineeringRound(center.y + vertexRadius * Math.sin(t)) };
    });
  };
  const polygon = (points: CurvePoint[]) => {
    const unique = points.filter((point, i) => !i || point.x !== points[i - 1].x || point.y !== points[i - 1].y);
    if (unique.length > 1 && unique[0].x === unique.at(-1)!.x && unique[0].y === unique.at(-1)!.y) unique.pop();
    if (unique.length < 3) return;
    const outer = math.lines(unique);
    const area = outer.reduce((sum, { a, b }) => sum + BigInt(a.x) * BigInt(b.y) - BigInt(a.y) * BigInt(b.x), 0n);
    if (area) parts.push({ outer: area > 0n ? outer : math.reverseRing(outer), holes: [] });
  };
  if (!edge.center) {
    const dx = edge.b.x - edge.a.x, dy = edge.b.y - edge.a.y, length = Math.hypot(dx, dy);
    if (!(length > 0)) throw new Error("copper.native_track_zero");
    const nx = -dy / length * width, ny = dx / length * width;
    polygon([{ x: edge.a.x + nx, y: edge.a.y + ny }, { x: edge.b.x + nx, y: edge.b.y + ny },
      { x: edge.b.x - nx, y: edge.b.y - ny }, { x: edge.a.x - nx, y: edge.a.y - ny }]
      .map(p => ({ x: engineeringRound(p.x), y: engineeringRound(p.y) })));
  } else {
    const radius = edge.radius, sweep = math.sweep(edge);
    const start = Math.atan2(edge.a.y - edge.center.y, edge.a.x - edge.center.x);
    const outer = trace(edge.center, radius + width, start, sweep, true);
    if (radius > width) outer.push(...trace(edge.center, radius - width, start + sweep, -sweep, false));
    else outer.push({ x: engineeringRound(edge.center.x), y: engineeringRound(edge.center.y) });
    polygon(outer);
    if (width > radius) polygon([...trace(edge.center, width - radius, start + Math.PI, sweep, true),
      { x: engineeringRound(edge.center.x), y: engineeringRound(edge.center.y) }]);
  }
  for (const end of [edge.a, edge.b]) polygon(trace(end, width, 0, 2 * Math.PI, true));
  return parts;
}
