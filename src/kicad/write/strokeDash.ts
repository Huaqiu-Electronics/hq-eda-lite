/**
 * KiCad STROKE_PARAMS 虚线展开（与 Gerber 一致：GERBER_PLOTTER::SetDash 为空，
 * 导出前拆成实线短段）。SH_RECT / SH_SIMPLE 按边重启图案；本模块按单段展开。
 */

import { dbu } from "../layers";
import type { KicadBoard } from "../types";

export type DashSeg = { x1Mm: number; y1Mm: number; x2Mm: number; y2Mm: number };

/** ISO 128-2 默认；与 pcbplotparams / RENDER_SETTINGS 一致。 */
export const DEFAULT_DASH_RATIO = 12;
export const DEFAULT_GAP_RATIO = 3;
/** KiCad render_settings.cpp correction=1.0（非视觉 0.8）。 */
const CORRECTION = 1.0;

/**
 * 由线宽与比例得到 [mark,gap,…] 周期（毫米）。
 * GetDashLength=(ratio−1)×w；GetGapLength=(ratio+1)×w；GetDotLength=0.2×w。
 */
export function strokePatternMm(
  style: string | undefined,
  widthMm: number,
  dashRatio = DEFAULT_DASH_RATIO,
  gapRatio = DEFAULT_GAP_RATIO,
): number[] | undefined {
  const w = widthMm > 0 ? widthMm : 0.1;
  const t = (style || "solid").trim().toLowerCase();
  if (!t || t === "solid" || t === "default") return undefined;
  const dash = Math.max(dashRatio - CORRECTION, 1) * w;
  const gap = Math.max(gapRatio + CORRECTION, 1) * w;
  const dot = Math.max(1 - CORRECTION, 0.2) * w;
  if (t === "dash") return [dash, gap];
  if (t === "dot") return [dot, gap];
  if (t === "dash_dot") return [dash, gap, dot, gap];
  if (t === "dash_dot_dot") return [dash, gap, dot, gap, dot, gap];
  return undefined;
}

/** PlotShape 的非实线分支只绘制边线。网格已单独展开，最小桥宽阻焊由整层成面。 */
export function normalizePatternedFills(board: KicadBoard): void {
  const { solderMaskMinWidthMm, dashLengthRatio, gapLengthRatio } = board.setup;
  function keep(shape: KicadBoard["polys"][number] | KicadBoard["circles"][number]): boolean {
    if (!shape.filled || !shape.strokeType) return true;
    if (solderMaskMinWidthMm > 0 && (shape.layer === "F.Mask" || shape.layer === "B.Mask"))
      return true;
    if (!strokePatternMm(shape.strokeType, shape.widthMm, dashLengthRatio, gapLengthRatio))
      return true;
    // 零宽虚线没有出片面积，不能落入空心图形的默认笔宽。
    if (shape.widthMm <= 0) return false;
    shape.filled = false;
    return true;
  }
  board.polys = board.polys.filter(keep);
  board.circles = board.circles.filter(keep);
}

/** 在 PlotRect 规范化角序前，按 KiCad MakeEffectiveShapes 保留每条虚线边的起笔点。 */
export function splitDashedRectangles(board: KicadBoard): void {
  board.polys = board.polys.filter(poly => {
    const pts = poly.pts;
    if (!poly.fromRect || poly.holes?.length || pts.length !== 4 || pts.some(p => p.isArc))
      return true;
    // KiCad 虚线分支只描边。启用最小桥宽的阻焊改由 GenerateLayerPoly 整层成面。
    if (poly.filled && board.setup.solderMaskMinWidthMm > 0 &&
        (poly.layer === "F.Mask" || poly.layer === "B.Mask")) return true;
    const widthMm = poly.widthMm > 0 ? poly.widthMm : 0.12;
    const { strokeType, layer, ownerRef } = poly;
    if (!strokePatternMm(strokeType, widthMm, board.setup.dashLengthRatio, board.setup.gapLengthRatio))
      return true;
    // 直角倍数旋转后用变换后的对角点先走水平边。非正交旋转保留多边形点序。
    const [a, b, c, d] = pts;
    const verticalFirst = dbu(a.xMm) === dbu(b.xMm) && dbu(b.yMm) === dbu(c.yMm) &&
      dbu(c.xMm) === dbu(d.xMm) && dbu(d.yMm) === dbu(a.yMm);
    const ring = verticalFirst ? [a, d, c, b] : pts;
    // 每条边进入普通直线写入器，独立应用线型和板级虚线比例。
    for (const [index, start] of ring.entries()) {
      const end = ring[(index + 1) % ring.length];
      board.graphics.push({ layer, ownerRef, strokeType, widthMm,
        x1Mm: start.xMm, y1Mm: start.yMm, x2Mm: end.xMm, y2Mm: end.yMm });
    }
    return false;
  });
}

