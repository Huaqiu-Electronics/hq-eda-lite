/** 将 KiCad 自定义焊盘的有向原语和锚区转换为局部整数纳米轮廓。 */
import { fractureIsland, type IPt } from "./fractureRing";
import type { KicadArc } from "./types";
import { atomAt, child, head, prop1, type KicadNode } from "./sexp";
import { calcArcCenterIu, kiRound, mmToIu, iuToMm } from "./kicadGerberPlot";
import { kicadInflatePathsRoundMm, padUnionMm, KICAD_ARC_HIGH_DEF_IU as accuracy, type Pt2 } from "./kicadClipperSync";
import { kicadCircleRing, kicadOvalRing } from "./customPadUnion";

const turn = 2 * Math.PI;
const mm = (x: number, y: number) => ({ x: iuToMm(kiRound(x)), y: iuToMm(kiRound(y)) });
const iu = (node: KicadNode) => ({
  x: mmToIu(Number(atomAt(node, 1))), y: mmToIu(Number(atomAt(node, 2))),
});

function count(radius: number, error: number, angle: number) {
  const step = Math.min(Math.PI / 4, 2 * Math.acos(Math.max(-1, 1 - error / Math.max(1, radius))));
  return Math.max(2, kiRound(Math.abs(angle) / step));
}

function delta(radius: number, sides: number) {
  return kiRound(Math.abs(radius * (1 - 1 / Math.cos(Math.PI / Math.max(3, sides)))));
}

/** KiCad SEG::Distance 先取有限线段上的最近点，平方距离舍入后取整数平方根。 */
function segmentDistance(a: Pt2, m: Pt2, b: Pt2) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const x = m.x - a.x, y = m.y - a.y;
  const dot = x * dx + y * dy, squared = dx * dx + dy * dy;
  const d2 = dot <= 0 ? x * x + y * y
    : dot >= squared ? (m.x - b.x) ** 2 + (m.y - b.y) ** 2
    : x * x + y * y - dot * dot / squared;
  return Math.trunc(Math.sqrt(Math.round(Math.max(0, d2))));
}

/** pts 中的 arc 对应 SHAPE_LINE_CHAIN::Append，首尾使用原点，中间取半步角。 */
function chainArc(a: Pt2, m: Pt2, b: Pt2): Pt2[] {
  const d = calcArcCenterIu(a.x, a.y, m.x, m.y, b.x, b.y);
  const limit = (x: number) => kiRound(Math.max(-2147483548, Math.min(2147483547, x)));
  const x = limit(d.x), y = limit(d.y);
  const start = Math.atan2(a.y - y, a.x - x);
  const radius = Math.hypot(a.x - x, a.y - y);
  const dx = b.x - a.x, dy = b.y - a.y;
  const cross = (m.x - a.x) * dy - (m.y - a.y) * dx;
  let sweep = Math.atan2(b.y - y, b.x - x) - start;
  if (!dx && !dy) sweep = turn;
  else if (cross > 0 && sweep < 0) sweep += turn;
  else if (cross < 0 && sweep > 0) sweep -= turn;
  const height = segmentDistance(a, m, b);
  const error = accuracy / 5;
  const points = [mm(a.x, a.y)];
  if (sweep && radius >= error / 2 && height >= error / 2) {
    const n = count(Math.trunc(radius), error, sweep);
    const r = radius + delta(Math.trunc(radius), Math.trunc(n * turn / Math.abs(sweep))) / 2;
    for (let i = 0; i < n; i++) {
      const angle = start + sweep * (i + 0.5) / n;
      points.push(mm(x + r * Math.cos(angle), y + r * Math.sin(angle)));
    }
  }
  points.push(mm(b.x, b.y));
  return points;
}

