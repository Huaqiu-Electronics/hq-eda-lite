import { bezier2Points, bezier3Points, parseControl2, type Polyline } from "../geometry/bezier";
export type { Polyline } from "../geometry/bezier";

/**
 * 段采样：直线 / 圆弧 / 椭圆弧 / 二次&三次贝塞尔 → 折线点列（DBU 或任意线性单位）。
 * GeometrySegmentKind: 1 Line / 2 Arc / 3 EllipticArc / 4 Bezier2 / 5 Bezier3
 * （0 也按直线处理）
 *
 * 采样密度由 GerberSampleParams 注入（默认对齐 KiCad）；勿在调用处写死 24/48/64。
 */

import type { GerberSampleParams } from "./gerberExportProfile";
import { GERBER_EXPORT_PROFILES } from "./gerberExportProfile";

export interface SegInput {
  st: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  cx?: number;
  cy?: number;
  /** Bezier3 第二控制点；缺省时退化为二次 */
  c2x?: number;
  c2y?: number;
  rad?: number;
  radY?: number;
  cw?: boolean;
  startAngleDeg?: number;
  sweepAngleDeg?: number;
}

/**
 * 采样密度子集；由 GerberExportProfile.sample 注入。
 * 缺省取内置 KiCad 套，避免 AD/Allegro 调用方漏传时串用对方弦化口径。
 *
 * `arcMaxSegLenMm` 此处表示**与折线坐标同单位**的最大弦长（历史字段名保留）：
 * - toGerbv（DBU）须传入 `profile.sample.arcMaxSegLenMm * 1e6`；
 * - 毫米坐标（customPad / scan）直接用 profile 的 mm 值。
 * 缺省 0 = 仅用 `arcSteps`，避免未换算的 mm 阈值误入 DBU 路径。
 */
export type GeomSampleOpts = Pick<
  GerberSampleParams,
  "arcSteps" | "circleSegments" | "roundRectArcSteps" | "arcMaxSegLenMm"
>;

/** 与 GERBER_EXPORT_PROFILES.kicad.sample 同步的默认密度（弦长默认关）。 */
const DEFAULT_SAMPLE: GeomSampleOpts = {
  arcSteps: GERBER_EXPORT_PROFILES.kicad.sample.arcSteps,
  circleSegments: GERBER_EXPORT_PROFILES.kicad.sample.circleSegments,
  roundRectArcSteps: GERBER_EXPORT_PROFILES.kicad.sample.roundRectArcSteps,
  arcMaxSegLenMm: 0,
};

/**
 * 劣弧（≤180°）对应的数学 CW 方向。
 * AD004 丝印 Region 圆角：PcbDoc 常标 clockwise=1，但几何短弧实为 CCW；
 * 按旗标走优弧会多出 ~270° 扇形（F Silk +20 mm² 级）。
 * 整圆（端点重合）仍返回 cw=true 占位，调用方应拆半圆。
 * 恰半圆（|δ|=π）：劣/优等长，见 `resolveContourArcCw`（须信存盘 cw）。
 */
export function clockwiseForMinorArc(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  cx: number,
  cy: number,
): boolean {
  const a0 = Math.atan2(y1 - cy, x1 - cx);
  const a1 = Math.atan2(y2 - cy, x2 - cx);
  let deltaCc = a1 - a0;
  while (deltaCc <= 0) deltaCc += Math.PI * 2;
  // deltaCc ∈ (0, 2π]；劣弧为 CCW 当且仅当 deltaCc ≤ π
  return deltaCc > Math.PI + 1e-12;
}

/**
 * area_figure / LPC 弧向：默认劣弧纠正；恰半圆时信存盘 cw
 * （AD005 MP 键孔：纠正会翻到错半圆，铜层 pour 用存盘则正确）。
 */
