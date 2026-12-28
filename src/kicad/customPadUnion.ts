/**
 * KiCad custom pad: MergePrimitivesAsPolygon(anchor ∪ primitives)，可选 ROUND 外扩阻焊。
 * primitives 含 gr_poly（填充）以及带 width 的 gr_line / gr_arc / gr_circle / gr_rect（描边并集）。
 * 对齐 V5 KicadScanUtil / inflateCustomMaskUnion。
 *
 * 弧弦长默认取 GerberExportProfile.kicad.sample.arcMaxSegLenMm（与导出参数同源）。
 */
import polygonClipping from "polygon-clipping";
import { GERBER_EXPORT_PROFILES } from "../export/gerberExportProfile";
import { kicadInflatePathsRoundMm } from "./kicadClipperSync";

const DEFAULT_ARC_MAX_SEG_MM =
  GERBER_EXPORT_PROFILES.kicad.sample.arcMaxSegLenMm || 0.05;

/**
 * KiCad 厚弧 / FreePoly 离散误差（mm）。
 * 0.0041：010 H1 与金标 xor≈0.003（×8≈0.025）；0.0045≈0.0046；0.005≈0.010。
 */
const FREE_POLY_ARC_MAX_ERR_MM = 0.0041;

export type Pt2 = { x: number; y: number };

function closeRing(ring: [number, number][]): [number, number][] {
  if (ring.length < 3) return ring;
  const a = ring[0];
  const b = ring[ring.length - 1];
  if (a[0] !== b[0] || a[1] !== b[1]) return [...ring, [a[0], a[1]]];
  return ring;
}

function ringArea(ring: [number, number][]): number {
  let a = 0;
  for (let i = 0; i + 1 < ring.length; i++) {
    a += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
  }
  return Math.abs(a) * 0.5;
}

function stripClose(ring: [number, number][]): [number, number][] {
  if (ring.length < 2) return ring;
  const a = ring[0]!;
  const b = ring[ring.length - 1]!;
  if (a[0] === b[0] && a[1] === b[1]) return ring.slice(0, -1);
  return ring;
}

function signedAreaPts(ring: Pt2[]): number {
  let a = 0;
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i]!;
    const q = ring[(i + 1) % ring.length]!;
    a += p.x * q.y - q.x * p.y;
  }
  return a * 0.5;
}

function ensureWinding(ring: Pt2[], ccw: boolean): Pt2[] {
  const a = signedAreaPts(ring);
  if (a === 0) return ring;
  const isCcw = a > 0;
  return isCcw === ccw ? ring : ring.slice().reverse();
}

/** 外环 + 孔 → FreePoly keyhole（最近桥，对齐 js-gerbv fill-holes）。 */
function ringsToKeyhole(outer: Pt2[], holes: Pt2[][]): Pt2[] {
  if (outer.length < 3) return [];
  let result = ensureWinding(outer.slice(), true);
  const pending = holes
    .filter((h) => h.length >= 3)
    .map((h) => ensureWinding(h.slice(), false));
  while (pending.length) {
    let bestH = 0;
    let bestI = 0;
    let bestJ = 0;
    let bestD = Infinity;
    for (let h = 0; h < pending.length; h++) {
      const hole = pending[h]!;
      for (let i = 0; i < result.length; i++) {
        for (let j = 0; j < hole.length; j++) {
          const dx = result[i]!.x - hole[j]!.x;
          const dy = result[i]!.y - hole[j]!.y;
          const d = dx * dx + dy * dy;
          if (d < bestD) {
            bestD = d;
            bestH = h;
            bestI = i;
            bestJ = j;
          }
        }
      }
    }
    const hole = pending.splice(bestH, 1)[0]!;
    const outerRot = result.slice(bestI).concat(result.slice(0, bestI));
    const holeRot = hole.slice(bestJ).concat(hole.slice(0, bestJ));
    const joined: Pt2[] = [
      ...outerRot,
      outerRot[0]!,
      ...holeRot,
      holeRot[0]!,
      outerRot[0]!,
    ];
    result = [];
    for (const p of joined) {
      if (
        result.length &&
        Math.hypot(result[result.length - 1]!.x - p.x, result[result.length - 1]!.y - p.y) <
          1e-12
      ) {
        continue;
      }
      result.push(p);
    }
    if (result.length < 3) return outer;
  }
  return result;
}

/**
 * 取并集结果中面积最大的多边形；有孔时打成 keyhole（FreePoly 单轮廓）。
 * 勿只取外环：空心 gr_circle 描边是环带，丢孔会变成实心盘（050 F Mask）。
 */
function multiToFreePolyRing(multi: polygonClipping.MultiPolygon): Pt2[] {
  let best: polygonClipping.Polygon | null = null;
  let bestA = 0;
  for (const poly of multi) {
    if (!poly?.length) continue;
    const outer = poly[0];
    if (!outer || outer.length < 3) continue;
    const a = ringArea(outer as [number, number][]);
    if (a > bestA) {
      bestA = a;
      best = poly;
    }
  }
  if (!best) return [];
  const outerPts = stripClose(best[0] as [number, number][]).map(([x, y]) => ({
    x,
    y,
  }));
  if (outerPts.length < 3) return [];
  const holes: Pt2[][] = [];
  for (let h = 1; h < best.length; h++) {
    const hole = best[h];
    if (!hole || hole.length < 3) continue;
    const pts = stripClose(hole as [number, number][]).map(([x, y]) => ({ x, y }));
    if (pts.length >= 3) holes.push(pts);
  }
  if (!holes.length) return outerPts;
  return ringsToKeyhole(outerPts, holes);
}

/** @deprecated 同 multiToFreePolyRing（无孔时行为一致）。 */
function largestOuter(multi: polygonClipping.MultiPolygon): Pt2[] {
  return multiToFreePolyRing(multi);
}

function toMulti(ringPts: Pt2[]): polygonClipping.MultiPolygon {
  if (ringPts.length < 3) return [];
  const ring = closeRing(ringPts.map((p) => [p.x, p.y] as [number, number]));
  return [[ring]];
}

/**
 * 共边/共直径时 polygon-clipping.union 会抛（圆锚∪半矩形 tab，0189 MountingHole）。
 * 对齐 V5：外推顶点 1e-6→1e-4 再并；仍失败才跳过该片。
 */
function nudgeMulti(
  multi: polygonClipping.MultiPolygon,
  amount: number,
): polygonClipping.MultiPolygon {
  return multi.map((poly) =>
    poly.map((ring) => {
      if (ring.length < 3) return ring;
      let cx = 0;
      let cy = 0;
      const open = stripClose(ring as [number, number][]);
      for (const p of open) {
        cx += p[0];
        cy += p[1];
      }
      cx /= open.length;
      cy /= open.length;
      const out: [number, number][] = open.map(([x, y]) => {
        let dx = x - cx;
        let dy = y - cy;
        const len = Math.hypot(dx, dy);
        if (len > 1e-12) {
          dx = (dx / len) * amount;
          dy = (dy / len) * amount;
        } else {
          dx = amount;
          dy = 0;
        }
        return [x + dx, y + dy];
      });
      return closeRing(out);
    }),
  );
}