/** 独立 gr_arc 是有宽度的笔画，用弦长和弓高确定内外弧，两个端帽为内接半圆。 */
function stroke(a: Pt2, m: Pt2, b: Pt2, width: number): Pt2[] | undefined {
  const cross = (m.x - a.x) * (b.y - a.y) - (m.y - a.y) * (b.x - a.x);
  const distance = segmentDistance(a, m, b);
  if (distance <= 1 || cross === 0) {
    const diameter = width + (distance <= 1 ? distance : 0);
    return kicadOvalRing(iuToMm(a.x), iuToMm(a.y), iuToMm(b.x), iuToMm(b.y), iuToMm(diameter));
  }
  if (cross < 0) [a, b] = [b, a];
  const dx = b.x - a.x, dy = b.y - a.y;
  const len = Math.hypot(dx, dy);
  if (!len) return;
  const h = Math.abs(cross) / len;
  const r = (len * len / 4 + h * h) / (2 * h);
  const rad = Math.trunc(width / 2);
  const x = (a.x + b.x) / 2 - dy / len * (r - h);
  const y = (a.y + b.y) / 2 + dx / len * (r - h);
  const start = Math.atan2(a.y - y, a.x - x), end = Math.atan2(b.y - y, b.x - x);
  const angle = 2 * Math.asin(Math.min(1, len / (2 * r)));
  const sweep = h > r ? turn - angle : angle;
  const pts: Pt2[] = [];
  function arc(cx: number, cy: number, radius: number, from: number, span: number, outside = false) {
    const size = kiRound(radius);
    const n = size >= accuracy ? count(size, accuracy, span) + 1 : 2;
    const point = (i: number, rr: number) => {
      const u = from + span * i / n;
      pts.push(mm(cx + rr * Math.cos(u), cy + rr * Math.sin(u)));
    };
    point(0, radius);
    if (outside) {
      const rr = radius + delta(size, kiRound(n * turn / Math.abs(span)));
      for (let i = 0; i < n; i++) point(i + 0.5, rr);
    } else for (let i = 1; i < n; i++) point(i, radius);
    point(n, radius);
  }
  arc(a.x, a.y, rad, start - Math.PI, Math.PI);
  arc(x, y, r + rad, start, sweep);
  arc(b.x, b.y, rad, end, Math.PI);
  if (r > rad) arc(x, y, r - rad, end, -sweep, true);
  return pts;
}

function arcPoints(node: KicadNode, width?: number) {
  const s = child(node, "start"), m = child(node, "mid"), e = child(node, "end");
  if (!s || !m || !e) return;
  return width === undefined ? chainArc(iu(s), iu(m), iu(e)) : stroke(iu(s), iu(m), iu(e), width);
}

/** 实心矩形含原始面和四条带圆帽的边，不能用外扩包围盒代替。 */
function rectangle(part: KicadNode, width: number, rings: Pt2[][]): boolean {
  const s = child(part, "start"), e = child(part, "end");
  if (!s || !e || prop1(part, "fill") !== "yes" || width < 0 || Number(prop1(part, "radius") || 0) !== 0) return false;
  const a = iu(s), b = iu(e);
  if (a.x === b.x || a.y === b.y) return false;
  const face = [mm(a.x, a.y), mm(b.x, a.y), mm(b.x, b.y), mm(a.x, b.y)];
  rings.push(face);
  if (width > 0) {
    for (let i = 0; i < 4; ++i) {
      const p = face[i], q = face[(i + 1) % 4];
      const edge = kicadOvalRing(p.x, p.y, q.x, q.y, iuToMm(width));
      if (edge.length < 3) return false;
      rings.push(edge);
    }
  }
  return true;
}

/** 先按整数半径离散圆盘或圆环，返回外缘，孔交给同一原语的并集输入。 */
function disk(part: KicadNode, width: number, holes: Map<Pt2[], Pt2[][]>) {
  const c = child(part, "center"), e = child(part, "end");
  if (!c || !e || width < 0) return;
  const a = iu(c), b = iu(e);
  const distance = Math.hypot(b.x - a.x, b.y - a.y);
  const centerRadius = Math.max(1, kiRound(Math.min(distance, 2147483647 / 2)));
  const half = Math.trunc(width / 2);
  // 孔径仅由原始半径和整除后的半线宽决定，1 nm 的正内半径仍是孔。
  const inner = centerRadius - half;
  const solid = ["yes", "solid", "true"].includes(prop1(part, "fill")) || inner <= 0;
  if (!solid && width === 0) return;
  // 奇数纳米的环宽将余量放在外侧。原语和锚盘的外缘都使用内接圆。
  const radius = solid ? centerRadius + half : inner + width;
  const outer = kicadCircleRing(iuToMm(2 * radius)).map(p => mm(a.x + mmToIu(p.x), a.y + mmToIu(p.y)));
  if (!solid) {
    // TransformCircleToPolygon 的外切孔先按原半径选段数，再加外切补偿。
    const sides = Math.ceil(count(inner, accuracy, turn) / 8) * 8;
    const r = inner + delta(inner, sides);
    const hole: Pt2[] = [];
    // 以半步角起笔，在局部坐标舍入之后再平移到整数圆心。
    for (let i = 0; i < sides; ++i) {
      const angle = (i + .5) * turn / sides;
      hole.push(mm(a.x + kiRound(r * Math.cos(angle)), a.y - kiRound(r * Math.sin(angle))));
    }
    holes.set(outer, [hole]);
  }
  return outer;
}

