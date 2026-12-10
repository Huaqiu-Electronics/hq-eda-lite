import { CurveMath } from "./curveMath";
import type { CurveEdge, CurvePoint, CurveSet } from "./curveTypes";
import { ENGINEERING_ERROR_DBU, engineeringArcCount, engineeringRound } from "./engineeringPrecision";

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