/**
 * 单线段上展开虚线（偶数槽为墨、奇数槽为间隙；图案在段首重启）。
 * 对齐 STROKE_PARAMS::Stroke(SH_SEGMENT) / 单边 LINE_CHAIN 行走。
 */
export function expandDashedSegment(
  x1Mm: number,
  y1Mm: number,
  x2Mm: number,
  y2Mm: number,
  pattern: number[],
): DashSeg[] {
  if (!pattern.length) return [{ x1Mm, y1Mm, x2Mm, y2Mm }];
  const dx = x2Mm - x1Mm;
  const dy = y2Mm - y1Mm;
  const len = Math.hypot(dx, dy);
  if (len <= 1e-12) return [];
  const ux = dx / len;
  const uy = dy / len;
  const out: DashSeg[] = [];
  let element = 0;
  let remaining = pattern[0];
  let walked = 0;
  let sx = x1Mm;
  let sy = y1Mm;
  // 与 KiCad 一样用 double 累加，避免长边上误差叠出错位。
  while (walked < len - 1e-15) {
    const take = Math.min(remaining, len - walked);
    const nx = sx + ux * take;
    const ny = sy + uy * take;
    if (element % 2 === 0 && take > 1e-12) {
      out.push({ x1Mm: sx, y1Mm: sy, x2Mm: nx, y2Mm: ny });
    }
    walked += take;
    remaining -= take;
    sx = nx;
    sy = ny;
    if (remaining <= 1e-15) {
      element++;
      remaining = pattern[element % pattern.length];
    }
  }
  return out;
}

/** KiCad SH_ARC 虚线：写出坐标已是 HQ Y-up，先回到 KiCad Y-down 再按 STROKE_PARAMS 走角。 */
export function expandDashedArc(
  cxMm: number,
  cyMm: number,
  radiusMm: number,
  startXMm: number,
  startYMm: number,
  endXMm: number,
  endYMm: number,
  pattern: number[],
  strokeType: string | undefined,
  fullCircle = false,
): DashSeg[] {
  if (!(radiusMm > 0) || !pattern.length) return [];
  const style = (strokeType || "").trim().toLowerCase();
  const wrapAround = pattern.length;
  const circ = 2 * Math.PI * radiusMm;
  // 写出前已 flip Y；角度行走必须与 KiCad Y-down 的 EDA_ANGLE 同向。
  const cyK = -cyMm;
  const startYK = -startYMm;
  const endYK = -endYMm;
  let startAngle = Math.atan2(startYK - cyK, startXMm - cxMm);
  let endAngle = Math.atan2(endYK - cyK, endXMm - cxMm);
  if (fullCircle || Math.abs(endAngle - startAngle) <= 1e-12) {
    endAngle = startAngle + 2 * Math.PI;
  }
  if (startAngle > endAngle) {
    if (endAngle < 0) endAngle += 2 * Math.PI;
    else startAngle -= 2 * Math.PI;
  }
  const step = (0.5 * Math.PI) / 180;
  const out: DashSeg[] = [];
  const point = (angle: number) => ({
    xMm: cxMm + radiusMm * Math.cos(angle),
    yMm: -(cyK + radiusMm * Math.sin(angle)),
  });
  for (let i = 0; i < 10000 && startAngle < endAngle - 1e-15; i++) {
    const theta = (2 * Math.PI * pattern[i % wrapAround]) / circ;
    const markEnd = Math.min(startAngle + theta, endAngle);
    if (i % 2 === 0) {
      const subdivide =
        style === "dash" ||
        ((style === "dash_dot" || style === "dash_dot_dot") && i % wrapAround === 0);
      if (subdivide) {
        for (let current = startAngle; current < markEnd - 1e-15; current += step) {
          const next = Math.min(current + step, markEnd);
          const a = point(current);
          const b = point(next);
          out.push({ x1Mm: a.xMm, y1Mm: a.yMm, x2Mm: b.xMm, y2Mm: b.yMm });
        }
      } else {
        const a = point(startAngle);
        const b = point(markEnd);
        out.push({ x1Mm: a.xMm, y1Mm: a.yMm, x2Mm: b.xMm, y2Mm: b.yMm });
      }
    }
    startAngle = markEnd;
  }
  return out;
}