/** 单个原语可有圆弧和真实笔宽，不按顶点数或面积推断其类型。 */
function primitive(part: KicadNode, width: number, parseArc: ReadArc): Pt2[] | undefined {
  if (head(part) === "gr_arc" && width > 0) {
    if (child(part, "mid")) return arcPoints(part, width);
    const arc = parseArc(part, true);
    if (arc?.mxMm == null || arc.myMm == null) return;
    const point = (x: number, y: number) => ({ x: mmToIu(x), y: mmToIu(y) });
    return stroke(point(arc.x1Mm, arc.y1Mm), point(arc.mxMm, arc.myMm),
      point(arc.x2Mm, arc.y2Mm), width);
  }
  if (head(part) === "gr_line" && width > 0) {
    const s = child(part, "start"), e = child(part, "end");
    if (!s || !e) return;
    const a = iu(s), b = iu(e);
    return kicadOvalRing(iuToMm(a.x), iuToMm(a.y), iuToMm(b.x), iuToMm(b.y), iuToMm(width));
  }
  if (head(part) !== "gr_poly" || prop1(part, "fill") !== "yes" || width < 0) return;
  const pts = child(part, "pts");
  if (!pts) return;
  const ring: Pt2[] = [];
  for (const node of pts.kids) {
    if (!node.isList) continue;
    if (head(node) === "xy") {
      const p = iu(node);
      ring.push(mm(p.x, p.y));
    } else if (head(node) === "arc") {
      const arc = arcPoints(node);
      if (!arc) return;
      ring.push(...arc);
    } else return;
  }
  const half = Math.trunc(width / 2);
  if (!half || ring.length < 3) return ring;
  const expanded = kicadInflatePathsRoundMm([{ outer: ring, holes: [] }], iuToMm(half));
  if (expanded.length === 1) return expanded[0];
}

type ReadArc = (node: KicadNode, withLegacyMid: boolean) => KicadArc | undefined;

/** Clipper 并集的外环为正，孔为负。多个外环不能丢弃任意一个。 */
export function linkedFace(paths: Pt2[][]): Pt2[] | undefined {
  const holes: IPt[][] = [];
  let outer: IPt[] | undefined;
  for (const path of paths) {
    const points = path.map(p => ({ x: mmToIu(p.x), y: mmToIu(p.y) }));
    let area = 0n;
    for (const [i, p] of points.entries()) {
      const q = points[(i + 1) % points.length];
      area += BigInt(p.x) * BigInt(q.y) - BigInt(q.x) * BigInt(p.y);
    }
    if (area < 0n) holes.push(points);
    else if (!area || outer) return;
    else outer = points;
  }
  if (outer) return fractureIsland(outer, holes)?.map(p => mm(p.x, p.y));
}

/** 单岛的孔以零宽往返桥表示，多岛及未支持的原语交给复合路径。 */
export function padFace(primitives: KicadNode, anchor: string, w: number, h: number,
  readWidth: (p: KicadNode, fallback: number) => number, parseArc: ReadArc): Pt2[] | undefined {
  if ((anchor !== "rect" && anchor !== "circle") || w <= 0 || h <= 0) return;
  const width = mmToIu(w), height = mmToIu(h);
  const x = -Math.trunc(width / 2), y = -Math.trunc(height / 2);
  const rings = [anchor === "circle" ? kicadCircleRing(w)
    : [mm(x, y), mm(x + width, y), mm(x + width, y + height), mm(x, y + height)]];
  // 以原语自身的外环作键，几何相同的两个圆也各自携带内孔。
  const holes = new Map<Pt2[], Pt2[][]>();
  for (const part of primitives.kids) {
    if (!part.isList) continue;
    const widthIu = mmToIu(readWidth(part, 0));
    if (head(part) === "gr_rect") {
      if (!rectangle(part, widthIu, rings)) return;
      continue;
    }
    const path = head(part) === "gr_circle" ? disk(part, widthIu, holes) : primitive(part, widthIu, parseArc);
    if (!path || path.length < 3) return;
    rings.push(path);
  }
  if (rings.length === 1) return;
  const out = padUnionMm(rings, holes);
  if (out.length === 1 && out[0].length >= 3) return out[0];
  if (out.length > 1) return linkedFace(out);
}
