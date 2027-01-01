import { chainSegments, type SegInput } from "./geomSample";
import { mm } from "./gerbvCommon";
import type { GerbvImage } from "./gerbvNative";
import type { GerbvSession } from "./gerbvSession";
import { axisAlignedRectMmFromSegs } from "./gerbvShapeGeometry";

/** 只执行导入写入的正式次序。旧工程属性缺失或损坏时保持原批次。 */
export function allegroPourOrder(value: unknown): number {
  if (!value) return 0;
  try {
    const props=JSON.parse(String(value));
    return props?.version===1 && Number.isSafeInteger(props.pour_order) && props.pour_order>0
      ? props.pour_order : 0;
  } catch { return 0; }
}

/** Hole coordinates and dimensions are in mm after projection from the DBU segment table. */
export type PourFlash = {
  x: number;
  y: number;
  w: number;
  h: number;
  shape: "circle" | "rect" | "obround";
};

/**
 * Positive Allegro etch CLEAR O has an X diameter and a Y centre span.
 * Invert this primitive only for a full boundary of two outward semicircles
 * and their common tangents. Transverse slots keep their original G36 arcs.
 */
export function allegroClearObround(segs: readonly SegInput[]): PourFlash | null {
  if (segs.length !== 4) return null;
  const first = segs.findIndex((s) => s.st === 2);
  if (first < 0) return null;
  const a = segs[first]!;
  const b = segs[(first + 2) % 4]!;
  const { cx, cy, rad } = a;
  if (cx == null || cy == null || rad == null || !(rad > 0)) return null;
  if (b.st !== 2 || b.cx !== cx || b.cy == null || b.cy === cy || b.rad !== rad) return null;
  if (a.cw == null || a.cw !== b.cw) return null;

  // A connected chain with two vertical sides fixes the same pair of X endpoints on both caps.
  for (let i = 0; i < 4; i++) {
    const edge = segs[i]!;
    const next = segs[(i + 1) % 4]!;
    if (edge.x2 !== next.x1 || edge.y2 !== next.y1) return null;
    if (edge === a || edge === b) {
      if (edge.y1 !== edge.cy || edge.y2 !== edge.cy) return null;
      if (edge.sweepAngleDeg && Math.abs(edge.sweepAngleDeg) !== 180) return null;
    } else if ((edge.st !== 0 && edge.st !== 1) || edge.x1 !== edge.x2) {
      return null;
    }
  }
  const left = Math.min(a.x1, a.x2);
  const right = Math.max(a.x1, a.x2);
  if (!(left < cx && cx < right) || (a.x1 === left) !== (a.cw === (cy > b.cy))) return null;

  // Rounding x, r and x±r independently to integer DBU gives residuals dL,dR.
  // |dL|+|dR| < 2 DBU since |ex-er|+|ex+er| = 2 max(|ex|,|er|).
  // The integer residuals can therefore total at most one DBU across BOTH sides.
  if (Math.abs(left - (cx - rad)) + Math.abs(right - (cx + rad)) > 1) return null;
  return {
    shape: "obround", x: mm(cx), y: mm((cy + b.cy) / 2),
    w: mm(2 * rad), h: mm(2 * rad + Math.abs(cy - b.cy)),
  };
}

/** Four nonzero, alternating, axial sides must close at identical integer endpoints. */
export function allegroRectHole(segs: SegInput[]): PourFlash | null {
  if (segs.length !== 4) return null;
  for (let i = 0; i < 4; i++) {
    const a = segs[i]!, b = segs[(i + 1) % 4]!;
    if ((a.st !== 1 && a.st !== 0) || a.x2 !== b.x1 || a.y2 !== b.y1) return null;
    const vertical = a.x1 === a.x2;
    if (vertical === (a.y1 === a.y2) || vertical === (b.x1 === b.x2)) return null;
  }
  // A rectangle is determined by its edges. No dimensional cut-off or pad lookup is needed.
  const rect = axisAlignedRectMmFromSegs(segs);
  return rect ? { x: rect.cx, y: rect.cy, w: rect.w, h: rect.h, shape: "rect" } : null;
}

/**
 * 板框与孔都由四条轴向直边闭合。只有四条对应边在整数 DBU 上有相同的
 * 正外扩量时，孔才是该板框的等距外轮廓。不能仅按中心、外包或尺寸认定。
 */
export function isOutlineOffset(
  segs: SegInput[],
  frame: { minX: number; minY: number; maxX: number; maxY: number },
): boolean {
  if (!axisAlignedRectMmFromSegs(segs)) return false;
  const xs = segs.map(e => e.x1), ys = segs.map(e => e.y1);
  const distance = frame.minX - Math.min(...xs);
  return distance > 0 && Math.max(...xs) - frame.maxX === distance &&
    frame.minY - Math.min(...ys) === distance && Math.max(...ys) - frame.maxY === distance;
}

/**
 * ACTUAL 只有在整条边界是同一个圆时才能改用圆光圈。
 * 热焊盘窄桥插入的直边、回折或异心弧必须留在原轮廓中。
 */