function unionMultis(
  parts: polygonClipping.MultiPolygon[],
): polygonClipping.MultiPolygon {
  const valid = parts.filter((m) => m.length > 0);
  if (!valid.length) return [];
  let acc = valid[0]!;
  for (let i = 1; i < valid.length; i++) {
    const next = valid[i]!;
    try {
      acc = polygonClipping.union(acc, next);
      continue;
    } catch {
      /* 共线退化：先外推 next，再外推 acc（对齐 V5 nudgeRing）。 */
    }
    let merged = false;
    for (const amount of [1e-6, 1e-5, 1e-4]) {
      try {
        acc = polygonClipping.union(acc, nudgeMulti(next, amount));
        merged = true;
        break;
      } catch {
        /* try larger nudge */
      }
    }
    if (merged) continue;
    for (const amount of [1e-5, 1e-4]) {
      try {
        acc = polygonClipping.union(nudgeMulti(acc, amount), next);
        merged = true;
        break;
      } catch {
        /* try larger nudge */
      }
    }
  }
  return acc;
}

/** 多个点环布尔并集 → FreePoly 环（保留孔→keyhole）。 */
export function unionRings(rings: Pt2[][]): Pt2[] {
  const valid = rings.filter((r) => r.length >= 3);
  if (!valid.length) return [];
  return multiToFreePolyRing(unionMultis(valid.map(toMulti)));
}

/** 空心圆：外径−内径 → 带孔 MultiPolygon（勿 stroke→largestOuter 成实心盘）。 */
function annulusMulti(
  cx: number,
  cy: number,
  ro: number,
  ri: number,
  n = 64,
): polygonClipping.MultiPolygon {
  if (!(ro > ri) || !(ri > 1e-12)) return toMulti(circleRing(cx, cy, ro, n));
  try {
    return polygonClipping.difference(
      toMulti(circleRing(cx, cy, ro, n)),
      toMulti(circleRing(cx, cy, ri, n)),
    );
  } catch {
    return toMulti(circleRing(cx, cy, ro, n));
  }
}

/** 空心矩形描边：外框 − 内框。 */
function hollowRectMulti(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  widthMm: number,
): polygonClipping.MultiPolygon {
  const hw = widthMm * 0.5;
  const xa = Math.min(x1, x2);
  const xb = Math.max(x1, x2);
  const ya = Math.min(y1, y2);
  const yb = Math.max(y1, y2);
  const outer = rectFromCorners(xa - hw, ya - hw, xb + hw, yb + hw);
  const ix1 = xa + hw;
  const iy1 = ya + hw;
  const ix2 = xb - hw;
  const iy2 = yb - hw;
  if (!(ix2 - ix1 > 1e-12 && iy2 - iy1 > 1e-12)) return toMulti(outer);
  try {
    return polygonClipping.difference(
      toMulti(outer),
      toMulti(rectFromCorners(ix1, iy1, ix2, iy2)),
    );
  } catch {
    return toMulti(outer);
  }
}

/**
 * 圆折线边数：矢高 ≤ maxErr（对齐 KiCad maxError≈0.005 / FREE_POLY_ARC_MAX_ERR）。
 * 固定 64 段在 jumper 双圆并集后仍 ~43 点（059 Mask L≠V）；金标约 20 点。
 * 亦用于 `toGerbv` min_width 阻焊开窗采样（PlotSolderMaskLayer / maxError）。
 */
export function circleSegmentsForRadius(
  r: number,
  maxErr = FREE_POLY_ARC_MAX_ERR_MM,
): number {
  if (!(r > 1e-12)) return 8;
  if (!(maxErr > 0) || maxErr >= r) return 8;
  const c = 1 - maxErr / r;
  if (c >= 1) return 8;
  if (c <= -1) return 64;
  const n = Math.ceil(Math.PI / Math.acos(c));
  return Math.max(8, Math.min(64, n));
}

function circleRing(cx: number, cy: number, r: number, n?: number): Pt2[] {
  const segs = n ?? circleSegmentsForRadius(r);
  const out: Pt2[] = [];
  for (let i = 0; i < segs; i++) {
    const t = (i / segs) * Math.PI * 2;
    out.push({ x: cx + r * Math.cos(t), y: cy + r * Math.sin(t) });
  }
  return out;
}

/** KiCad IU：1 mm = 1e6 nm。 */
const KICAD_IU_PER_MM = 1e6;
/** BOARD_DESIGN_SETTINGS 缺省弧离散误差，对应 ARC_HIGH_DEF_MM。 */
const KICAD_ARC_HIGH_DEF_MM = 0.005;

function kiRound(x: number): number {
  return x >= 0 ? Math.floor(x + 0.5) : Math.ceil(x - 0.5);
}

function mmToIu(mm: number): number {
  return kiRound(mm * KICAD_IU_PER_MM);
}

/** 对齐 KiCad GetArcToSegmentCount：相对误差 acos，整圆最少 8 段。 */
function kicadArcToSegmentCount(
  radiusIu: number,
  errorIu: number,
  arcDeg = 360,
): number {
  const radius = Math.max(1, radiusIu);
  const error = Math.max(1, errorIu);
  const rel = error / radius;
  let arcInc = ((180 / Math.PI) * Math.acos(Math.max(-1, Math.min(1, 1 - rel)))) * 2;
  arcInc = Math.min(360 / 8, arcInc);
  return Math.max(kiRound(Math.abs(arcDeg) / arcInc), 2);
}

/** 对齐 KiCad RotatePoint(int)：IU 平面旋转后回到整数坐标。 */
function kicadRotateIu(x: number, y: number, deg: number): [number, number] {
  let a = deg % 360;
  if (a < 0) a += 360;
  if (a < 1e-12) return [x, y];
  if (Math.abs(a - 90) < 1e-9) return [y, -x];
  if (Math.abs(a - 180) < 1e-9) return [-x, -y];
  if (Math.abs(a - 270) < 1e-9) return [-y, x];
  const rad = (a * Math.PI) / 180;
  const s = Math.sin(rad);
  const c = Math.cos(rad);
  return [kiRound(y * s + x * c), kiRound(y * c - x * s)];
}

/**
 * 对齐 KiCad TransformCircleToPolygon(center, radiusIu, maxError=ARC_HIGH_DEF, errorLoc)：
 * 段数取整圆并上取到 8 的倍数，顶点从 delta/2 起、每点 RotatePoint(int) 取整；
 * ERROR_OUTSIDE 时半径再加 CircleToEndSegmentDeltaRadius（空心环内孔用）。
 */
function kicadCircleRingIu(
  cxIu: number,
  cyIu: number,
  radiusIn: number,
  outside = false,
): Pt2[] {
  let radius = radiusIn;
  if (!(radius > 0)) return [];
  let numSegs = kicadArcToSegmentCount(radius, mmToIu(KICAD_ARC_HIGH_DEF_MM));
  numSegs = Math.trunc((numSegs + 7) / 8) * 8;
  if (outside) {
    const alpha = Math.PI / numSegs;
    radius += kiRound(Math.abs(radius * (1 - 1 / Math.cos(alpha))));
  }
  const delta = 360 / numSegs;
  const out: Pt2[] = [];
  for (let ang = delta / 2; ang < 360 - 1e-9; ang += delta) {
    const [x, y] = kicadRotateIu(radius, 0, ang);
    out.push({
      x: (x + cxIu) / KICAD_IU_PER_MM,
      y: (y + cyIu) / KICAD_IU_PER_MM,
    });
  }
  return out;
}

