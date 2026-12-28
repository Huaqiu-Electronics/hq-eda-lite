import type { GerbvImage, GerbvPolyline } from "./gerbvNative";
import { chainSegments, type GeomSampleOpts, type SegInput } from "./geomSample";
import { dbuMm } from "./gerbvCommon";

/** Stroke a DBU vertex chain with a millimetre pen width. */
export function strokePoly(img: GerbvImage, xsDbu: number[], ysDbu: number[], widthMm: number, exactWidth = false, clear = false) {
  if (xsDbu.length < 2) return;
  const w = exactWidth ? widthMm : Math.max(0.01, widthMm);
  if (typeof img.createPolyline === "function") {
    const pl = img.createPolyline(dbuMm(xsDbu[0]), dbuMm(ysDbu[0]), w, clear);
    for (let i = 1; i < xsDbu.length; i++) {
      pl.addPolylineLine(dbuMm(xsDbu[i]), dbuMm(ysDbu[i]));
    }
    pl.endPolyline();
    return;
  }
  for (let i = 0; i < xsDbu.length - 1; i++) {
    img.addLine(
      dbuMm(xsDbu[i]),
      dbuMm(ysDbu[i]),
      dbuMm(xsDbu[i + 1]),
      dbuMm(ysDbu[i + 1]),
      w,
      clear
    );
  }
}

/** Emit native curve commands where the backend supports them, sampling other edges. */
function appendPolylineEdges(
  pl: GerbvPolyline,
  segs: SegInput[],
  sample?: GeomSampleOpts,
) {
  for (const s of segs) {
    const st = s.st | 0;
    const cx = s.cx ?? 0;
    const cy = s.cy ?? 0;
    // 多段线的当前位置就是弧起点，只传圆心和终点，起终点相同也不能省略。
    if (st === 2) {
      pl.addPolylineArc(
        dbuMm(cx),
        dbuMm(cy),
        dbuMm(s.x2),
        dbuMm(s.y2),
        !!s.cw
      );
    } else if (st === 4) {
      pl.addPolylineBezier2(
        dbuMm(cx),
        dbuMm(cy),
        dbuMm(s.x2),
        dbuMm(s.y2)
      );
    } else if (st === 5) {
      const c2x = s.c2x ?? cx;
      const c2y = s.c2y ?? cy;
      pl.addPolylineBezier3(
        dbuMm(cx),
        dbuMm(cy),
        dbuMm(c2x),
        dbuMm(c2y),
        dbuMm(s.x2),
        dbuMm(s.y2)
      );
    } else if (st === 3) {
      // 椭圆弧缺少原生指令。首个采样点已是当前点，从第二点开始追加。
      const sampled = chainSegments([s], sample);
      for (let i = 1; i < sampled.xs.length; i++) {
        pl.addPolylineLine(dbuMm(sampled.xs[i]), dbuMm(sampled.ys[i]));
      }
    } else {
      pl.addPolylineLine(dbuMm(s.x2), dbuMm(s.y2));
    }
  }
}

/**
 * 按输入次序描边。各段的端点和控制点使用 DBU，笔宽使用毫米。
 * 仅在写入后端时换算坐标，保持共享端点和圆心偏移的一致性。
 * 输入点列由调用方持有，过滤占位段不应改变其他图层复用的段序列。
 */
export function strokeSegs(
  img: GerbvImage,
  segs: SegInput[],
  widthMm: number,
  sample?: GeomSampleOpts,
  exactWidth = false,
  clear = false,
) {
  if (!segs.length) return;
  const wMm = exactWidth ? widthMm : Math.max(0.01, widthMm);
  // 同点直线会被绘制为闪孔，须过滤。带有效半径且圆心不同的同点圆弧则完整走一周。
  // 在 DBU 坐标上判断，避免浮点毫米换算把两端极近的有向弧误判为整圆。
  segs = segs.filter(
    (s) => s.x1 !== s.x2 || s.y1 !== s.y2 ||
      (s.st === 2 && (s.rad ?? 0) > 0 && s.cx != null && s.cy != null &&
        (s.cx !== s.x1 || s.cy !== s.y1)),
  );
  if (!segs.length) return;
  if (typeof img.createPolyline === "function") {
    const first = segs[0];
    const pl = img.createPolyline(
      dbuMm(first.x1),
      dbuMm(first.y1),
      wMm,
      clear
    );
    appendPolylineEdges(pl, segs, sample);
    pl.endPolyline();
    return;
  }
  // 老版后端没有连续描边接口，逐段输出仍使用段自身的圆心和方向。
  for (const s of segs) {
    const st = s.st | 0;
    const cx = s.cx ?? 0;
    const cy = s.cy ?? 0;
    if (st === 2 && typeof img.addArc === "function") {
      img.addArc(
        dbuMm(cx),
        dbuMm(cy),
        dbuMm(s.x1),
        dbuMm(s.y1),
        dbuMm(s.x2),
        dbuMm(s.y2),
        wMm,
        !!s.cw,
        clear
      );
      continue;
    }
    if (st === 4 && typeof img.addBezier2 === "function") {
      img.addBezier2(
        dbuMm(s.x1),
        dbuMm(s.y1),
        dbuMm(cx),
        dbuMm(cy),
        dbuMm(s.x2),
        dbuMm(s.y2),
        wMm
      );
      continue;
    }
    if (st === 5 && typeof img.addBezier3 === "function") {
      const c2x = s.c2x ?? cx;
      const c2y = s.c2y ?? cy;
      img.addBezier3(
        dbuMm(s.x1),
        dbuMm(s.y1),
        dbuMm(cx),
        dbuMm(cy),
        dbuMm(c2x),
        dbuMm(c2y),
        dbuMm(s.x2),
        dbuMm(s.y2),
        wMm
      );
      continue;
    }
    if (st === 2 || st === 3 || st === 4 || st === 5) {
      // 使用当前导出配置的采样精度，避免对不同板源强制同一弦长。
      const densified = chainSegments([s], sample);
      strokePoly(img, densified.xs, densified.ys, widthMm, exactWidth, clear);
      continue;
    }
    img.addLine(
      dbuMm(s.x1),
      dbuMm(s.y1),
      dbuMm(s.x2),
      dbuMm(s.y2),
      wMm,
      clear
    );
  }
}