export function resolveContourArcCw(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  cx: number,
  cy: number,
  storedCw: boolean,
  minorArcFix: boolean,
): boolean {
  if (!minorArcFix) return storedCw;
  const a0 = Math.atan2(y1 - cy, x1 - cx);
  const a1 = Math.atan2(y2 - cy, x2 - cx);
  let deltaCc = a1 - a0;
  while (deltaCc <= 0) deltaCc += Math.PI * 2;
  if (Math.abs(deltaCc - Math.PI) <= 1e-9) return storedCw;
  return deltaCc > Math.PI + 1e-12;
}

function arcSweepDelta(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  cx: number,
  cy: number,
  cw: boolean,
): number {
  const a0 = Math.atan2(y1 - cy, x1 - cx);
  const a1 = Math.atan2(y2 - cy, x2 - cx);
  let delta = a1 - a0;
  if (cw) {
    while (delta > 0) delta -= Math.PI * 2;
    if (delta === 0) delta = -Math.PI * 2;
  } else {
    while (delta < 0) delta += Math.PI * 2;
    if (delta === 0) delta = Math.PI * 2;
  }
  return delta;
}

/**
 * Allegro ACTUAL VOID：恰半圆存盘 cw 走错侧时，弧中点落在顶点 AABB 外
 * （16 高条开窗宽 7.3→9.9≈+2r）。仅纠正「|sweep|≈π 且中点出盒、翻向后入盒」；
 * 优弧（>π）全翻已证伪（exp_only 升），此处不碰。
 */
export function clampArcCwToVertexAabb(segs: SegInput[]): SegInput[] {
  if (segs.length < 1) return segs;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const s of segs) {
    for (const [x, y] of [
      [s.x1, s.y1],
      [s.x2, s.y2],
    ] as const) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (!Number.isFinite(minX)) return segs;
  const pad = 100;
  const inBox = (x: number, y: number) =>
    x >= minX - pad && x <= maxX + pad && y >= minY - pad && y <= maxY + pad;

  let changed = false;
  const out = segs.map((s) => {
    if ((s.st | 0) !== 2) return s;
    const cx = s.cx ?? 0;
    const cy = s.cy ?? 0;
    const r = Math.hypot(s.x1 - cx, s.y1 - cy);
    if (!(r > 1e-9)) return s;
    const stored = !!s.cw;
    const delta = arcSweepDelta(s.x1, s.y1, s.x2, s.y2, cx, cy, stored);
    // 只收恰半圆错侧；优弧不动。
    if (Math.abs(Math.abs(delta) - Math.PI) > 1e-9) return s;
    const a0 = Math.atan2(s.y1 - cy, s.x1 - cx);
    const mid = (d: number) => {
      const a = a0 + d / 2;
      return [cx + r * Math.cos(a), cy + r * Math.sin(a)] as const;
    };
    const [mx, my] = mid(delta);
    if (inBox(mx, my)) return s;
    const deltaFlip = arcSweepDelta(s.x1, s.y1, s.x2, s.y2, cx, cy, !stored);
    const [fx, fy] = mid(deltaFlip);
    if (!inBox(fx, fy)) return s;
    changed = true;
    return { ...s, cw: !stored };
  });
  return changed ? out : segs;
}