/** 圆锚：入参直径 mm（PAD size.x）；半径按 IU 整除 2（padSize.x / 2）。 */
export function kicadCircleRing(diameterMm: number): Pt2[] {
  return kicadCircleRingIu(0, 0, Math.trunc(mmToIu(diameterMm) / 2));
}

/**
 * EDA_SHAPE::TransformShapeToPolygon(CIRCLE)：filled → circle(r+w/2)；
 * 否则 TransformRingToPolygon（外圆 INSIDE，内孔 OUTSIDE；inner≤0 退化为实心圆）。
 */
function kicadCirclePrimMulti(
  cMm: Pt2,
  endMm: Pt2,
  widthMm: number,
  filled: boolean,
): polygonClipping.MultiPolygon {
  const cx = mmToIu(cMm.x);
  const cy = mmToIu(cMm.y);
  const r = kiRound(Math.hypot(mmToIu(endMm.x) - cx, mmToIu(endMm.y) - cy));
  const w = mmToIu(Math.max(0, widthMm));
  if (filled) {
    return toMulti(kicadCircleRingIu(cx, cy, r + Math.trunc(w / 2)));
  }
  const inner = r - Math.trunc(w / 2);
  const outer = inner + w;
  if (inner <= 0) {
    return toMulti(kicadCircleRingIu(cx, cy, r + Math.trunc(w / 2)));
  }
  const outerRing = kicadCircleRingIu(cx, cy, outer);
  const innerRing = kicadCircleRingIu(cx, cy, inner, true);
  try {
    return polygonClipping.difference(toMulti(outerRing), toMulti(innerRing));
  } catch {
    return toMulti(outerRing);
  }
}

/**
 * 对齐 KiCad TransformOvalToPolygon（ERROR_INSIDE）：
 * 段数取整圆并收到 8 的倍数，端帽从半步起笔，再按线宽 bbox 裁齐。
 */
export function kicadOvalRing(
  x1Mm: number,
  y1Mm: number,
  x2Mm: number,
  y2Mm: number,
  widthMm: number,
): Pt2[] {
  const aStart: [number, number] = [mmToIu(x1Mm), mmToIu(y1Mm)];
  const aEnd: [number, number] = [mmToIu(x2Mm), mmToIu(y2Mm)];
  const aWidth = mmToIu(widthMm);
  if (!(aWidth > 0)) return [];
  const radius = Math.trunc(aWidth / 2);
  let numSegs = kicadArcToSegmentCount(radius, mmToIu(KICAD_ARC_HIGH_DEF_MM));
  numSegs = Math.trunc((numSegs + 7) / 8) * 8;
  const delta = 360 / numSegs;
  let endp: [number, number] = [aEnd[0] - aStart[0], aEnd[1] - aStart[1]];
  let startp: [number, number] = [aStart[0], aStart[1]];
  if (endp[0] < 0) {
    endp = [aStart[0] - aEnd[0], aStart[1] - aEnd[1]];
    startp = [aEnd[0], aEnd[1]];
  }
  const deltaAngle = (Math.atan2(endp[1], endp[0]) * 180) / Math.PI;
  const segLen = kiRound(Math.hypot(endp[0], endp[1]));
  const pts: [number, number][] = [];
  const add = (x: number, y: number) => {
    pts.push([x, y]);
  };
  add(segLen, radius);
  for (let ang = delta / 2; ang < 180 - 1e-12; ang += delta) {
    const [cx, cy] = kicadRotateIu(0, radius, ang);
    add(cx + segLen, cy);
  }
  add(segLen, -radius);
  add(0, -radius);
  for (let ang = delta / 2; ang < 180 - 1e-12; ang += delta) {
    const [cx, cy] = kicadRotateIu(0, -radius, ang);
    add(cx, cy);
  }
  add(0, radius);
  const half = Math.trunc(aWidth / 2);
  const bbox: [number, number][] = [
    [-radius - 2, half],
    [-radius - 2, -half],
    [radius + segLen + 2, -half],
    [radius + segLen + 2, half],
  ];
  let ring = pts;
  try {
    const clipped = polygonClipping.intersection(
      [[closeRing(pts)]],
      [[closeRing(bbox)]],
    );
    if (clipped[0]?.[0]?.length) {
      ring = stripClose(clipped[0][0] as [number, number][]);
    }
  } catch {
    ring = pts;
  }
  const out: Pt2[] = [];
  for (const [x, y] of ring) {
    const [rx, ry] = kicadRotateIu(x, y, -deltaAngle);
    const px = (rx + startp[0]) / KICAD_IU_PER_MM;
    const py = (ry + startp[1]) / KICAD_IU_PER_MM;
    if (
      out.length &&
      Math.hypot(out[out.length - 1]!.x - px, out[out.length - 1]!.y - py) < 1e-12
    ) {
      continue;
    }
    out.push({ x: px, y: py });
  }
  return out;
}

function rectRing(w: number, h: number): Pt2[] {
  const hx = w * 0.5;
  const hy = h * 0.5;
  return [
    { x: -hx, y: -hy },
    { x: hx, y: -hy },
    { x: hx, y: hy },
    { x: -hx, y: hy },
  ];
}

/** Gerber 出图 `GetPlotterArcHighDef()`：`(IU_PER_MILS/10)*2` = 5080 IU。 */
const KICAD_PLOTTER_ARC_HIGH_DEF_IU = 5080;
const RECT_CHAMFER_TOP_LEFT = 1;
const RECT_CHAMFER_TOP_RIGHT = 2;
const RECT_CHAMFER_BOTTOM_LEFT = 4;
const RECT_CHAMFER_BOTTOM_RIGHT = 8;

function rescaleIu(numerator: number, value: number, denominator: number): number {
  const n = BigInt(Math.trunc(numerator)) * BigInt(Math.trunc(value));
  const d = BigInt(Math.trunc(denominator));
  const half = d / 2n;
  if ((n < 0n) !== (d < 0n)) return Number((n - half) / d);
  return Number((n + half) / d);
}

function rotatePointIu(x: number, y: number, angleDeg: number): { x: number; y: number } {
  let a = angleDeg;
  while (a < 0) a += 360;
  while (a >= 360) a -= 360;
  if (a === 0) return { x, y };
  if (a === 90) return { x: y, y: -x };
  if (a === 180) return { x: -x, y: -y };
  if (a === 270) return { x: -y, y: x };
  const rad = (a * Math.PI) / 180;
  const s = Math.sin(rad);
  const c = Math.cos(rad);
  return { x: kiRound(y * s + x * c), y: kiRound(y * c - x * s) };
}

