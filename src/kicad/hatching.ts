/** KiCad EDA_SHAPE::UpdateHatching。板坐标中的整数纳米只在 Clipper 接口处换回毫米。 */
import { assembleBaseRingsMm } from "./fillRings";
import { kicadUnionMm, type Pt2 } from "./kicadClipperSync";
import type { KicadBoard, KicadCircle, KicadPoly, KicadPt, KicadText } from "./types";

type Point = [number, number];
type Path = Point[];
const lowError = 20000; // KiCad ARC_LOW_DEF，避让区的弦高。
const highError = 5000; // 图形圆按 ARC_HIGH_DEF 内接。
const round = (v: number) => Math.sign(v) * Math.round(Math.abs(v));
const iu = (mm: number) => round(mm * 1e6);
const mm = ([x, y]: Point): Pt2 => ({ x: x / 1e6, y: y / 1e6 });
const boardPt = ([x, y]: Point): KicadPt => ({ xMm: x / 1e6, yMm: y / 1e6 });

function turn([x, y]: Point, angle: number, [u, v]: Point = [0, 0]): Point {
  const c = Math.cos(angle), s = Math.sin(angle);
  return [u + round(x * c - y * s), v + round(x * s + y * c)];
}

function bounds(path: Path) {
  let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
  for (const [x, y] of path) {
    l = Math.min(l, x); t = Math.min(t, y);
    r = Math.max(r, x); b = Math.max(b, y);
  }
  return { l, t, r, b };
}

/** 半步起角、完整圆段数上取整到八的倍数，保留各轴对称性。 */
function divisions(radius: number, error: number) {
  const angle = Math.acos(Math.max(-1, 1 - error / radius));
  return Math.ceil(Math.max(8, round(Math.PI / angle)) / 8) * 8;
}

function disk(center: Point, radius: number, outside = false): Path {
  const n = divisions(radius, outside ? lowError : highError);
  const r = outside ? round(radius / Math.cos(Math.PI / n)) : radius;
  return Array.from({ length: n }, (_, i) => turn([r, 0], -(2 * i + 1) * Math.PI / n, center));
}

/** TransformOvalToPolygon 先在局部坐标生成圆头、直边切点，再旋转回板坐标。 */
function stroke(a: Point, b: Point, width: number, outside: boolean): Path {
  const r = Math.floor(width / 2);
  if (r <= 0) return [];
  const n = divisions(r, outside ? lowError : width);
  const radius = outside ? round(r / Math.cos(Math.PI / n)) : r;
  const dx = b[0] - a[0], dy = b[1] - a[1], angle = Math.atan2(dy, dx);
  const length = round(Math.hypot(dx, dy));
  const path: Path = [];
  for (const sign of [1, -1]) {
    const x = sign > 0 ? length : 0;
    path.push(turn([x, sign * r], angle, a));
    for (let j = 0; j < n / 2; ++j) {
      const phase = (2 * j + 1) * Math.PI / n;
      path.push(turn([x + sign * round(radius * Math.sin(phase)), sign * round(radius * Math.cos(phase))], angle, a));
    }
    path.push(turn([x, -sign * r], angle, a));
  }
  return path;
}

type Glyph = { o: number; s: number[][] };
/** PCB_TEXT::buildBoundingHull 先取单行 Newstroke 墨迹边界，外扩后再恢复文字朝向。 */
function textHull(text: KicadText, margin: number): Path {
  if (!text.text || text.fontFace || text.text.includes("\n")) return [];
  const { glyphs } = require("@huaqiu/js-gerbv/lib/hershey-newstroke.json") as { glyphs: Record<string, Glyph> };
  const w = iu(text.charWidthMm || text.heightMm), h = iu(text.heightMm), pen = iu(text.thicknessMm);
  let length = 0;
  const marks: Path = [];
  // 每个字形的进宽独立量化，空格本身不扩大墨迹框。
  for (const char of text.text) {
    const glyph = glyphs[char];
    if (!glyph) return [];
    for (const line of glyph.s) {
      for (let j = 0; j < line.length; j += 2) {
        marks.push([length + round(line[j] * w / 21), round((line[j + 1] - 21) * h / 21)]);
      }
    }
    length += round(glyph.o * w / 21);
  }
  if (!marks.length) return [];
  const x = text.textAlign === "left" ? pen / 1.52 : text.textAlign === "right" ? -length - pen / 1.52 : -length / 2;
  const y = h - pen * .052 - h * (text.textBaseline === "middle" ? .585 : text.textBaseline === "bottom" ? 1.17 : 0);
  const { l, t, r, b } = bounds(marks);
  const d = margin + Math.floor(pen / 2) + lowError;
  const rect = [[l - d, t - d], [r + d, t - d], [r + d, b + d], [l - d, b + d]];
  return rect.map(([u, v]) => turn([round(u + x) * (text.mirrored ? -1 : 1), round(v + y)],
    -text.angleDeg * Math.PI / 180, [iu(text.xMm), iu(text.yMm)]));
}