function arcPoints(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  cx: number,
  cy: number,
  clockwise: boolean,
  steps = DEFAULT_SAMPLE.arcSteps,
  maxSegLenMm = DEFAULT_SAMPLE.arcMaxSegLenMm,
): Polyline {
  const r = Math.max(Math.hypot(x1 - cx, y1 - cy), Math.hypot(x2 - cx, y2 - cy));
  if (r <= 1e-9) return { xs: [x1, x2], ys: [y1, y2] };
  const a0 = Math.atan2(y1 - cy, x1 - cx);
  const a1 = Math.atan2(y2 - cy, x2 - cx);
  let delta = a1 - a0;
  if (clockwise) {
    while (delta > 0) delta -= Math.PI * 2;
    if (delta === 0) delta = -Math.PI * 2;
  } else {
    while (delta < 0) delta += Math.PI * 2;
    if (delta === 0) delta = Math.PI * 2;
  }
  // 注意：勿在此强制优弧→劣弧。Allegro 铺铜 VOID 孔命中（skipViaInPourHole）
  // 依赖段表 cw 的采样环；强扭劣弧会使紧凑 antipad 漏检 → SIG 过孔暗闪 575→669。
  // Altium 丝印 Region 劣弧纠正走 clockwiseForMinorArc（appendContourEdges / segsToLpcCmds）。
  // arcMaxSegLenMm>0：按弧长/弦长定段（与 FreePoly/custom 弧同口径）；否则 arcSteps。
  let n: number;
  if (maxSegLenMm > 0) {
    const arcLen = Math.abs(delta) * r;
    n = Math.max(8, Math.min(256, Math.ceil(arcLen / Math.max(1e-3, maxSegLenMm))));
  } else {
    n = Math.max(8, Math.min(64, Math.ceil((Math.abs(delta) / Math.PI) * steps)));
  }
  const xs = new Array(n + 1);
  const ys = new Array(n + 1);
  for (let i = 0; i <= n; i++) {
    const a = a0 + (delta * i) / n;
    xs[i] = cx + r * Math.cos(a);
    ys[i] = cy + r * Math.sin(a);
  }
  xs[0] = x1;
  ys[0] = y1;
  xs[n] = x2;
  ys[n] = y2;
  return { xs, ys };
}

function ellipticArcPoints(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  startDeg: number,
  sweepDeg: number,
  steps = DEFAULT_SAMPLE.arcSteps,
  maxSegLen = DEFAULT_SAMPLE.arcMaxSegLenMm,
): Polyline {
  const rX = Math.abs(rx) || 1;
  const rY = Math.abs(ry) || rX;
  const sweep = sweepDeg || 360;
  const sweepRad = (Math.abs(sweep) * Math.PI) / 180;
  // 椭圆按平均半径估弧长；maxSegLen>0 时与圆弧同口径定段。
  let n: number;
  if (maxSegLen > 0) {
    const rMean = (rX + rY) * 0.5;
    const arcLen = sweepRad * rMean;
    n = Math.max(8, Math.min(256, Math.ceil(arcLen / Math.max(1e-3, maxSegLen))));
  } else {
    n = Math.max(8, Math.min(64, Math.ceil((Math.abs(sweep) / 360) * steps * 2)));
  }
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i <= n; i++) {
    const a = ((startDeg + (sweep * i) / n) * Math.PI) / 180;
    xs.push(cx + rX * Math.cos(a));
    ys.push(cy + rY * Math.sin(a));
  }
  return { xs, ys };
}

/** 正圆折线（闭合，末点=首点）；n 缺省用 KiCad circleSegments。 */
function circlePoly(
  cx: number,
  cy: number,
  radius: number,
  n = DEFAULT_SAMPLE.circleSegments
): Polyline {
  return ellipticArcPoints(cx, cy, radius, radius, 0, 360, n);
}

/**
 * Mask 开窗弦化误差：金标 0.79×0.69 RR 在 maxError=0.005mm 下
 * CornerList→Square 收→∪exact 的弦长/顶点数与 REF 一致；0.005 会塌成粗多边形。
 */
const KICAD_MASK_MAX_ERROR_DBU = 5000;

function kiRoundHalfAway(v: number): number {
  return v >= 0 ? Math.floor(v + 0.5) : Math.ceil(v - 0.5);
}

/** KiCad `GetArcToSegmentCount`（整圆/弧，度）。 */
function getArcToSegmentCount(
  radius: number,
  errorMax: number,
  arcAngleDeg: number,
): number {
  const r = Math.max(1, Math.abs(radius));
  const err = Math.max(1, Math.abs(errorMax));
  const rel = Math.min(1, err / r);
  let arcInc = ((180 / Math.PI) * Math.acos(1 - rel)) * 2;
  arcInc = Math.min(360 / 8, arcInc);
  return Math.max(kiRoundHalfAway(Math.abs(arcAngleDeg) / arcInc), 2);
}