function resizeIu(x: number, y: number, newLength: number): { x: number; y: number } {
  if (x === 0 && y === 0) return { x: 0, y: 0 };
  let nx: number;
  let ny: number;
  if (Math.abs(x) === Math.abs(y)) {
    nx = ny = Math.abs(newLength) * Math.SQRT1_2;
  } else {
    const x2 = x * x;
    const y2 = y * y;
    const l2 = x2 + y2;
    const n2 = newLength * newLength;
    nx = Math.sqrt((n2 * x2) / l2);
    ny = Math.sqrt((n2 * y2) / l2);
  }
  const sx = x < 0 ? -kiRound(nx) : kiRound(nx);
  const sy = y < 0 ? -kiRound(ny) : kiRound(ny);
  const sign = newLength < 0 ? -1 : 1;
  return { x: sx * sign, y: sy * sign };
}

function arcSegCount(radius: number, errorMax: number, angleDeg = 360): number {
  const r = Math.max(1, radius);
  const err = Math.max(1, errorMax);
  const rel = err / r;
  let arcInc = ((180 / Math.PI) * Math.acos(Math.max(-1, Math.min(1, 1 - rel)))) * 2;
  arcInc = Math.min(360 / 8, arcInc);
  return Math.max(kiRound(Math.abs(angleDeg) / arcInc), 2);
}

function reflectPointIu(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): { x: number; y: number } {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  if (!l2) return { x: px, y: py };
  const t = dx * (px - ax) + dy * (py - ay);
  const cx = ax + rescaleIu(t, dx, l2);
  const cy = ay + rescaleIu(t, dy, l2);
  return { x: 2 * cx - px, y: 2 * cy - py };
}

/**
 * KiCad `(chamfer_ratio …)(chamfer corner…)`：按 `TransformRoundChamferedRectToPolygon`
 * / `CornerListToPolygon` 密化。点环先按文件 Y 向下写出，随后板级 flip 取反 Y。
 * 出图会先按焊盘角旋转再转回局部，IU 取整会留下 1nm 差，导入侧做同样往返。
 *
 * `roundRatio`（`roundrect_rratio`）：未切角的角保留圆角（010 Paste：
 * size 1×0.9 + rratio 0.1 + chamfer top_left → FreePoly 含 3 段圆角，勿成尖角六边形）。
 */
export function chamferedRectPts(
  wMm: number,
  hMm: number,
  chamferRatio: number,
  corners: Iterable<string>,
  roundRatio = 0,
  padAngleDeg = 0,
): Pt2[] {
  const sizeX = mmToIu(wMm);
  const sizeY = mmToIu(hMm);
  if (!(sizeX > 0) || !(sizeY > 0)) return [];
  const set = new Set(
    [...corners].map((c) => c.toLowerCase().replace(/-/g, "_")),
  );
  let chamferCorners = 0;
  if (set.has("top_left") || set.has("left_top")) chamferCorners |= RECT_CHAMFER_TOP_LEFT;
  if (set.has("top_right") || set.has("right_top")) chamferCorners |= RECT_CHAMFER_TOP_RIGHT;
  if (set.has("bottom_left") || set.has("left_bottom")) chamferCorners |= RECT_CHAMFER_BOTTOM_LEFT;
  if (set.has("bottom_right") || set.has("right_bottom")) chamferCorners |= RECT_CHAMFER_BOTTOM_RIGHT;
  const radius = kiRound(Math.min(sizeX, sizeY) * Math.max(0, roundRatio));
  // 空 (chamfer) 仍走四角圆角（009）；chamfer_ratio=0 切角变直角、其余圆角（066）。
  if (!(chamferRatio > 1e-12) && !(radius > 0) && chamferCorners === 0) {
    return rectRing(wMm, hMm);
  }

  const hx = Math.trunc(sizeX / 2);
  const hy = Math.trunc(sizeY / 2);
  type Corner = { x: number; y: number; r: number };
  const cornerList: Corner[] = [
    { x: -hx, y: -hy, r: radius },
    { x: hx, y: -hy, r: radius },
    { x: hx, y: hy, r: radius },
    { x: -hx, y: hy, r: radius },
  ];
  if (chamferCorners) {
    const shorter = Math.min(sizeX, sizeY);
    const chamfer = Math.max(0, kiRound(chamferRatio * shorter));
    const chamId = [
      RECT_CHAMFER_TOP_LEFT,
      RECT_CHAMFER_TOP_RIGHT,
      RECT_CHAMFER_BOTTOM_RIGHT,
      RECT_CHAMFER_BOTTOM_LEFT,
    ];
    const sign = [0, 1, -1, 0, 0, -1, 1, 0];
    for (let cc = 0, pos = 0; cc < 4; cc++, pos++) {
      if (!(chamferCorners & chamId[cc])) continue;
      cornerList[pos].r = 0;
      if (chamfer === 0) continue;
      cornerList.splice(pos + 1, 0, { ...cornerList[pos] });
      cornerList[pos].x += sign[(2 * cc) & 7] * chamfer;
      cornerList[pos].y += sign[(2 * cc - 2) & 7] * chamfer;
      cornerList[pos + 1].x += sign[(2 * cc + 1) & 7] * chamfer;
      cornerList[pos + 1].y += sign[(2 * cc - 1) & 7] * chamfer;
      pos++;
    }
    const chamferCnt = [1, 2, 4, 8].filter((bit) => chamferCorners & bit).length;
    if (chamferCnt > 1 && 2 * chamfer >= shorter) {
      const kept: Corner[] = [];
      for (const c of cornerList) {
        const prev = kept[kept.length - 1];
        if (prev && prev.x === c.x && prev.y === c.y) continue;
        kept.push(c);
      }
      if (kept.length > 1 && kept[0].x === kept[kept.length - 1].x && kept[0].y === kept[kept.length - 1].y) {
        kept.pop();
      }
      cornerList.length = 0;
      cornerList.push(...kept);
    }
  }

  const outline: { x: number; y: number }[] = [];
  let incomingX = cornerList[0].x - cornerList[cornerList.length - 1].x;
  let incomingY = cornerList[0].y - cornerList[cornerList.length - 1].y;
  for (let n = 0; n < cornerList.length; n++) {
    const cur = cornerList[n];
    const next = cornerList[(n + 1) % cornerList.length];
    const outgoingX = next.x - cur.x;
    const outgoingY = next.y - cur.y;
    if (!cur.r) {
      outline.push({ x: cur.x, y: cur.y });
    } else {
      let endAngle = 90;
      let tanAngle2 = 1;
      if (!((incomingX === 0 && outgoingY === 0) || (incomingY === 0 && outgoingX === 0))) {
        const cosNum = incomingX * outgoingX + incomingY * outgoingY;
        const cosDen = Math.hypot(incomingX, incomingY) * Math.hypot(outgoingX, outgoingY);
        const angle = Math.acos(Math.max(-1, Math.min(1, cosNum / cosDen)));
        tanAngle2 = Math.tan((Math.PI - angle) / 2);
        endAngle = (angle * 180) / Math.PI;
      }
      const rad = cur.r;
      const numSegs = Math.max(16, arcSegCount(rad, KICAD_PLOTTER_ARC_HIGH_DEF_IU));
      const angDelta = 360 / numSegs;
      let lastSeg = endAngle;
      if (lastSeg > 0) {
        while (lastSeg > angDelta) lastSeg -= angDelta;
      } else {
        while (lastSeg < -angDelta) lastSeg += angDelta;
      }
      let angPos = lastSeg === 0 ? angDelta : (angDelta + lastSeg) / 2;
      const arcTransition = tanAngle2 > 0 ? Math.trunc(rad / tanAngle2) : 0;
      const incR = resizeIu(incomingX, incomingY, arcTransition);
      const arcStart = { x: cur.x - incR.x, y: cur.y - incR.y };
      const perp = resizeIu(-incomingY, incomingX, rad);
      const arcCenter = { x: arcStart.x + perp.x, y: arcStart.y + perp.y };
      const arcEnd = reflectPointIu(arcStart.x, arcStart.y, cur.x, cur.y, arcCenter.x, arcCenter.y);
      outline.push(arcStart);
      const origin = { x: arcStart.x - arcCenter.x, y: arcStart.y - arcCenter.y };
      for (; angPos < endAngle; angPos += angDelta) {
        const pt = rotatePointIu(origin.x, origin.y, -angPos);
        outline.push({ x: pt.x + arcCenter.x, y: pt.y + arcCenter.y });
      }
      outline.push(arcEnd);
    }
    incomingX = outgoingX;
    incomingY = outgoingY;
  }

  // FlashPadChamferRoundRect：世界角旋转后再转回局部，AM 顶点带 KiROUND 残差。
  if (padAngleDeg) {
    for (const p of outline) {
      const fwd = rotatePointIu(p.x, p.y, padAngleDeg);
      const back = rotatePointIu(fwd.x, fwd.y, -padAngleDeg);
      p.x = back.x;
      p.y = back.y;
    }
  }
  return outline.map((p) => ({ x: p.x / 1e6, y: p.y / 1e6 }));
}