export function allegroCircleHole(segs: readonly SegInput[]): PourFlash | null {
  const first = segs[0];
  if (!first || first.cw == null) return null;
  const { cx, cy, rad, cw } = first;
  if (cx == null || cy == null || rad == null || rad <= 0 ||
      ![cx, cy, rad].every(Number.isSafeInteger)) return null;

  // 正式圆弧的圆心、半径定义支撑圆。源端点按板单位取整，只用于确定方向和角区间。
  const half = (x: number, y: number) => y > 0 || (y === 0 && x > 0) ? 0 : 1;
  let turns = 0;
  for (let i = 0; i < segs.length; ++i) {
    const a = segs[i]!, next = segs[(i + 1) % segs.length]!;
    if (a.st !== 2 || a.cx !== cx || a.cy !== cy || a.rad !== rad || a.cw !== cw ||
        a.x2 !== next.x1 || a.y2 !== next.y1) return null;
    const x = a.x1 - cx, y = a.y1 - cy, u = a.x2 - cx, v = a.y2 - cy;
    if (![x, y, u, v].every(Number.isSafeInteger) || (!x && !y)) return null;
    // 按极角顺序计算跨越 +X 射线的次数，半开区间使切分点落在轴上时只计一次。
    const side = half(x, y) - half(u, v);
    const cross = BigInt(x) * BigInt(v) - BigInt(y) * BigInt(u);
    if (!side && !cross) return null;
    if ((side ? side > 0 : cross < 0n) !== cw) turns++;
  }
  if (turns !== 1) return null;
  return { x: mm(cx), y: mm(cy), w: mm(2 * rad), h: mm(2 * rad), shape: "circle" };
}

/** 光圈候选只描述孔本身，正片的板框等距轮廓由调用方保留原段。 */
export function planeFlashFromHole(
  segs: SegInput[],
  { exportProfile, sampleOpts }: Pick<GerbvSession, "exportProfile" | "sampleOpts">,
): PourFlash | null {
  if (exportProfile.vendor === "allegro") {
    // 两条显式有向半圆是区域的两条边。保留起笔点和扫角，不能把两条制片指令折成一次闪盘。
    // 孔内判断仍使用解析圆。没有正式扫角的旧数据沿用闭环识别。
    if (segs.length===2 && segs.every(e=>e.st===2 && Math.abs(e.sweepAngleDeg ?? 0)===180)) return null;
    return allegroRectHole(segs) ?? allegroCircleHole(segs);
  }
  if (segs.length < 3) return null;
  const arcs = segs.filter((s) => (s.st | 0) === 2 && Number(s.rad) > 0);
  // Native16 via antipads are typically 3–4 arc rings; keep complex cutouts as LPC.
  if (arcs.length < 3 || segs.length > 12) return null;
  const poly = chainSegments(segs, sampleOpts);
  if (poly.xs.length < 8) return null;
  let minX = Infinity,
    minY = Infinity,
    maxX = -Infinity,
    maxY = -Infinity;
  for (let i = 0; i < poly.xs.length; i++) {
    minX = Math.min(minX, poly.xs[i]!);
    maxX = Math.max(maxX, poly.xs[i]!);
    minY = Math.min(minY, poly.ys[i]!);
    maxY = Math.max(maxY, poly.ys[i]!);
  }
  const r0 = Number(arcs[0]!.rad);
  const cx0 = Number(arcs[0]!.cx ?? 0);
  const cy0 = Number(arcs[0]!.cy ?? 0);
  const sameR = arcs.every((s) => Math.abs(Number(s.rad) - r0) <= 1);
  const sameC = arcs.every(
    (s) =>
      Math.abs(Number(s.cx ?? 0) - cx0) <= 1 &&
      Math.abs(Number(s.cy ?? 0) - cy0) <= 1,
  );
  // 多圆心弧环是过孔开窗并集（39 LY2 四 via），金标保持 LPC G36，不能收成 AABB 圆。
  if (!(sameR && sameC && r0 > 50)) return null;
  const w = 2 * r0;
  const h = 2 * r0;
  const cx = cx0;
  const cy = cy0;
  // DBU threshold ≈ 0.05 mm
  if (!(w > 50) || !(h > 50)) return null;
  const wMm = mm(w);
  const hMm = mm(h);
  // Must be near-circular. Oblong / irregular SHAPE voids stay LPC (sample 03
  // had 10mm+ AABB flashes from non-via cutouts). Large circular clears (gold
  // PWR ≈8.9mm) are OK; reject only extreme tessellation blow-ups.
  if (Math.abs(wMm - hMm) > 0.05) return null;
  if (wMm > 12 || hMm > 12) return null;
  // Thermal reliefs share a round AABB but the void area is the disk minus
  // spokes. A full CLEAR flash erases those spokes (PWR file1_only).
  let shoelace = 0;
  const n = poly.xs.length;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    shoelace += poly.xs[j]! * poly.ys[i]! - poly.xs[i]! * poly.ys[j]!;
  }
  const polyArea = Math.abs(shoelace) * 0.5;
  const disk = Math.PI * (w / 2) * (h / 2);
  // Thermal/spoked voids: area << disk. Rounded-square antipads (TOP pad
  // clearances): area ≈ AABB square = 4/π·disk ≈ 1.27·disk — must stay LPC.
  if (!(disk > 0) || polyArea / disk < 0.9 || polyArea / disk > 1.05) return null;
  return {
    x: mm(cx),
    y: mm(cy),
    w: wMm,
    h: hMm,
    shape: "circle",
  };
}

/** Missing backend primitives must retain the original ring, including its arc directions. */
export function canFlashHole(img: GerbvImage, flash: PourFlash): boolean {
  if (flash.shape === "circle") return true;
  return typeof (flash.shape === "rect" ? img.addFlashRect : img.addFlashObround) === "function";
}

/** The caller checks backend support before taking a hole out of its region. */
export function emitPlaneHoleFlash(img: GerbvImage, flash: PourFlash, clear: boolean): void {
  const { x, y, w, h, shape } = flash;
  if (shape === "circle") img.addFlashCircle(x, y, w, clear);
  else if (shape === "rect") img.addFlashRect!(x, y, w, h, clear);
  else img.addFlashObround!(x, y, w, h, clear);
}