/**
 * PlotSolderMaskLayer 圆开窗：对齐 `TransformCircleToPolygon` +
 * `DISABLE_ARC_RADIUS_CORRECTION`（不外扩半径）。
 * 段数上取 8 的倍数；起笔角 = δ/2。
 * @param rDbu 半径（DBU=nm）
 * @param maxErrDbu 默认 0.005mm（见 KICAD_MASK_MAX_ERROR_DBU）
 */
function kicadMaskCirclePoly(
  cx: number,
  cy: number,
  rDbu: number,
  maxErrDbu = KICAD_MASK_MAX_ERROR_DBU,
): Polyline {
  const r = Math.max(1, Math.abs(rDbu));
  const err = Math.max(1, Math.abs(maxErrDbu));
  let n = getArcToSegmentCount(r, err, 360);
  n = Math.max(8, Math.ceil(Math.max(n, 2) / 8) * 8);
  const delta = 360 / n;
  const start = delta / 2;
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = ((start + delta * i) * Math.PI) / 180;
    xs.push(cx + r * Math.cos(a));
    ys.push(cy + r * Math.sin(a));
  }
  xs.push(xs[0]!);
  ys.push(ys[0]!);
  return { xs, ys };
}

/**
 * Mask 椭圆/腰圆开窗（stadium）：两端半圆弦化与 `kicadMaskCirclePoly` 同口径
 * （段数×8、起笔 δ/2，避免卡在 0°/90° 顶点）。
 * CornerList 满圆角会在长轴端点落顶点 → bbox 顶到 r（002 JST oval Lite 2.102 vs 金标 2.093）。
 */
export function kicadMaskOvalPoly(
  ox: number,
  oy: number,
  w: number,
  h: number,
  maxErrDbu = KICAD_MASK_MAX_ERROR_DBU,
): Polyline {
  const sx = Math.abs(w) / 2;
  const sy = Math.abs(h) / 2;
  const r = Math.min(sx, sy);
  if (r <= 1e-9) return rectPoly(ox, oy, w, h);
  const err = Math.max(1, Math.abs(maxErrDbu));
  let n = getArcToSegmentCount(r, err, 360);
  n = Math.max(8, Math.ceil(Math.max(n, 2) / 8) * 8);
  const delta = 360 / n;
  const start = delta / 2;
  const cx0 = ox + sx;
  const cy0 = oy + sy;
  const xs: number[] = [];
  const ys: number[] = [];
  const push = (x: number, y: number) => {
    xs.push(cx0 + x);
    ys.push(cy0 + y);
  };
  // 半圆内点：相对圆心极角从 a0 到 a1（CCW，不含端点）
  const pushArc = (
    acx: number,
    acy: number,
    a0Deg: number,
    a1Deg: number,
  ) => {
    for (let a = a0Deg + start; a < a1Deg - 1e-9; a += delta) {
      const rad = (a * Math.PI) / 180;
      push(acx + r * Math.cos(rad), acy + r * Math.sin(rad));
    }
  };
  if (w >= h) {
    // 横放腰圆：左右半圆，上下直边
    const cL = -sx + r;
    const cR = sx - r;
    push(cL, -r);
    push(cR, -r);
    pushArc(cR, 0, -90, 90);
    push(cR, r);
    push(cL, r);
    pushArc(cL, 0, 90, 270);
  } else {
    // 竖放腰圆：上下半圆，左右直边
    const cB = -sy + r;
    const cT = sy - r;
    push(r, cB);
    push(r, cT);
    pushArc(0, cT, 0, 180);
    push(-r, cT);
    push(-r, cB);
    pushArc(0, cB, 180, 360);
  }
  xs.push(xs[0]!);
  ys.push(ys[0]!);
  return { xs, ys };
}

/**
 * Mask 圆角矩形/椭圆开窗：对齐 KiCad `CornerListToPolygon`（ERROR_INSIDE 路径，
 * DISABLE_ARC 下与 OUTSIDE 同顶点）+ 几何放大 clearance 后 Square 收。
 * 角点顺序与 `roundRectPoly` 同为 CCW（y-up）。
 * 满圆角腰圆请用 `kicadMaskOvalPoly`（勿走 CornerList）。
 */