function rectFromCorners(x1: number, y1: number, x2: number, y2: number): Pt2[] {
  const xa = Math.min(x1, x2);
  const xb = Math.max(x1, x2);
  const ya = Math.min(y1, y2);
  const yb = Math.max(y1, y2);
  return [
    { x: xa, y: ya },
    { x: xb, y: ya },
    { x: xb, y: yb },
    { x: xa, y: yb },
  ];
}

/**
 * 折线按圆头线宽胀成面（KiCad thick segment / arc 描边）。
 * 端帽/折角圆盘段数默认按 FREE_POLY_ARC_MAX_ERR（w=0.1→r=0.05→8 段），
 * 与 V5 QPainterPathStroker curveThreshold≈0.0041 / 金标 90° 角 1 中点一致；
 * 旧固定 16 段使 038 EP FreePoly 22 点（金标 14）→ 1px 边带。
 */
export function strokePolyline(pts: Pt2[], widthMm: number, capSegs?: number): Pt2[] {
  if (pts.length < 2 || !(widthMm > 1e-12)) return [];
  const hw = widthMm * 0.5;
  const segs = Math.max(8, capSegs ?? circleSegmentsForRadius(hw));
  const grow: Pt2[][] = [];
  for (const p of pts) {
    grow.push(circleRing(p.x, p.y, hw, segs));
  }
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i];
    const b = pts[i + 1];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len < 1e-12) continue;
    const nx = (-dy / len) * hw;
    const ny = (dx / len) * hw;
    grow.push([
      { x: a.x + nx, y: a.y + ny },
      { x: b.x + nx, y: b.y + ny },
      { x: b.x - nx, y: b.y - ny },
      { x: a.x - nx, y: a.y - ny },
    ]);
  }
  return unionRings(grow);
}

/**
 * 圆弧三点几何（圆心/半径/扫角）；共线时返回 null。
 * clockwise：与 sampleArcSME 一致（mid 相对 start→end 叉积 &lt;0）。
 */
function arcGeomSME(
  sx: number,
  sy: number,
  mx: number,
  my: number,
  ex: number,
  ey: number,
): { cx: number; cy: number; r: number; a0: number; total: number } | null {
  const det = sx * (my - ey) + mx * (ey - sy) + ex * (sy - my);
  if (Math.abs(det) < 1e-12) return null;
  const sn = sx * sx + sy * sy;
  const mn = mx * mx + my * my;
  const en = ex * ex + ey * ey;
  const cx =
    (sn * (my - ey) + mn * (ey - sy) + en * (sy - my)) / (2 * det);
  const cy =
    (sn * (ex - mx) + mn * (sx - ex) + en * (mx - sx)) / (2 * det);
  const r = Math.hypot(sx - cx, sy - cy);
  if (!(r > 0) || !Number.isFinite(r)) return null;
  const a0 = angleOf(cx, cy, sx, sy);
  const am = angleOf(cx, cy, mx, my);
  const a1 = angleOf(cx, cy, ex, ey);
  const cross = (mx - sx) * (ey - sy) - (my - sy) * (ex - sx);
  const clockwise = cross < 0;
  const norm = (a: number) => {
    while (a > Math.PI) a -= Math.PI * 2;
    while (a < -Math.PI) a += Math.PI * 2;
    return a;
  };
  const sweep = (from: number, to: number, cw: boolean) => {
    let d = norm(to - from);
    if (cw && d > 0) d -= Math.PI * 2;
    if (!cw && d < 0) d += Math.PI * 2;
    return d;
  };
  const total = sweep(a0, am, clockwise) + sweep(am, a1, clockwise);
  return { cx, cy, r, a0, total };
}

/**
 * 厚弧精确包络：外 r+w/2、内 r−w/2、端点半圆帽（对齐 KiCad SHAPE_ARC 胀形）。
 * 避免折线 Minkowski 在密采样时外轮廓锯齿（010 H1/H2 FreePoly 364 点）。
 * 内弧按 KiCad 式 ERROR 离散：顶点落在 ri/cos(Δ/2)，逼近金标内缘 ~ri+0.004。
 */
