/**
 * KiCad STROKE_PARAMS 虚线展开（与 Gerber 一致：GERBER_PLOTTER::SetDash 为空，
 * 导出前拆成实线短段）。SH_RECT / SH_SIMPLE 按边重启图案；本模块按单段展开。
 */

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
