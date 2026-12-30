import { auToMmTrack, auToMmRegion, auToMmRaw } from "../util.js";
import type { AltiumPt, AltiumSheet } from "../types.js";

/** 到达弧的有向扫角。跨越零度时保持原始方向，包括优弧。 */
function sweep(a: AltiumPt, b: AltiumPt): number {
  if (!b.isArc || !(b.radiusMm > 0)) return 0;
  if (b.sweepDeg && b.entryDeg != null) return b.sweepDeg * Math.PI / 180;
  const x = a.xMm - b.cxMm, y = a.yMm - b.cyMm;
  const u = b.xMm - b.cxMm, v = b.yMm - b.cyMm;
  const delta = Math.atan2(x * v - y * u, x * u + y * v);
  if (b.clockwise) return delta > 0 ? delta - 2 * Math.PI : delta;
  return delta < 0 ? delta + 2 * Math.PI : delta;
}

/**
 * AD 显式锡膏及阻焊 Region 按 ARCRESOLUTION（毫米）形成制造轮廓。
 * 每条弧以四段为一组，从半步开始采样。凸侧使用外切线，凹侧保留圆上点。
 * 不修改扫描阶段的图元，纯直线保留各顶点，弧的分辨率不影响直线坐标。
 */
export function maskContour(
  pts: AltiumPt[], resolution: number, sheet: AltiumSheet, hole = false, gridNm = 0,
): AltiumPt[] {
  if (pts.length < 2) return pts;
  // 有图纸原点时，纯直线和带弧轮廓的公共端点必须落在同一绘图网格。
  const hasArc = pts.some(p => p.isArc);
  if (hasArc ? !(resolution > 0) || !Number.isFinite(resolution) : !sheet.originAu) return pts;
  const base = pts[0]!;
  let area2 = 0;
  // 面积包含弓形部分，两个半圆组成的环无法只靠端点确定绕向。
  const angles = pts.map((b, i) => {
    const a = pts[(i + pts.length - 1) % pts.length]!;
    const d = sweep(a, b);
    area2 += (a.xMm - base.xMm) * (b.yMm - base.yMm) - (b.xMm - base.xMm) * (a.yMm - base.yMm)
      + b.radiusMm * b.radiusMm * (d - Math.sin(d));
    return d;
  });
  if (!Number.isFinite(area2) || area2 === 0) return pts;
  const out: AltiumPt[] = [];
  const toAu = (mm: number) => Math.sign(mm) * Math.round(Math.abs(mm) * 10000 / 0.0254);
  function line(xMm: number, yMm: number) {
    // 与实际铺铜岛共用相对图纸网格。先还原 AU 再减原点，避免世界坐标二次取整。
    const origin = sheet.originAu;
    if (origin) {
      // 显式相对英制输出时，制造轮廓的端点与同层闪点共用制片精度。
      const plot = (v: number) => gridNm === 254 ? auToMmTrack(v, gridNm) : auToMmRegion(v);
      xMm = sheet.xMm + plot(toAu(xMm) - origin.x);
      yMm = sheet.yMm + plot(toAu(yMm) - origin.y);
    }
    out.push({ xMm, yMm, isArc: false, cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false });
  }
  for (let i = 0; i < pts.length; ++i) {
    const b = pts[i]!, d = angles[i]!;
    if (d !== 0) {
      const a = pts[(i + pts.length - 1) % pts.length]!;
      // 有 SA/EA 时用源角区间；端点仅负责连接相邻的边。
      const source = b.sweepDeg && b.entryDeg != null;
      const start = source ? b.entryDeg! * Math.PI / 180 : Math.atan2(a.yMm - b.cyMm, a.xMm - b.cxMm);
      const r = b.radiusMm;
      // 孔的材料侧与外环相反。分别按切线交点的超高、内接弦的弓高求角度上限。
      const tangent = (d * area2 > 0) !== hole;
      const cosine = tangent ? r / (r + resolution) : Math.max(-1, 1 - resolution / r);
      const count = 4 * Math.ceil(Math.abs(d) / (8 * Math.acos(cosine)));
      if (!Number.isSafeInteger(count) || count < 4) return pts;
      const step = d / count;
      // AD 离散环对绝对 AU 坐标截断，不能先把半径或相对位移截断。
      const cx = source ? toAu(b.cxMm) : b.cxMm, cy = source ? toAu(b.cyMm) : b.cyMm;
      const radius = (source ? toAu(r) : r) / (tangent ? Math.cos(step / 2) : 1);
      const mm = (value: number) => source ? auToMmRaw(Math.trunc(value)) : value;
      for (let k = 0; k < count; ++k) {
        const angle = start + (k + 0.5) * step;
        line(mm(cx + radius * Math.cos(angle)), mm(cy + radius * Math.sin(angle)));
      }
    }
    // 接缝沿用原顶点，不能把相邻的直线端点投到外切圆上。
    line(b.xMm, b.yMm);
  }
  return out;
}