export function strokeArcSME(
  sx: number,
  sy: number,
  mx: number,
  my: number,
  ex: number,
  ey: number,
  widthMm: number,
  maxSegLenMm = DEFAULT_ARC_MAX_SEG_MM,
): Pt2[] {
  if (!(widthMm > 1e-12)) return [];
  const g = arcGeomSME(sx, sy, mx, my, ex, ey);
  if (!g) {
    return strokePolyline(
      [
        { x: sx, y: sy },
        { x: mx, y: my },
        { x: ex, y: ey },
      ],
      widthMm,
    );
  }
  const hw = widthMm * 0.5;
  const ro = g.r + hw;
  const ri = g.r - hw;
  // 段数对齐 KiCad maxError（勿用更密 arcMaxSegLen：内缘会贴 ri 而非金标 ri/cos(Δ/2)）
  void maxSegLenMm;
  const maxErr = FREE_POLY_ARC_MAX_ERR_MM;
  const cosA = Math.max(-1, Math.min(1, 1 - maxErr / Math.max(ro, 1e-9)));
  const dAErr = 2 * Math.acos(cosA);
  const n = Math.max(2, Math.ceil(Math.abs(g.total) / Math.max(dAErr, 1e-9)));
  const half = Math.abs(g.total) / (2 * n);
  // 内缘略抬：与金标 FreePoly 内弧 ri/cos(Δ/2) 一致（010 厚弧内缘约 ri+0.004）
  const riV = ri > 1e-12 ? ri / Math.cos(Math.min(half, 0.35)) : 0;
  const pts: Pt2[] = [];
  const pushArc = (rr: number, ang0: number, dang: number, steps: number) => {
    for (let i = 0; i <= steps; i++) {
      const a = ang0 + (dang * i) / steps;
      pts.push({ x: g.cx + rr * Math.cos(a), y: g.cy + rr * Math.sin(a) });
    }
  };
  const ae = g.a0 + g.total;
  const capDir = g.total >= 0 ? 1 : -1;
  pushArc(ro, g.a0, g.total, n);
  const ex0 = g.cx + g.r * Math.cos(ae);
  const ey0 = g.cy + g.r * Math.sin(ae);
  const nCap = Math.max(8, Math.ceil(Math.PI / Math.max(dAErr, 1e-3)));
  for (let i = 1; i <= nCap; i++) {
    const a = ae + (capDir * Math.PI * i) / nCap;
    pts.push({ x: ex0 + hw * Math.cos(a), y: ey0 + hw * Math.sin(a) });
  }
  if (riV > 1e-12) pushArc(riV, ae, -g.total, n);
  else pts.push({ x: g.cx, y: g.cy });
  const sx0 = g.cx + g.r * Math.cos(g.a0);
  const sy0 = g.cy + g.r * Math.sin(g.a0);
  for (let i = 1; i <= nCap; i++) {
    const a = g.a0 + Math.PI + (capDir * Math.PI * i) / nCap;
    pts.push({ x: sx0 + hw * Math.cos(a), y: sy0 + hw * Math.sin(a) });
  }
  return pts;
}

/** 点到线段距离²。 */
function dist2PointSeg(
  p: Pt2,
  a: Pt2,
  b: Pt2,
): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-24) {
    const ex = p.x - a.x;
    const ey = p.y - a.y;
    return ex * ex + ey * ey;
  }
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  const qx = a.x + t * dx - p.x;
  const qy = a.y + t * dy - p.y;
  return qx * qx + qy * qy;
}

/** 开环均边长（mm）；用于判断是否密采样（圆盘 Minkowski）而非正交折线。 */
function meanEdgeLenMm(ring: Pt2[]): number {
  if (ring.length < 2) return 0;
  let sum = 0;
  let n = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    const d = Math.hypot(b.x - a.x, b.y - a.y);
    if (d > 1e-12) {
      sum += d;
      n++;
    }
  }
  return n ? sum / n : 0;
}

/** Douglas-Peucker 降点（平面 mm）；依赖 @turf/turf 时 dist 独立打包易丢模块。 */
export function simplifyRingPts(ring: Pt2[], toleranceMm: number): Pt2[] {
  if (ring.length < 8 || !(toleranceMm > 0)) return ring;
  const tol2 = toleranceMm * toleranceMm;
  const keep = new Array<boolean>(ring.length).fill(false);
  keep[0] = true;
  keep[ring.length - 1] = true;
  const stack: [number, number][] = [[0, ring.length - 1]];
  while (stack.length) {
    const [i0, i1] = stack.pop()!;
    let maxD = 0;
    let maxI = -1;
    const a = ring[i0]!;
    const b = ring[i1]!;
    for (let i = i0 + 1; i < i1; i++) {
      const d = dist2PointSeg(ring[i]!, a, b);
      if (d > maxD) {
        maxD = d;
        maxI = i;
      }
    }
    if (maxI >= 0 && maxD > tol2) {
      keep[maxI] = true;
      stack.push([i0, maxI], [maxI, i1]);
    }
  }
  const out: Pt2[] = [];
  for (let i = 0; i < ring.length; i++) {
    if (keep[i]) out.push(ring[i]!);
  }
  return out.length >= 3 ? out : ring;
}

function angleOf(cx: number, cy: number, x: number, y: number): number {
  return Math.atan2(y - cy, x - cx);
}

/** start/mid/end 圆弧采样（含端点）；弦长默认对齐 Gerber kicad.sample.arcMaxSegLenMm。 */
export function sampleArcSME(
  sx: number,
  sy: number,
  mx: number,
  my: number,
  ex: number,
  ey: number,
  maxSegLenMm = DEFAULT_ARC_MAX_SEG_MM,
): Pt2[] {
  const det = sx * (my - ey) + mx * (ey - sy) + ex * (sy - my);
  if (Math.abs(det) < 1e-12) {
    return [
      { x: sx, y: sy },
      { x: mx, y: my },
      { x: ex, y: ey },
    ];
  }
  const sn = sx * sx + sy * sy;
  const mn = mx * mx + my * my;
  const en = ex * ex + ey * ey;
  const cx =
    (sn * (my - ey) + mn * (ey - sy) + en * (sy - my)) / (2 * det);
  const cy =
    (sn * (ex - mx) + mn * (sx - ex) + en * (mx - sx)) / (2 * det);
  const r = Math.hypot(sx - cx, sy - cy);
  if (!(r > 0) || !Number.isFinite(r)) {
    return [
      { x: sx, y: sy },
      { x: ex, y: ey },
    ];
  }
  let a0 = angleOf(cx, cy, sx, sy);
  let am = angleOf(cx, cy, mx, my);
  let a1 = angleOf(cx, cy, ex, ey);
  const cross = (mx - sx) * (ey - sy) - (my - sy) * (ex - sx);
  const clockwise = cross < 0;
  const norm = (a: number) => {
    while (a > Math.PI) a -= Math.PI * 2;
    while (a < -Math.PI) a += Math.PI * 2;
    return a;
  };
  const sweep = (from: number, to: number, cw: boolean) => {
    let d = norm(to - from);
    if (cw && d > 0) d -= Math.PI * 2;
    if (!cw && d < 0) d += Math.PI * 2;
    return d;
  };
  // 走经 mid 的那段扫角
  const s0 = sweep(a0, am, clockwise);
  const s1 = sweep(am, a1, clockwise);
  const total = s0 + s1;
  const arcLen = Math.abs(total) * r;
  const n = Math.max(4, Math.ceil(arcLen / Math.max(1e-3, maxSegLenMm)));
  const out: Pt2[] = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const a = a0 + total * t;
    out.push({ x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) });
  }
  return out;
}

type PrimKindOpts = {
  pts?: Pt2[];
  widthMm?: number;
  filled?: boolean;
  start?: Pt2;
  mid?: Pt2;
  end?: Pt2;
  center?: Pt2;
  /** gr_circle 的 end 点，用于半径 */
  circleEnd?: Pt2;
};

/**
 * 将单个 primitive 转成 MultiPolygon（空心圆/矩形保留内孔）。
 * scan 侧据此 merge，末尾再 keyhole 成 FreePoly。
 */
