import { CurveMath } from "./curveMath";
import { signedDoubleArea } from "./engineeringOutput";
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
    const start = this.disk(a, width), end = this.disk(b, width);
    if (start && end) return [body, start, end];
  }

  disk(center: CurvePoint, width: number) {
    if (width < 16) return;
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
    const cap: number[] = [];
    for (let i = 0; i < offsets.length; i += 2)
      cap.push(engineeringRound(center.x + offsets[i]), engineeringRound(center.y + offsets[i + 1]));
    if (cap[0] !== cap[cap.length - 2] || cap[1] !== cap[cap.length - 1]) return;
    cap.length -= 2;
    for (let j = 2; j < cap.length; j += 2)
      if (cap[j] === cap[j - 2] && cap[j + 1] === cap[j - 1]) return;
    return cap;
  }
}

/** 纯值中心线与原端帽；扩张量不改变端帽类别。 */
export type StrokePath = {
  edges: CurveEdge[];
  halfWidth: number;
  closed: boolean;
  startCap: "round" | "butt";
  endCap: "round" | "butt";
};

export function engineeringStroke(edge: CurveEdge, width: number, error = ENGINEERING_ERROR_DBU): CurveSet {
  return engineeringPathStroke({ edges: [edge], halfWidth: width, closed: false, startCap: "round", endCap: "round" }, width, error);
}

/** V5 EngStroke：解析扩宽段带、圆接头及独立端帽，然后一次求并。 */
export function engineeringPathStroke(path: StrokePath, width: number, error = ENGINEERING_ERROR_DBU,
  output?: { caps: StraightStroke; paths: number[][] }): CurveSet {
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
    const area = signedDoubleArea(outer);
    if (!area) return;
    if (!output) parts.push({ outer: area > 0n ? outer : math.reverseRing(outer), holes: [] });
    else {
      // 与 reverseRing 相同，负环反向后仍从原首点起步。
      const xy = [unique[0].x, unique[0].y];
      for (let i = 1; i < unique.length; i++) {
        const p = unique[area > 0n ? i : unique.length - i];
        xy.push(p.x, p.y);
      }
      output.paths.push(xy);
    }
  };
  const line = (a: CurvePoint, b: CurvePoint, radius: number) => {
    const dx = b.x - a.x, dy = b.y - a.y, length = Math.hypot(dx, dy);
    if (!(length > 0)) throw new Error("copper.native_track_zero");
    const x = -dy / length, y = dx / length, nx = x * radius, ny = y * radius;
    polygon([{ x: a.x + nx, y: a.y + ny }, { x: b.x + nx, y: b.y + ny },
      { x: b.x - nx, y: b.y - ny }, { x: a.x - nx, y: a.y - ny }]
      .map(p => ({ x: engineeringRound(p.x), y: engineeringRound(p.y) })));
    return { x, y };
  };
  const disk = (point: CurvePoint, radius: number) => {
    const cap = output?.caps.disk(point, radius);
    if (cap) { output!.paths.push(cap); return; }
    if (radius > 0) polygon(trace(point, radius, 0, 2 * Math.PI, true));
  };
  const cap = (end: CurvePoint, normal: CurvePoint, kind: StrokePath["startCap"]) => {
    if (kind === "round") return disk(end, width);
    const delta = width - path.halfWidth;
    if (!delta) return;
    // 原平头端面的 Minkowski 和：纵向只增加 delta，端角也只使用 delta 半径。
    const x = normal.x * path.halfWidth, y = normal.y * path.halfWidth;
    const a = { x: end.x + x, y: end.y + y }, b = { x: end.x - x, y: end.y - y };
    line(a, b, delta);
    disk(a, delta);
    disk(b, delta);
  };
  for (const [i, edge] of path.edges.entries()) {
    let head: CurvePoint, tail: CurvePoint;
    if (!edge.center) {
      head = tail = line(edge.a, edge.b, width);
    } else {
      const radius = edge.radius!, sweep = math.sweep(edge);
      const start = Math.atan2(edge.a.y - edge.center.y, edge.a.x - edge.center.x);
      const end = Math.atan2(edge.b.y - edge.center.y, edge.b.x - edge.center.x);
      head = { x: Math.cos(start), y: Math.sin(start) };
      tail = { x: Math.cos(end), y: Math.sin(end) };
      const outer = trace(edge.center, radius + width, start, sweep, true);
      if (radius > width) outer.push(...trace(edge.center, radius - width, start + sweep, -sweep, false));
      else outer.push({ x: engineeringRound(edge.center.x), y: engineeringRound(edge.center.y) });
      polygon(outer);
      if (width > radius) polygon([...trace(edge.center, width - radius, start + Math.PI, sweep, true),
        { x: engineeringRound(edge.center.x), y: engineeringRound(edge.center.y) }]);
    }
    if (i > 0 || path.closed) disk(edge.a, width);
    else cap(edge.a, head, path.startCap);
    if (!path.closed && i === path.edges.length - 1) cap(edge.b, tail, path.endCap);
  }
  return parts;
}
