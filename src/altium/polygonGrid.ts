/** Polygon 的源网格为 1/10000 mil。仅在精确可逆时去除纯直线环的反向重叠边。 */
import type { AltiumPt } from "./types.js";
import { auToMmRaw, type PropMap } from "./util.js";

type Vertex = { x: bigint; y: bigint };

// 先读整数 AU，禁止用出图的五位毫米小数或距离容差判断共线。
function exactAu(text: string | undefined): bigint | null {
  const match = /^([+-]?)(\d+)(?:\.(\d{0,4}))?mils?$/i.exec(text?.trim() ?? "");
  if (!match) return null;
  const au = BigInt(match[1]! + match[2]! + (match[3] ?? "").padEnd(4, "0"));
  return au >= -2147483647n && au <= 2147483647n ? au : null;
}

function same(a: Vertex, b: Vertex): boolean {
  return a.x === b.x && a.y === b.y;
}

// 两条非零边恰好共线且反向才抵消。BigInt 保留 32 位坐标差相乘的全部有效位。
function retraces(a: Vertex, b: Vertex, c: Vertex): boolean {
  const x = b.x - a.x, y = b.y - a.y;
  const u = c.x - b.x, v = c.y - b.y;
  return x * v === y * u && x * u + y * v < 0n;
}

/** 弧段、非 mil 或更高精度输入留给常规 VX 解码器。仅在整环确认后发布。 */
export function polygonGrid(props: PropMap): AltiumPt[] | null {
  const points: Vertex[] = [];
  for (let i = 0; props.has("VX" + i); ++i) {
    if (Number(props.get("KIND" + i) ?? "0") !== 0) return null;
    const x = exactAu(props.get("VX" + i)), y = exactAu(props.get("VY" + i));
    if (x === null || y === null) return null;
    const point = { x, y };
    while (points.length >= 2 && retraces(points[points.length - 2]!, points[points.length - 1]!, point)) {
      points.pop();
    }
    if (!points.length || !same(points[points.length - 1]!, point)) points.push(point);
  }
  // 闭合处也抵消反向部分。保留原始起点次序、绕向和全部非零面积边。
  let first = 0, end = points.length;
  while (end - first >= 3) {
    const a = points[first]!, b = points[end - 1]!;
    if (same(a, b) || retraces(points[end - 2]!, b, a)) --end;
    else if (retraces(b, a, points[first + 1]!)) ++first;
    else break;
  }
  // 空环由写入侧统一拦截。解析阶段保留 Polygon 占位，避免后续岛的索引移位。
  if (end - first < 3) return null;
  return points.slice(first, end).map(({ x, y }) => ({
    xMm: auToMmRaw(Number(x)), yMm: auToMmRaw(Number(y)),
    isArc: false, cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false,
  }));
}