export function multisFromPrimitiveKind(
  kind: string,
  opts: PrimKindOpts,
): polygonClipping.MultiPolygon[] {
  const w = opts.widthMm ?? 0;
  if (kind === "gr_circle" || kind === "fp_circle") {
    const c = opts.center;
    const e = opts.circleEnd;
    if (!c || !e) return [];
    const r = Math.hypot(e.x - c.x, e.y - c.y);
    if (!(r > 0)) return [];
    // KiCad：filled → circle(r+w/2)；否则 ring（w=0 的空心圆 inner=r≥外圆，退化为 circle(r)）。
    // 无线宽的空心圆沿用旧行为（实心 circle(r)），不在此改语义。
    return [kicadCirclePrimMulti(c, e, w, opts.filled !== false || !(w > 1e-12))];
  }
  if (kind === "gr_rect" || kind === "fp_rect") {
    const a = opts.start;
    const b = opts.end;
    if (!a || !b) return [];
    if (opts.filled === false && w > 1e-12) {
      const multi = hollowRectMulti(a.x, a.y, b.x, b.y, w);
      return multi.length ? [multi] : [];
    }
    if (w > 1e-12 && opts.filled !== false) {
      const hw = w * 0.5;
      return [
        toMulti(
          rectFromCorners(
            Math.min(a.x, b.x) - hw,
            Math.min(a.y, b.y) - hw,
            Math.max(a.x, b.x) + hw,
            Math.max(a.y, b.y) + hw,
          ),
        ),
      ];
    }
    return [toMulti(rectFromCorners(a.x, a.y, b.x, b.y))];
  }
  // 其余仍走点环 → 实心 Multi
  return ringsFromPrimitiveKind(kind, opts)
    .filter((r) => r.length >= 3)
    .map(toMulti);
}

/**
 * 将单个 primitive 节点转成一个或多个点环（已是局部 mm）。
 * 空心圆/矩形经 keyhole 展平（有孔时）；优先用 multisFromPrimitiveKind + merge。
 */
export function ringsFromPrimitiveKind(
  kind: string,
  opts: PrimKindOpts,
): Pt2[][] {
  const w = opts.widthMm ?? 0;
  if (kind === "gr_circle" || kind === "fp_circle") {
    const multis = multisFromPrimitiveKind(kind, opts);
    const ring = multis.length ? multiToFreePolyRing(unionMultis(multis)) : [];
    return ring.length >= 3 ? [ring] : [];
  }
  if (kind === "gr_rect" || kind === "fp_rect") {
    const a = opts.start;
    const b = opts.end;
    if (!a || !b) return [];
    if (opts.filled === false && w > 1e-12) {
      const ring = multiToFreePolyRing(hollowRectMulti(a.x, a.y, b.x, b.y, w));
      return ring.length >= 3 ? [ring] : [];
    }
    if (w > 1e-12 && opts.filled !== false) {
      const hw = w * 0.5;
      return [
        rectFromCorners(
          Math.min(a.x, b.x) - hw,
          Math.min(a.y, b.y) - hw,
          Math.max(a.x, b.x) + hw,
          Math.max(a.y, b.y) + hw,
        ),
      ];
    }
    return [rectFromCorners(a.x, a.y, b.x, b.y)];
  }
  if (kind === "gr_poly" || kind === "fp_poly") {
    const ring = opts.pts || [];
    if (ring.length < 3) return [];
    if (opts.filled === false && w > 1e-12) {
      const closed = [...ring, ring[0]!];
      const stroked = strokePolyline(closed, w);
      return stroked.length >= 3 ? [stroked] : [];
    }
    // fill+width：KiCad TransformShapeToPolygon → Inflate(width/2, ROUND_ALL_CORNERS, maxError)。
    // 勿 Minkowski 圆盘并集：过密后再 DP 会偏离金标 FreePoly（0124 B.Cu 191→49）。
    if (opts.filled !== false && w > 1e-12) {
      const grown = growOutlineRound(ring, w * 0.5);
      return grown.length >= 3 ? [grown] : [ring];
    }
    return [ring];
  }
  if (kind === "gr_line" || kind === "fp_line") {
    const a = opts.start;
    const b = opts.end;
    if (!a || !b || !(w > 1e-12)) return [];
    // 单段厚线走 KiCad TransformOvalToPolygon，勿再用圆盘∪矩形（0671 金手指顶点偏离金标）。
    const stroked = kicadOvalRing(a.x, a.y, b.x, b.y, w);
    return stroked.length >= 3 ? [stroked] : [];
  }
  if (kind === "gr_arc" || kind === "fp_arc") {
    const a = opts.start;
    const m = opts.mid;
    const b = opts.end;
    if (!a || !m || !b || !(w > 1e-12)) return [];
    const stroked = strokeArcSME(a.x, a.y, m.x, m.y, b.x, b.y, w);
    return stroked.length >= 3 ? [stroked] : [];
  }
  return [];
}

/** 简单多边形面积（|∑| / 2）；用于比较 anchor∪prims 与纯 prims 谁更大。 */
function ptsArea(pts: Pt2[]): number {
  if (pts.length < 3) return 0;
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    const q = pts[(i + 1) % pts.length]!;
    a += p.x * q.y - q.x * p.y;
  }
  return Math.abs(a) * 0.5;
}

function anchorRing(
  anchor: string,
  sizeXMm: number,
  sizeYMm: number,
): Pt2[] | null {
  const ax = sizeXMm > 0 ? sizeXMm : 0;
  const ay = sizeYMm > 0 ? sizeYMm : ax;
  if (!(ax > 1e-12 && ay > 1e-12)) return null;
  const anchorLower = (anchor || "rect").toLowerCase();
  if (anchorLower === "circle") {
    // PAD::MergePrimitivesAsPolygon：CIRCLE 锚一律 TransformCircleToPolygon(radius=size.x/2)。
    return kicadCircleRing(ax);
  }
  return rectRing(ax, ay);
}

/**
 * anchor(size) ∪ primitives。
 * marginMm>0 时用圆盘 Minkowski（离散）近似 KiCad ROUND_ALL_CORNERS 外扩。
 *
 * polygon-clipping 在锚区边与 prim 圆弧端点共线时易退化：外环面积变小、
 * 左腰内凹或圆弧被切成直角（016 FreePoly）。KiCad 正确结果是锚区左直边
 * 封住双圆腰部。若精确并集面积小于纯 prims，则对锚区微外扩 1e-5 mm 再并。
 *
 * `primRings` 也可传入已带孔的 MultiPolygon[]（空心 gr_circle）；末尾 keyhole。
 */
