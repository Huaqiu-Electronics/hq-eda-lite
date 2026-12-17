import { type Element } from "@xmldom/xmldom";
import { boardError } from "../board/boardEdit";
import { checkedOutline } from "../board/padOutline";

type Point = { x: number; y: number };
const invalid = () => boardError(400, "PSK 需要一条有效的闭合 ShapeSymbol 轮廓");
const tau = Math.PI * 2;

/** SVG 椭圆弧端点转中心参数。内部坐标为毫米，采样使用 V5 的 0.005 mm 弦高与 15 度上限。 */
function appendArc(points: Point[], end: Point, rx: number, ry: number, rotation: number, large: number, sweep: number) {
  if (![0, 1].includes(large) || ![0, 1].includes(sweep)) throw invalid();
  const start = points.at(-1)!;
  if (!rx || !ry) { points.push(end); return; }
  const cos = Math.cos(rotation), sin = Math.sin(rotation);
  const dx = (start.x - end.x) / 2, dy = (start.y - end.y) / 2;
  const x = cos * dx + sin * dy, y = -sin * dx + cos * dy;
  // 半轴不足以连接两端时按 SVG 规范等比放大，再按长弧和方向选择圆心。
  const scale = Math.max(1, Math.hypot(x / rx, y / ry));
  rx *= scale; ry *= scale;
  const q = (x / rx) ** 2 + (y / ry) ** 2;
  if (!q) throw invalid();
  const factor = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, 1 / q - 1));
  const u = factor * rx * y / ry, v = -factor * ry * x / rx;
  const cx = cos * u - sin * v + (start.x + end.x) / 2;
  const cy = sin * u + cos * v + (start.y + end.y) / 2;
  const a = Math.atan2((y - v) / ry, (x - u) / rx);
  let delta = Math.atan2((-y - v) / ry, (-x - u) / rx) - a;
  if (sweep && delta < 0) delta += tau;
  if (!sweep && delta > 0) delta -= tau;
  const step = 2 * Math.acos(Math.max(-1, 1 - .005 / Math.max(rx, ry)));
  const count = Math.ceil(Math.abs(delta) / Math.min(step, Math.PI / 12));
  if (!Number.isFinite(count) || count > 4096) throw invalid();
  for (let i = 1; i < count; i++) {
    const t = a + delta * i / count;
    points.push({ x: cx + cos * rx * Math.cos(t) - sin * ry * Math.sin(t),
      y: cy + sin * rx * Math.cos(t) + cos * ry * Math.sin(t) });
  }
  points.push(end);
  return { cx, cy, rx, ry, delta };
}

/** 支持绝对和相对 M/L/H/V/A/Z，以及 Polygon 顶点列表。全圆保留参数，不经折线回写。 */
export function pskOutline(el: Element, scale: number) {
  const symbol = el.getElementsByTagName("ShapeSymbol")[0];
  if (!symbol) throw invalid();
  const unit = symbol.getElementsByTagName("Units")[0]?.getAttribute("Type")?.toLowerCase();
  if (unit) {
    const factor = new Map([["dbu", 1e-6], ["mil", .0254], ["mils", .0254], ["mm", 1], ["millimeter", 1]]).get(unit);
    if (!factor) throw invalid();
    scale = factor;
  }
  const paths = [...Array.from(symbol.getElementsByTagName("Path")), ...Array.from(symbol.getElementsByTagName("Polygon"))];
  if (paths.length !== 1) throw invalid();
  const path = paths[0];
  const origin = (key: string) => (Number(symbol.getAttribute(key)) + Number(path.getAttribute(key))) * scale;
  const ox = origin("OriginX"), oy = origin("OriginY");
  const d = path.tagName === "Path" ? path.getAttribute("D") : "M " + path.getAttribute("Points") + " Z";
  // 保留所有非分隔符，遇到不支持的指令时明确拒绝，防止漏读曲线。
  const tokens = d?.match(/[-+]?(?:\d*\.\d+|\d+\.?\d*)(?:[eE][-+]?\d+)?|[^\s,]/g) ?? [];
  if (!/^m$/i.test(tokens[0]) || !/^z$/i.test(tokens.at(-1) ?? "")) throw invalid();
  let i = 0, command = "";
  const take = () => {
    const n = Number(tokens[i++]);
    if (!Number.isFinite(n)) throw invalid();
    return n;
  };
  const points: Point[] = [];
  let circle: ReturnType<typeof appendArc>, arcOnly = true, total = 0;
  while (i < tokens.length - 1) {
    if (/^[a-z]$/i.test(tokens[i])) command = tokens[i++];
    const k = command.toUpperCase(), relative = command !== k;
    if (!["M", "L", "H", "V", "A"].includes(k) || (k === "M" && points.length)) throw invalid();
    // 相对坐标以当前命令开始位置为基准，横纵指令只改变一个轴。
    const prev = points.at(-1) ?? { x: 0, y: 0 };
    const coord = (old: number) => take() * scale + (relative ? old : 0);
    if (k === "A") {
      const rx = Math.abs(take()) * scale, ry = Math.abs(take()) * scale;
      const angle = take() * Math.PI / 180, large = take(), sweep = take();
      const arc = appendArc(points, { x: coord(prev.x), y: coord(prev.y) }, rx, ry, angle, large, sweep);
      // 只有同心等径且完整绕行一圈的圆弧组合可还原为参数圆。
      if (!arc || Math.abs(arc.rx - arc.ry) > 2e-6 || (circle &&
          Math.max(Math.abs(circle.cx - arc.cx), Math.abs(circle.cy - arc.cy), Math.abs(circle.rx - arc.rx)) > 2e-6))
        arcOnly = false;
      if (arc) { circle ??= arc; total += Math.abs(arc.delta); }
    } else {
      if (k !== "M") arcOnly = false;
      points.push({ x: k === "V" ? prev.x : coord(prev.x), y: k === "H" ? prev.y : coord(prev.y) });
      if (k === "M") command = relative ? "l" : "L";
    }
    if (points.length > 16384) throw invalid();
  }
  const first = points[0], last = points.at(-1)!;
  if (!first || !Number.isFinite(ox + oy)) throw invalid();
  const closed = Math.hypot(first.x - last.x, first.y - last.y) < 1e-7;
  if (closed && circle && arcOnly && Math.abs(total - tau) < .001)
    return { circle: { x: circle.cx + ox, y: circle.cy + oy, diameter: circle.rx * 2 } };
  // 复用工程整数轮廓的自交和退化检查，避免带入重复闭合顶点。
  if (closed) points.pop();
  return { points: checkedOutline(points.map(p => ({ x: p.x + ox, y: p.y + oy }))), xml: symbol.toString() };
}