/** 只裁切相交的同层源图形。新生成的填充面不反过来充当障碍。 */
function obstacles(board: KicadBoard, obj: KicadCircle | KicadPoly, boundary: Path, step: number) {
  const box = bounds(boundary), cuts: Path[] = [];
  const hits = (path: Path, delta: number) => {
    const { l, t, r, b } = bounds(path);
    const d = delta + Math.floor(iu(obj.widthMm) / 2);
    return r + d >= box.l && l - d <= box.r && b + d >= box.t && t - d <= box.b;
  };
  const margin = Math.floor(step / 2);
  for (const c of board.circles) {
    if (c === obj || c.layer !== obj.layer) continue;
    const center: Point = [iu(c.cxMm), iu(c.cyMm)], r = iu(c.radiusMm + c.widthMm / 2);
    if (hits([center], r) && (c.filled || r <= margin)) cuts.push(disk(center, r + margin, true));
  }
  for (const l of board.graphics) {
    if (l.layer !== obj.layer) continue;
    const a: Point = [iu(l.x1Mm), iu(l.y1Mm)], b: Point = [iu(l.x2Mm), iu(l.y2Mm)];
    if (hits([a, b], Math.floor(iu(l.widthMm) / 2))) cuts.push(stroke(a, b, iu(l.widthMm) + step, true));
  }
  for (const arc of board.arcs) {
    if (arc.layer !== obj.layer || arc.radiusMm <= 0) continue;
    const c: Point = [iu(arc.cxMm), iu(arc.cyMm)], r = iu(arc.radiusMm), pen = iu(arc.widthMm);
    if (!hits([c], r + Math.floor(pen / 2))) continue;
    // 保留源首尾端点，按源弧向确定扫角，用低精度弦高预算离散避让带。
    let a: Point = [iu(arc.x1Mm), iu(arc.y1Mm)];
    const end: Point = [iu(arc.x2Mm), iu(arc.y2Mm)];
    const start = Math.atan2(a[1] - c[1], a[0] - c[0]);
    let sweep = Math.atan2(end[1] - c[1], end[0] - c[0]) - start;
    if (arc.clockwise && sweep >= 0) sweep -= 2 * Math.PI;
    if (!arc.clockwise && sweep <= 0) sweep += 2 * Math.PI;
    const n = Math.max(1, Math.ceil(Math.abs(sweep) * divisions(r, lowError) / (2 * Math.PI)));
    for (let i = 1; i <= n; i++) {
      const b = i === n ? end : turn([r, 0], start + sweep * i / n, c);
      cuts.push(stroke(a, b, pen + step, true));
      a = b;
    }
  }
  for (const text of board.texts) {
    if (text.layer !== obj.layer) continue;
    const hull = textHull(text, margin);
    if (hull.length && hits(hull, -margin)) cuts.push(hull);
  }
  return cuts;
}

/** 非零绕数先合并避让区，再一次性扣除。外伸的孔不会在图形边界以外产生材料。 */
function difference(outer: Path, cuts: Path[]): Path[] {
  return kicadUnionMm(outer.map(mm), cuts.map(p => p.map(mm))).map(r => r.map(p => [iu(p.x), iu(p.y)] as Point));
}

function grid(outer: Path, cuts: Path[], step: number, width: number) {
  const rotate = (p: Point) => turn(p, Math.PI / 4);
  const path = outer.map(rotate), holes = cuts.map(r => r.map(rotate));
  const { l, t, r, b } = bounds(path), h = step - width;
  // 网格原点是板原点，负坐标取余与 KiCad 的整数除法相同。
  for (let x = l - l % step - step; x <= r; x += step) {
    for (let y = t - t % step - step; y <= b; y += step) {
      holes.push([[x, y], [x + h, y], [x + h, y + h], [x, y + h]]);
    }
  }
  const rings = difference(path, holes).map(ring => ring.map(p => boardPt(turn(p, -Math.PI / 4))));
  if (!rings.length) return [];
  const result = assembleBaseRingsMm(rings);
  if (!result) throw new Error("KiCad 交叉网格轮廓无法成面");
  return result;
}

/** 单向斜线采用 y = slope*x + a，与完整材料（包括内孔）按半开区间求交。 */
function diagonals(rings: Path[], step: number, width: number, slope: number) {
  const out = [];
  if (!rings.length) return out;
  const { l, t, r, b } = bounds(rings.flat());
  const start = t - slope * (slope > 0 ? r : l), end = b - slope * (slope > 0 ? l : r);
  for (let a = start - start % step; a < end; a += step) {
    const xs: number[] = [];
    for (const ring of rings) {
      let p = ring[ring.length - 1];
      for (const q of ring) {
        const u = p[1] - slope * p[0], v = q[1] - slope * q[0];
        if ((u > a) !== (v > a)) xs.push(round(p[0] + (q[0] - p[0]) * (a - u) / (v - u)));
        p = q;
      }
    }
    xs.sort((a, b) => a - b);
    for (let i = 1; i < xs.length; i += 2) {
      const x = xs[i - 1], X = xs[i];
      if (x < X) out.push({ outer: stroke([x, a + slope * x], [X, a + slope * X], width, false).map(boardPt), holes: [] });
    }
  }
  return out;
}

/** 只在制造导入中使用。边框仍然走正式路径，每个网格岛和直属孔写入一个面。 */
export function expandHatching(board: KicadBoard): void {
  const areas: KicadPoly[] = [];
  for (const obj of [...board.circles, ...board.polys]) {
    if (!obj.hatch || iu(obj.widthMm) < 2) continue;
    const outer: Path = "pts" in obj ? obj.pts.map(p => [iu(p.xMm), iu(p.yMm)]) :
      disk([iu(obj.cxMm), iu(obj.cyMm)], iu(obj.radiusMm));
    const { l, t, r, b } = bounds(outer), major = Math.max(r - l, b - t);
    const width = iu(obj.widthMm);
    let step = width * 10;
    if (Math.trunc(major / step) > 100) step = Math.trunc(major / 100);
    const cuts = obstacles(board, obj, outer, step);
    const islands = obj.hatch === "cross_hatch" ? grid(outer, cuts, step, width) :
      diagonals(difference(outer, cuts), step, width, obj.hatch === "hatch" ? -1 : 1);
    for (const island of islands) areas.push({ layer: obj.layer, ownerRef: obj.ownerRef,
      pts: island.outer, holes: island.holes, widthMm: 0, filled: true });
  }
  board.polys.push(...areas);
}