export function mergeCustomPadOutline(
  anchor: string,
  sizeXMm: number,
  sizeYMm: number,
  primRings: Pt2[][] | polygonClipping.MultiPolygon[],
  marginMm = 0,
  /** 仅锡膏密轮廓内缩（010 H1/H2）；铜/阻焊勿用（002 NFC 天线曾被误缩 → B.Cu 3.96）。 */
  shrinkDenseMm = 0,
): Pt2[] {
  const parts = normalizePrimParts(primRings);
  const aRing = anchorRing(anchor, sizeXMm, sizeYMm);
  const primOnlyMulti = parts.length ? unionMultis(parts) : [];
  const primOnly = multiToFreePolyRing(primOnlyMulti);
  let withAnchorMulti = aRing
    ? unionMultis([toMulti(aRing), ...parts])
    : primOnlyMulti;
  let withAnchor = multiToFreePolyRing(withAnchorMulti);
  const anchorOnly = aRing ? multiToFreePolyRing(toMulti(aRing)) : [];
  // 共边退化两类（对齐 V5 KicadScanUtil nudge）：
  // 1) 并集面积 < 纯 prims；2) 并集≈纯锚区（union 抛错跳过 prim，0189 圆∪半矩形）。
  const needNudge =
    !!aRing &&
    parts.length > 0 &&
    ((primOnly.length >= 3 &&
      ptsArea(withAnchor) < ptsArea(primOnly) * 0.999) ||
      (anchorOnly.length >= 3 &&
        ptsArea(withAnchor) <= ptsArea(anchorOnly) * 1.001 + 1e-9));
  if (needNudge) {
    for (const pad of [2e-5, 2e-4]) {
      const nudged = anchorRing(anchor, sizeXMm + pad, sizeYMm + pad);
      if (!nudged) continue;
      const retryMulti = unionMultis([toMulti(nudged), ...parts]);
      const retry = multiToFreePolyRing(retryMulti);
      if (ptsArea(retry) > ptsArea(withAnchor) * 1.001) {
        withAnchor = retry;
        withAnchorMulti = retryMulti;
        break;
      }
    }
  }
  // 面积更大优先；接近相等时偏好 anchor∪prims（封住双圆腰，对齐 KiCad）。
  let outline: Pt2[] = [];
  if (primOnly.length >= 3 && withAnchor.length >= 3) {
    const ap = ptsArea(primOnly);
    const aw = ptsArea(withAnchor);
    if (ap > aw * 1.001) outline = primOnly;
    else outline = withAnchor;
  } else {
    outline = withAnchor.length >= 3 ? withAnchor : primOnly;
  }
  if (!outline.length) return [];
  // 并集后降点：仅极密采样（均边长 <0.03）。自适应 circleSegments 后 059 jumper
  // 已≈22 点无需 DP；旧 length>40 一律 DP(0.0041) 会：
  // - 005 梳状凹角（弦距≈0.0015）→ 45→27、F.Cu 0.051
  // - 031 USB-C 源折线均边≈0.039、105 点被抽到 ~40（金标 105）
  // 锡膏密描边（shrinkDenseMm，010 H1）勿 DP。
  if (
    outline.length > 40 &&
    !(shrinkDenseMm > 1e-12) &&
    meanEdgeLenMm(outline) < 0.03
  ) {
    outline = simplifyRingPts(outline, FREE_POLY_ARC_MAX_ERR_MM);
  }
  // 厚弧/线描边并集相对 KiCad 离散略胖：仅锡膏调用方传 shrinkDenseMm（010）；
  // 铜层 NFC 等长描边 FreePoly 误缩会在 2540DPI 炸出数 mm²（002）。
  if (
    shrinkDenseMm > 1e-12 &&
    outline.length >= 60 &&
    Math.abs(marginMm) <= 1e-12
  ) {
    const shrunk = shrinkOutlineRound(outline, shrinkDenseMm);
    if (shrunk.length >= 3) outline = shrunk;
  }
  if (Math.abs(marginMm) <= 1e-12) return outline;
  // 负 margin（锡膏 solder_paste_margin<0）：内缩。用「外框膨胀后再从原轮廓扣除」逼近
  // KiCad Inflate(-abs)；011 VQFN custom 曾因未收缩 FreePoly 整块落墨失败。
  outline =
    marginMm > 0
      ? growOutlineRound(outline, marginMm)
      : shrinkOutlineRound(outline, -marginMm);
  // margin Minkowski 会再加密；仅极密采样再 DP。
  if (
    outline.length > 40 &&
    !(shrinkDenseMm > 1e-12) &&
    meanEdgeLenMm(outline) < 0.03
  ) {
    outline = simplifyRingPts(outline, FREE_POLY_ARC_MAX_ERR_MM);
  }
  return outline;
}

/** Pt2[][] 或 MultiPolygon[] → MultiPolygon[]。 */
function normalizePrimParts(
  primRings: Pt2[][] | polygonClipping.MultiPolygon[],
): polygonClipping.MultiPolygon[] {
  if (!primRings.length) return [];
  const first = primRings[0] as unknown;
  // Pt2[]：元素有 .x
  if (
    Array.isArray(first) &&
    first.length > 0 &&
    typeof (first as Pt2[])[0] === "object" &&
    (first as Pt2[])[0] != null &&
    typeof (first as Pt2[])[0]!.x === "number"
  ) {
    return (primRings as Pt2[][])
      .filter((r) => r.length >= 3)
      .map(toMulti);
  }
  return (primRings as polygonClipping.MultiPolygon[]).filter((m) => m.length > 0);
}

/** ROUND_ALL_CORNERS 外扩：对齐 KiCad Inflate（Clipper2 Round + maxError 弧差）。 */
export function growOutlineRound(outline: Pt2[], m: number): Pt2[] {
  if (m <= 0 || outline.length < 3) return outline;
  // 单个连通铜盘正向外扩仍连通。Clipper 统一外环为正向，孔为反向。
  // 不能按面积挑选子路径，带孔结果应保留所有孔并重新连接。
  const paths = kicadInflatePathsRoundMm([{ outer: outline, holes: [] }], m);
  const outers = paths.filter(path => signedAreaPts(path) > 0);
  if (outers.length !== 1) throw new Error("kicad.invalid_expanded_pad");
  const holes = paths.filter(path => signedAreaPts(path) < 0);
  return holes.length ? ringsToKeyhole(outers[0]!, holes) : outers[0]!;
}

/**
 * ROUND 内缩：顶点圆盘+边矩形并成边界带（环带，含内孔），再 outline\band。
 * 必须保留 MultiPolygon 孔洞；若先 largestOuter 只留外环，difference 会得到空集。
 */
function shrinkOutlineRound(outline: Pt2[], m: number): Pt2[] {
  if (!(m > 1e-12) || outline.length < 3) return outline;
  try {
    const parts: polygonClipping.MultiPolygon[] = [];
    const diskN = circleSegmentsForRadius(m);
    for (const p of outline) {
      const c = circleRing(p.x, p.y, m, diskN);
      if (c.length >= 3) parts.push(toMulti(c));
    }
    for (let i = 0; i < outline.length; i++) {
      const a = outline[i]!;
      const b = outline[(i + 1) % outline.length]!;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy);
      if (len < 1e-12) continue;
      const nx = (-dy / len) * m;
      const ny = (dx / len) * m;
      parts.push(
        toMulti([
          { x: a.x + nx, y: a.y + ny },
          { x: b.x + nx, y: b.y + ny },
          { x: b.x - nx, y: b.y - ny },
          { x: a.x - nx, y: a.y - ny },
        ]),
      );
    }
    if (!parts.length) return outline;
    let band = parts[0]!;
    for (let i = 1; i < parts.length; i++) {
      try {
        band = polygonClipping.union(band, parts[i]!);
      } catch {
        /* skip */
      }
    }
    const shrunk = polygonClipping.difference(toMulti(outline), band);
    const out = largestOuter(shrunk);
    // 内缩吃光轮廓时返回空，勿回退原环（0701 chamfer 锡膏 -0.75 曾整块落墨）。
    return out.length >= 3 ? out : [];
  } catch {
    return outline;
  }
}