function kicadMaskRoundRectPoly(
  ox: number,
  oy: number,
  w: number,
  h: number,
  radius: number,
  maxErrDbu = KICAD_MASK_MAX_ERROR_DBU,
): Polyline {
  const r = Math.max(0, Math.min(radius, Math.abs(w) / 2, Math.abs(h) / 2));
  if (r <= 1e-9) return rectPoly(ox, oy, w, h);
  const sx = w / 2;
  const sy = h / 2;
  const cx0 = ox + sx;
  const cy0 = oy + sy;
  // 尖角（相对中心）：BL → BR → TR → TL
  const corners: Array<{ x: number; y: number; r: number }> = [
    { x: -sx, y: -sy, r },
    { x: sx, y: -sy, r },
    { x: sx, y: sy, r },
    { x: -sx, y: sy, r },
  ];
  const xs: number[] = [];
  const ys: number[] = [];
  const err = Math.max(1, Math.abs(maxErrDbu));
  let inx = corners[0]!.x - corners[3]!.x;
  let iny = corners[0]!.y - corners[3]!.y;
  const resize = (x: number, y: number, len: number): [number, number] => {
    const L = Math.hypot(x, y);
    if (L < 1e-12) return [0, 0];
    return [(x * len) / L, (y * len) / L];
  };
  for (let n = 0; n < 4; n++) {
    const cur = corners[n]!;
    const next = corners[(n + 1) % 4]!;
    const outx = next.x - cur.x;
    const outy = next.y - cur.y;
    const endAngle = 90;
    const numSegs = Math.max(16, getArcToSegmentCount(cur.r, err, 360));
    const angDelta = 360 / numSegs;
    let lastSeg = endAngle;
    while (lastSeg > angDelta) lastSeg -= angDelta;
    let angPos = lastSeg === 0 ? angDelta : (angDelta + lastSeg) / 2;
    const [rix, riy] = resize(inx, iny, cur.r);
    const arcStartX = cur.x - rix;
    const arcStartY = cur.y - riy;
    // Perpendicular = (-y, x) → 弯向矩形内侧
    const [px, py] = resize(-iny, inx, cur.r);
    const arcCx = arcStartX + px;
    const arcCy = arcStartY + py;
    // Reflect arcStart over corner→center
    const dx = arcCx - cur.x;
    const dy = arcCy - cur.y;
    const den = dx * dx + dy * dy || 1;
    const t =
      ((arcStartX - cur.x) * dx + (arcStartY - cur.y) * dy) / den;
    const qx = cur.x + t * dx;
    const qy = cur.y + t * dy;
    const arcEndX = 2 * qx - arcStartX;
    const arcEndY = 2 * qy - arcStartY;
    const ox0 = arcStartX - arcCx;
    const oy0 = arcStartY - arcCy;
    xs.push(cx0 + arcStartX);
    ys.push(cy0 + arcStartY);
    for (; angPos < endAngle; angPos += angDelta) {
      const a = (angPos * Math.PI) / 180;
      const c = Math.cos(a);
      const s = Math.sin(a);
      xs.push(cx0 + ox0 * c - oy0 * s + arcCx);
      ys.push(cy0 + ox0 * s + oy0 * c + arcCy);
    }
    xs.push(cx0 + arcEndX);
    ys.push(cy0 + arcEndY);
    inx = outx;
    iny = outy;
  }
  xs.push(xs[0]!);
  ys.push(ys[0]!);
  return { xs, ys };
}

/** 轴对齐矩形（闭合） */
function rectPoly(ox: number, oy: number, w: number, h: number): Polyline {
  return {
    xs: [ox, ox + w, ox + w, ox, ox],
    ys: [oy, oy, oy + h, oy + h, oy],
  };
}

/** 圆角矩形（闭合） */
function roundRectPoly(
  ox: number,
  oy: number,
  w: number,
  h: number,
  radius: number,
  arcSteps = DEFAULT_SAMPLE.roundRectArcSteps
): Polyline {
  const r = Math.max(0, Math.min(radius, Math.abs(w) / 2, Math.abs(h) / 2));
  if (r <= 1e-9) return rectPoly(ox, oy, w, h);
  const x0 = ox;
  const y0 = oy;
  const x1 = ox + w;
  const y1 = oy + h;
  const xs: number[] = [];
  const ys: number[] = [];
  const pushArc = (cx: number, cy: number, a0: number, a1: number) => {
    for (let i = 0; i <= arcSteps; i++) {
      const a = a0 + ((a1 - a0) * i) / arcSteps;
      xs.push(cx + r * Math.cos(a));
      ys.push(cy + r * Math.sin(a));
    }
  };
  // 从底边左圆角起顺时针外环（CCW：左下→右下→右上→左上）
  pushArc(x0 + r, y0 + r, Math.PI, Math.PI * 1.5);
  pushArc(x1 - r, y0 + r, Math.PI * 1.5, Math.PI * 2);
  pushArc(x1 - r, y1 - r, 0, Math.PI * 0.5);
  pushArc(x0 + r, y1 - r, Math.PI * 0.5, Math.PI);
  xs.push(xs[0]);
  ys.push(ys[0]);
  return { xs, ys };
}

/** 正多边形（闭合）；radius 为外接圆半径 */
function regularPolygon(
  cx: number,
  cy: number,
  radius: number,
  sides: number,
  rotationDeg = 0
): Polyline {
  const n = Math.max(3, sides | 0);
  const rot = (rotationDeg * Math.PI) / 180;
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = rot + (2 * Math.PI * i) / n;
    xs.push(cx + radius * Math.cos(a));
    ys.push(cy + radius * Math.sin(a));
  }
  xs.push(xs[0]);
  ys.push(ys[0]);
  return { xs, ys };
}

/** 椭圆（闭合）；n 缺省用 KiCad circleSegments。 */
function ellipsePoly(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  n = DEFAULT_SAMPLE.circleSegments
): Polyline {
  return ellipticArcPoints(cx, cy, rx, ry, 0, 360, n);
}

/**
 * 将一段几何采样为折线（含起点与终点）。
 * @param sample 厂商采样密度；缺省 KiCad。
 */
function sampleSegment(s: SegInput, sample: GeomSampleOpts = DEFAULT_SAMPLE): Polyline {
  const st = s.st | 0;
  const cx = s.cx ?? 0;
  const cy = s.cy ?? 0;
  const steps = sample.arcSteps ?? DEFAULT_SAMPLE.arcSteps;
  const maxSeg =
    sample.arcMaxSegLenMm ?? DEFAULT_SAMPLE.arcMaxSegLenMm;
  if (st === 2) {
    return arcPoints(s.x1, s.y1, s.x2, s.y2, cx, cy, !!s.cw, steps, maxSeg);
  }
  if (st === 3) {
    const rx = Math.abs(s.rad || 0) || Math.hypot(s.x1 - cx, s.y1 - cy);
    const ry = Math.abs(s.radY || 0) || rx;
    if (s.sweepAngleDeg) {
      return ellipticArcPoints(
        cx,
        cy,
        rx,
        ry,
        s.startAngleDeg || 0,
        s.sweepAngleDeg,
        steps,
        maxSeg,
      );
    }
    return arcPoints(s.x1, s.y1, s.x2, s.y2, cx, cy, !!s.cw, steps, maxSeg);
  }
  if (st === 4) {
    return bezier2Points(s.x1, s.y1, cx, cy, s.x2, s.y2);
  }
  if (st === 5) {
    const c2x = s.c2x ?? cx;
    const c2y = s.c2y ?? cy;
    return bezier3Points(s.x1, s.y1, cx, cy, c2x, c2y, s.x2, s.y2);
  }
  return { xs: [s.x1, s.x2], ys: [s.y1, s.y2] };
}

/**
 * 串联多段为一条折线（跳过各段重复起点）。
 */
function chainSegments(
  segs: SegInput[],
  sample: GeomSampleOpts = DEFAULT_SAMPLE,
): Polyline {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const s of segs) {
    const poly = sampleSegment(s, sample);
    if (!poly.xs.length) continue;
    if (!xs.length) {
      xs.push(...poly.xs);
      ys.push(...poly.ys);
    } else {
      xs.push(...poly.xs.slice(1));
      ys.push(...poly.ys.slice(1));
    }
  }
  return { xs, ys };
}

/**
 * 从 copper_pour / area raw_geom_json 的 outline/holes.segments 解析段。
 * kind: 1 Line / 2 Arc / 4 Bezier2 / 5 Bezier3
 */
function segsFromGeomJsonRing(ring: unknown): SegInput[] {
  if (!ring || typeof ring !== "object") return [];
  const r = ring as {
    segments?: Array<Record<string, unknown>>;
    points?: Array<{ x?: unknown; y?: unknown }>;
  };
  const out: SegInput[] = [];
  if (Array.isArray(r.segments) && r.segments.length) {
    for (const s of r.segments) {
      const kind = Number(s.kind ?? s.segment_kind ?? s.segment_type ?? 1) || 1;
      const start = (s.start || {}) as { x?: unknown; y?: unknown };
      const end = (s.end || {}) as { x?: unknown; y?: unknown };
      const center = (s.center || {}) as { x?: unknown; y?: unknown };
      const c1 = (s.control1 || s.control || {}) as { x?: unknown; y?: unknown };
      const c2 = (s.control2 || {}) as { x?: unknown; y?: unknown };
      const x1 = Number(start.x ?? s.x1 ?? 0);
      const y1 = Number(start.y ?? s.y1 ?? 0);
      const x2 = Number(end.x ?? s.x2 ?? 0);
      const y2 = Number(end.y ?? s.y2 ?? 0);
      const isBez = kind === 4 || kind === 5;
      out.push({
        st: kind,
        x1,
        y1,
        x2,
        y2,
        cx: Number(isBez ? c1.x ?? center.x ?? 0 : center.x ?? c1.x ?? 0),
        cy: Number(isBez ? c1.y ?? center.y ?? 0 : center.y ?? c1.y ?? 0),
        c2x: c2.x != null ? Number(c2.x) : undefined,
        c2y: c2.y != null ? Number(c2.y) : undefined,
        rad: Number(s.radius_x ?? s.radius ?? 0),
        radY: Number(s.radius_y ?? 0),
        cw: !!(s.clockwise ?? s.cw),
        startAngleDeg: Number(s.start_angle_degrees ?? s.start_angle_deg ?? 0),
        sweepAngleDeg: Number(s.sweep_angle_degrees ?? s.sweep_angle_deg ?? 0),
      });
    }
    return out;
  }
  if (Array.isArray(r.points) && r.points.length >= 2) {
    for (let i = 0; i < r.points.length - 1; i++) {
      out.push({
        st: 1,
        x1: Number(r.points[i].x),
        y1: Number(r.points[i].y),
        x2: Number(r.points[i + 1].x),
        y2: Number(r.points[i + 1].y),
      });
    }
    const a = r.points[0];
    const b = r.points[r.points.length - 1];
    if (Number(a.x) !== Number(b.x) || Number(a.y) !== Number(b.y)) {
      out.push({
        st: 1,
        x1: Number(b.x),
        y1: Number(b.y),
        x2: Number(a.x),
        y2: Number(a.y),
      });
    }
  }
  return out;
}

export {
  arcPoints,
  bezier2Points,
  bezier3Points,
  circlePoly,
  kicadMaskCirclePoly,
  // kicadMaskOvalPoly：已在上方 export function，勿重复
  kicadMaskRoundRectPoly,
  KICAD_MASK_MAX_ERROR_DBU,
  rectPoly,
  roundRectPoly,
  regularPolygon,
  ellipsePoly,
  sampleSegment,
  chainSegments,
  parseControl2,
  segsFromGeomJsonRing,
  DEFAULT_SAMPLE,
};
