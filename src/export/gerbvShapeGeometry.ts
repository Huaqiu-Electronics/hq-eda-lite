import { cellInt, cellNum } from "../../orm";
import type { GerbvHole, GerbvImage, GerbvPolygon, GerbvPolyline } from "./gerbvNative";
import {
  chainSegments,
  clampArcCwToVertexAabb,
  resolveContourArcCw,
  parseControl2,
  type GeomSampleOpts,
  type Polyline,
  type SegInput,
} from "./geomSample";
import { circleFrom3 } from "../kicad/scanUtil";
import { MM_TO_DBU, dbuMm } from "./gerbvCommon";

/** Stroke a DBU vertex chain with a millimetre pen width. */
export function strokePoly(img: GerbvImage, xsDbu: number[], ysDbu: number[], widthMm: number) {
  if (xsDbu.length < 2) return;
  const w = Math.max(0.01, widthMm);
  if (typeof img.createPolyline === "function") {
    const pl = img.createPolyline(dbuMm(xsDbu[0]), dbuMm(ysDbu[0]), w);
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
      w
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
 * 描边多段线：createPolyline(起点) + add* 终点。
 */
export function strokeSegs(
  img: GerbvImage,
  segs: SegInput[],
  widthMm: number,
  sample?: GeomSampleOpts,
) {
  if (!segs.length) return;
  const wMm = Math.max(0.01, widthMm);
  // KiCad 无零长 D03；hqpcbx 偶发 start==end 占位段 → addLine 变 flash，丝印 XOR 噪点。
  segs = segs.filter(
    (s) => Math.hypot(s.x2 - s.x1, s.y2 - s.y1) > 1e-6,
  );
  if (!segs.length) return;
  if (typeof img.createPolyline === "function") {
    const first = segs[0];
    const pl = img.createPolyline(
      dbuMm(first.x1),
      dbuMm(first.y1),
      wMm
    );
    appendPolylineEdges(pl, segs, sample);
    pl.endPolyline();
    return;
  }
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
        !!s.cw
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
      const densified = chainSegments([s], sample);
      strokePoly(img, densified.xs, densified.ys, widthMm);
      continue;
    }
    img.addLine(
      dbuMm(s.x1),
      dbuMm(s.y1),
      dbuMm(s.x2),
      dbuMm(s.y2),
      wMm
    );
  }
}

type ContourTarget = GerbvPolygon | GerbvHole;

/** 起点已在 create*；从 index 1 起追加折线点 */
function appendPolyPointsFrom(
  target: ContourTarget,
  xsDbu: number[],
  ysDbu: number[],
  from = 1
) {
  for (let i = from; i < xsDbu.length; i++) {
    target.addPolygonLine(dbuMm(xsDbu[i]), dbuMm(ysDbu[i]));
  }
}

/** 折线点列 → 单 region（无孔） */
export function fillPolyPoints(img: GerbvImage, xsDbu: number[], ysDbu: number[]) {
  if (xsDbu.length < 3) return;
  if (typeof img.createPolygon !== "function") {
    strokePoly(img, xsDbu, ysDbu, 0.1);
    return;
  }
  const poly = img.createPolygon(dbuMm(xsDbu[0]), dbuMm(ysDbu[0]));
  appendPolyPointsFrom(poly, xsDbu, ysDbu, 1);
  poly.endArea();
}

/** 局部多边形按逆时针（CCW）焊盘角旋到板坐标后填充，与 distPointToPad / pinGeometry 一致 */
export function fillRotatedPolyCcw(
  img: GerbvImage,
  cx: number,
  cy: number,
  poly: Polyline,
  cos: number,
  sin: number,
) {
  const xs = poly.xs.map((v, i) => cx + v * cos - poly.ys[i] * sin);
  const ys = poly.ys.map((v, i) => cy + poly.xs[i] * sin + v * cos);
  fillPolyPoints(img, xs, ys);
}

/** 起点已在 create*；只追加各段终点 */
function appendContourEdges(
  target: ContourTarget,
  segs: SegInput[],
  sample?: GeomSampleOpts,
  /** 劣弧纠正仅非 Edge 的 area_figure（AD004 丝印/锡膏 Region 圆角旗标反）；Edge 挖槽须按段表 cw（AD001）。 */
  minorArcFix = false,
) {
  for (const s of segs) {
    const st = s.st | 0;
    const cx = s.cx ?? 0;
    const cy = s.cy ?? 0;
    if (st === 2) {
      // 劣弧方向：AD004 丝印 Region 圆角 flag 常与几何短弧相反；半圆信存盘。
      const cw = resolveContourArcCw(
        s.x1,
        s.y1,
        s.x2,
        s.y2,
        cx,
        cy,
        !!s.cw,
        minorArcFix,
      );
      target.addPolygonArc(
        dbuMm(cx),
        dbuMm(cy),
        dbuMm(s.x2),
        dbuMm(s.y2),
        cw,
      );
    } else if (st === 4) {
      target.addPolygonBezier2(
        dbuMm(cx),
        dbuMm(cy),
        dbuMm(s.x2),
        dbuMm(s.y2)
      );
    } else if (st === 5) {
      const c2x = s.c2x ?? cx;
      const c2y = s.c2y ?? cy;
      target.addPolygonBezier3(
        dbuMm(cx),
        dbuMm(cy),
        dbuMm(c2x),
        dbuMm(c2y),
        dbuMm(s.x2),
        dbuMm(s.y2)
      );
    } else if (st === 3) {
      const sampled = chainSegments([s], sample);
      for (let i = 1; i < sampled.xs.length; i++) {
        target.addPolygonLine(
          dbuMm(sampled.xs[i]),
          dbuMm(sampled.ys[i])
        );
      }
    } else {
      target.addPolygonLine(dbuMm(s.x2), dbuMm(s.y2));
    }
  }
}

/** 轮廓段 → 单 region（无孔） */
/** Emit one filled outer contour with no hole polarity transitions. */
function fillContourSegs(
  img: GerbvImage,
  segs: SegInput[],
  sample?: GeomSampleOpts,
) {
  if (!segs.length) return;
  if (typeof img.createPolygon !== "function") {
    const densified = chainSegments(segs, sample);
    strokePoly(img, densified.xs, densified.ys, 0.1);
    return;
  }
  const first = segs[0];
  const poly = img.createPolygon(dbuMm(first.x1), dbuMm(first.y1));
  appendContourEdges(poly, segs, sample);
  poly.endArea();
}

/** 点环 → appendRegionLpc 折线命令（坐标 mm） */
function ringToLpcCmds(xsDbu: number[], ysDbu: number[]): object[] {
  if (xsDbu.length < 3) return [];
  const cmds: object[] = [
    { t: "L", x: dbuMm(xsDbu[0]!), y: dbuMm(ysDbu[0]!) },
  ];
  for (let i = 1; i < xsDbu.length; i++) {
    cmds.push({ t: "L", x: dbuMm(xsDbu[i]!), y: dbuMm(ysDbu[i]!) });
  }
  return cmds;
}

/** 外环 + 孔（点列） */
export function fillRegionWithHoles(
  img: GerbvImage,
  outer: Polyline | null,
  holes: Polyline[],
  strokeOnly: boolean,
  strokeMm = 0.1
) {
  if (!outer || outer.xs.length < 2) return;
  if (strokeOnly) {
    strokePoly(img, outer.xs, outer.ys, strokeMm);
    for (const h of holes) strokePoly(img, h.xs, h.ys, strokeMm);
    return;
  }
  // 与铜皮 fillRings 同路：appendRegionLpc。createHole 多岛/多孔时会丢外环
  // （0830 QFN 热焊盘 F.Mask 岛 5.2×4.5+9 孔 → 仅碎三角，金标整岛消失）。
  if (typeof img.appendRegionLpc === "function") {
    const outerCmds = ringToLpcCmds(outer.xs, outer.ys);
    const holeCmds = holes
      .filter((h) => h.xs.length >= 3)
      .map((h) => ringToLpcCmds(h.xs, h.ys))
      .filter((c) => c.length >= 2);
    if (outerCmds.length >= 2) {
      img.appendRegionLpc(outerCmds, holeCmds);
      return;
    }
  }
  if (typeof img.createPolygon !== "function") {
    strokePoly(img, outer.xs, outer.ys, strokeMm);
    return;
  }
  const poly = img.createPolygon(dbuMm(outer.xs[0]), dbuMm(outer.ys[0]));
  appendPolyPointsFrom(poly, outer.xs, outer.ys, 1);
  for (const h of holes) {
    if (h.xs.length < 3) continue;
    const hole = poly.createHole(dbuMm(h.xs[0]), dbuMm(h.ys[0]));
    appendPolyPointsFrom(hole, h.xs, h.ys, 1);
    hole.endHole();
  }
  poly.endArea();
}

/** SegInput[] → appendRegionLpc 命令（与 createImage({unit:'mm'}) 一致，坐标用 mm） */
export function segsToLpcCmds(
  segs: SegInput[],
  opts?: {
    altiumProfile?: boolean;
    altiumArcChordMm?: number;
    lpcTangentChords?: boolean;
    inchArcChords?: boolean;
    minorArcFix?: boolean;
    sample?: GeomSampleOpts;
  },
): object[] {
  if (!segs.length) return [];
  const cmds: object[] = [
    { t: "L", x: dbuMm(segs[0].x1), y: dbuMm(segs[0].y1) },
  ];
  for (const s of segs) {
    const st = s.st | 0;
    if (
      st === 2 &&
      (opts?.altiumProfile || opts?.inchArcChords || opts?.lpcTangentChords)
    ) {
      const cx = dbuMm(s.cx ?? 0);
      const cy = dbuMm(s.cy ?? 0);
      const x1 = dbuMm(s.x1);
      const y1 = dbuMm(s.y1);
      const x2 = dbuMm(s.x2);
      const y2 = dbuMm(s.y2);
      const r = Math.hypot(x1 - cx, y1 - cy);
      const a0 = Math.atan2(y1 - cy, x1 - cx);
      const a1 = Math.atan2(y2 - cy, x2 - cx);
      let delta = a1 - a0;
      const cw = resolveContourArcCw(
        s.x1,
        s.y1,
        s.x2,
        s.y2,
        s.cx ?? 0,
        s.cy ?? 0,
        !!s.cw,
        !!opts?.minorArcFix,
      );
      if (cw) {
        while (delta > 0) delta -= Math.PI * 2;
        if (delta === 0) delta = -Math.PI * 2;
      } else {
        while (delta < 0) delta += Math.PI * 2;
        if (delta === 0) delta = Math.PI * 2;
      }
      // Allegro 金标是英寸 Gerber。比较器按弧长(英寸)/0.05 取弦，且至少 8 段。
      // 毫米文件里写真弧会被收成更密的弦，相对金标多挖/多铺约 0.02 mm 的弦高。
      if (opts?.inchArcChords && r > 1e-9) {
        const arcIn = (r / 25.4) * Math.abs(delta);
        const n = Math.max(8, Math.min(360, Math.floor(arcIn / 0.05)));
        for (let i = 1; i <= n; i++) {
          if (i === n) {
            cmds.push({ t: "L", x: x2, y: y2 });
          } else {
            const a = a0 + (delta * i) / n;
            cmds.push({
              t: "L",
              x: cx + r * Math.cos(a),
              y: cy + r * Math.sin(a),
            });
          }
        }
        continue;
      }
      // Profile cutouts use intersections of successive tangents, not
      // chords inscribed in the source circle. AD001 has 8 tangent intervals
      // per quarter arc and 12 per half arc.
      if (opts?.lpcTangentChords) {
        const sweep = Math.abs(delta);
        const n =
          Math.abs(sweep - Math.PI / 2) < 1e-4 ? 8 :
          Math.abs(sweep - Math.PI) < 1e-4 ? 12 : 0;
        if (n && r > 1e-9) {
          const step = delta / n;
          const vertexRadius = r / Math.cos(step / 2);
          for (let i = 0; i < n; i++) {
            const a = a0 + (i + 0.5) * step;
            cmds.push({
              t: "L",
              x: cx + vertexRadius * Math.cos(a),
              y: cy + vertexRadius * Math.sin(a),
            });
          }
          cmds.push({ t: "L", x: x2, y: y2 });
          continue;
        }
      }
      // Altium 非 Profile 弧：锡膏/丝印默认弧长/0.05mm。
      // 阻焊键孔（altiumArcChordMm<0）：金标半步采样 2.5°+5°·k（AD005），非端点等分。
      if (opts?.altiumProfile && r > 1e-9) {
        if (opts.altiumArcChordMm != null && opts.altiumArcChordMm < 0) {
          const nSec = Math.max(
            8,
            Math.min(64, Math.round(Math.abs(delta) / (Math.PI / 36))),
          );
          const step = delta / nSec;
          for (let i = 0; i < nSec; i++) {
            const a = a0 + (i + 0.5) * step;
            cmds.push({
              t: "L",
              x: cx + r * Math.cos(a),
              y: cy + r * Math.sin(a),
            });
          }
          cmds.push({ t: "L", x: x2, y: y2 });
          continue;
        }
        const chordMm =
          opts.altiumArcChordMm != null && opts.altiumArcChordMm > 0
            ? opts.altiumArcChordMm
            : 0.05;
        const nCh = Math.max(
          8,
          Math.min(64, Math.ceil((r * Math.abs(delta)) / chordMm)),
        );
        for (let i = 1; i <= nCh; i++) {
          if (i === nCh) {
            cmds.push({ t: "L", x: x2, y: y2 });
          } else {
            const a = a0 + (delta * i) / nCh;
            cmds.push({
              t: "L",
              x: cx + r * Math.cos(a),
              y: cy + r * Math.sin(a),
            });
          }
        }
        continue;
      }
    }
    if (st === 2) {
      const cxStore = s.cx ?? 0;
      const cyStore = s.cy ?? 0;
      const cw = resolveContourArcCw(
        s.x1,
        s.y1,
        s.x2,
        s.y2,
        cxStore,
        cyStore,
        !!s.cw,
        !!opts?.minorArcFix,
      );
      cmds.push({
        t: "A",
        cx: dbuMm(cxStore),
        cy: dbuMm(cyStore),
        x: dbuMm(s.x2),
        y: dbuMm(s.y2),
        cw,
      });
    } else if (st === 3 || st === 4 || st === 5) {
      const sampled = chainSegments([s], opts?.sample);
      for (let i = 1; i < sampled.xs.length; i++) {
        cmds.push({
          t: "L",
          x: dbuMm(sampled.xs[i]),
          y: dbuMm(sampled.ys[i]),
        });
      }
    } else {
      cmds.push({ t: "L", x: dbuMm(s.x2), y: dbuMm(s.y2) });
    }
  }
  return cmds;
}

/**
 * 轴对齐矩形（恰 4 条直线段）：AD003 丝印 Fill 金标用 `%ADD*R*` flash，
 * G36 折线在 2540DPI 有 ~0.066 mm²/块外缘 XOR。
 */
export function axisAlignedRectMmFromSegs(
  segs: SegInput[],
): { cx: number; cy: number; w: number; h: number } | null {
  if (segs.length !== 4) return null;
  for (const s of segs) {
    // segment_type 1 = 直线；允许 0 默认。
    if (s.st !== 1 && s.st !== 0) return null;
    const ax = Math.abs(s.x1 - s.x2);
    const ay = Math.abs(s.y1 - s.y2);
    // 非轴对齐（斜边）
    if (ax > 1 && ay > 1) return null;
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const s of segs) {
    minX = Math.min(minX, s.x1, s.x2);
    maxX = Math.max(maxX, s.x1, s.x2);
    minY = Math.min(minY, s.y1, s.y2);
    maxY = Math.max(maxY, s.y1, s.y2);
  }
  const w = dbuMm(maxX - minX);
  const h = dbuMm(maxY - minY);
  if (!(w > 1e-9) || !(h > 1e-9)) return null;
  return {
    cx: dbuMm((minX + maxX) / 2),
    cy: dbuMm((minY + maxY) / 2),
    w,
    h,
  };
}

/**
 * 轴对齐四边形段 → PlotRect 角序 TL→TR→BR→BL（Y-up）。
 * 仅用于底阻焊（1001）：V5 Y 翻转后 B.Mask `fp_rect` 绕向相反（054）；
 * 顶阻焊金标为反 PlotRect，不可套用。非 AA / 非 4 边原样返回。
 */
export function plotRectOrderSegs(segs: SegInput[]): SegInput[] {
  if (!axisAlignedRectMmFromSegs(segs)) return segs;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const s of segs) {
    minX = Math.min(minX, s.x1, s.x2);
    maxX = Math.max(maxX, s.x1, s.x2);
    minY = Math.min(minY, s.y1, s.y2);
    maxY = Math.max(maxY, s.y1, s.y2);
  }
  const edge = (
    x1: number,
    y1: number,
    x2: number,
    y2: number,
  ): SegInput => ({
    st: 1,
    x1,
    y1,
    x2,
    y2,
    cx: 0,
    cy: 0,
    rad: 0,
    radY: 0,
    cw: false,
    startAngleDeg: 0,
    sweepAngleDeg: 0,
  });
  return [
    edge(minX, maxY, maxX, maxY),
    edge(maxX, maxY, maxX, minY),
    edge(maxX, minY, minX, minY),
    edge(minX, minY, minX, maxY),
  ];
}

/**
 * AD005 Profile：大圆角在 hqpcbx 常被折成 ~13 段短弦（金标单段 G03 r≈3.235）。
 * 把拟合误差小的短线串收成一段 Arc，供 strokeSegs→addArc 写出 G02/G03。
 * 坐标为 DBU；仅收 r≳1.5mm 的串，避免误伤已是 Arc 的 1mm 小圆角旁直线。
 */
export function collapseBoardOutlineFilletChords(segs: SegInput[]): SegInput[] {
  if (segs.length < 8) return segs;
  const minChord = 0.05 * MM_TO_DBU;
  const maxChord = 1.2 * MM_TO_DBU;
  const minR = 1.5 * MM_TO_DBU;
  const maxErr = 0.02 * MM_TO_DBU;
  const out: SegInput[] = [];
  let i = 0;
  while (i < segs.length) {
    const s0 = segs[i]!;
    const st0 = s0.st | 0;
    const L0 = Math.hypot(s0.x2 - s0.x1, s0.y2 - s0.y1);
    if (st0 > 1 || L0 < minChord || L0 > maxChord) {
      out.push(s0);
      i++;
      continue;
    }
    let j = i;
    const pts: { x: number; y: number }[] = [{ x: s0.x1, y: s0.y1 }];
    while (j < segs.length) {
      const s = segs[j]!;
      const st = s.st | 0;
      const L = Math.hypot(s.x2 - s.x1, s.y2 - s.y1);
      if (st > 1 || L < minChord || L > maxChord) break;
      if (j > i) {
        const prev = segs[j - 1]!;
        if (
          Math.hypot(s.x1 - prev.x2, s.y1 - prev.y2) > 1e-3 * MM_TO_DBU
        ) {
          break;
        }
      }
      pts.push({ x: s.x2, y: s.y2 });
      j++;
    }
    const nSeg = j - i;
    if (nSeg >= 8) {
      const n = pts.length;
      let sx = 0;
      let sy = 0;
      let sx2 = 0;
      let sy2 = 0;
      let sxy = 0;
      let sx3 = 0;
      let sy3 = 0;
      let sx2y = 0;
      let sxy2 = 0;
      for (const p of pts) {
        const x = p.x;
        const y = p.y;
        sx += x;
        sy += y;
        sx2 += x * x;
        sy2 += y * y;
        sxy += x * y;
        sx3 += x * x * x;
        sy3 += y * y * y;
        sx2y += x * x * y;
        sxy2 += x * y * y;
      }
      const A = n * sx2 - sx * sx;
      const B = n * sxy - sx * sy;
      const C = n * sy2 - sy * sy;
      const D = 0.5 * (n * sx3 + n * sxy2 - sx * sx2 - sx * sy2);
      const E = 0.5 * (n * sx2y + n * sy3 - sy * sx2 - sy * sy2);
      const den = A * C - B * B;
      if (Math.abs(den) > 1e-6) {
        const cx = (D * C - B * E) / den;
        const cy = (A * E - B * D) / den;
        let rSum = 0;
        for (const p of pts) rSum += Math.hypot(p.x - cx, p.y - cy);
        const r = rSum / n;
        let err = 0;
        for (const p of pts) {
          err = Math.max(err, Math.abs(Math.hypot(p.x - cx, p.y - cy) - r));
        }
        if (r >= minR && err <= maxErr) {
          const a0 = segs[i]!;
          const a1 = segs[j - 1]!;
          let arcCx = cx;
          let arcCy = cy;
          let arcR = r;
          // 近 90°（|Δx|≈|Δy|）：金标轴对齐圆心 + r=|Δx|（AD005 r=3.235）。
          // 拟合折线得 r≈3.224 → 弧上 1px 条 residual≈0.056。
          const dx = a1.x2 - a0.x1;
          const dy = a1.y2 - a0.y1;
          const adx = Math.abs(dx);
          const ady = Math.abs(dy);
          if (
            adx >= minR &&
            ady >= minR &&
            Math.abs(adx - ady) <= 0.02 * MM_TO_DBU
          ) {
            // 两个轴对齐候选均距端点 =|Δx|；取离折线拟合圆心近者
            // （另一候选会走错 90°/错向 → G02 优弧，XOR~0.56）。
            const cands: [number, number][] = [
              [a1.x2, a0.y1],
              [a0.x1, a1.y2],
            ];
            let best: { cx: number; cy: number; d: number } | null = null;
            for (const [qx, qy] of cands) {
              const onCirc =
                Math.abs(Math.hypot(a0.x1 - qx, a0.y1 - qy) - adx) +
                Math.abs(Math.hypot(a1.x2 - qx, a1.y2 - qy) - adx);
              if (onCirc > 0.02 * MM_TO_DBU) continue;
              const d = Math.hypot(qx - cx, qy - cy);
              if (!best || d < best.d) best = { cx: qx, cy: qy, d };
            }
            if (best) {
              arcCx = best.cx;
              arcCy = best.cy;
              arcR = adx;
            }
          }
          // 2D cross (start−c)×(end−c)：>0 为数学 CCW → Gerber G03 → cw=false
          const cross =
            (a0.x1 - arcCx) * (a1.y2 - arcCy) -
            (a0.y1 - arcCy) * (a1.x2 - arcCx);
          out.push({
            st: 2,
            x1: a0.x1,
            y1: a0.y1,
            x2: a1.x2,
            y2: a1.y2,
            cx: arcCx,
            cy: arcCy,
            rad: arcR,
            cw: cross < 0,
          });
          i = j;
          continue;
        }
      }
    }
    out.push(s0);
    i++;
  }
  return out;
}

/** 外环 + 孔（段列表） */
export function fillRegionWithHoleSegs(
  img: GerbvImage,
  outerSegs: SegInput[],
  holeSegLists: SegInput[][],
  strokeOnly: boolean,
  strokeMm = 0.1,
  localHoles = false,
  lpcOpts?: {
    collapseNearCircle?: boolean;
    altiumProfile?: boolean;
    altiumArcChordMm?: number;
    lpcTangentChords?: boolean;
    inchArcChords?: boolean;
    minorArcFix?: boolean;
    /** 孔轮廓一律劣弧；未设时回落 minorArcFix。 */
    holeMinorArcFix?: boolean;
    /** 孔弧：优弧中点出顶点 AABB 则翻 cw。 */
    holeArcAabbClamp?: boolean;
    sample?: GeomSampleOpts;
  },
) {
  if (!outerSegs.length) return;
  const sample = lpcOpts?.sample;
  const prepHole = (h: SegInput[]) =>
    lpcOpts?.holeArcAabbClamp ? clampArcCwToVertexAabb(h) : h;
  if (strokeOnly) {
    strokeSegs(img, outerSegs, strokeMm, sample);
    for (const hs of holeSegLists) strokeSegs(img, prepHole(hs), strokeMm, sample);
    return;
  }
  const outerFix = !!lpcOpts?.minorArcFix;
  const holeFix =
    lpcOpts?.holeMinorArcFix !== undefined
      ? !!lpcOpts.holeMinorArcFix
      : outerFix;
  const holeLpcOpts =
    holeFix === outerFix ? lpcOpts : { ...lpcOpts, minorArcFix: holeFix };
  // 铜皮快路径：直接 RS-274X，避免 nets / createHole
  const canKeepHolesLocal = localHoles && holeSegLists.length > 0 &&
    typeof img.createPolygon === "function";
  if (!canKeepHolesLocal && typeof img.appendRegionLpc === "function") {
    const outer = segsToLpcCmds(outerSegs, lpcOpts);
    const holes = holeSegLists
      .filter((h) => h.length >= 1)
      .map((h) => segsToLpcCmds(prepHole(h), holeLpcOpts));
    if (outer.length >= 2) img.appendRegionLpc(outer, holes, lpcOpts);
    return;
  }
  if (typeof img.createPolygon !== "function") {
    strokeSegs(img, outerSegs, strokeMm, sample);
    return;
  }
  const first = outerSegs[0];
  const poly = img.createPolygon(dbuMm(first.x1), dbuMm(first.y1));
  appendContourEdges(poly, outerSegs, sample, outerFix);
  for (const hs of holeSegLists) {
    if (!hs.length) continue;
    const clamped = prepHole(hs);
    const hf = clamped[0];
    const hole = poly.createHole(dbuMm(hf.x1), dbuMm(hf.y1));
    appendContourEdges(hole, clamped, sample, holeFix);
    hole.endHole();
  }
  poly.endArea();
}

/** Read a line or curve from its formal geometry columns in DBU. */
export function segFromRow(
  row: Record<string, string>,
  x1k: string,
  y1k: string,
  x2k: string,
  y2k: string,
  cxk: string,
  cyk: string,
  radk: string,
  extraKey?: string
): SegInput {
  const st = cellInt(row, "segment_type", 1);
  const extra = extraKey ? String(row[extraKey] || "") : "";
  const c2 = st === 5 ? parseControl2(extra) : null;
  return {
    st,
    x1: cellNum(row, x1k),
    y1: cellNum(row, y1k),
    x2: cellNum(row, x2k),
    y2: cellNum(row, y2k),
    cx: cellNum(row, cxk),
    cy: cellNum(row, cyk),
    rad: cellNum(row, radk),
    radY: cellNum(row, "radius_y", 0) || cellNum(row, "radius_y_mm", 0),
    cw: cellInt(row, "clockwise") !== 0,
    startAngleDeg: Number(row.start_angle_deg || 0) || 0,
    sweepAngleDeg: Number(row.sweep_angle_deg || 0) || 0,
    c2x: c2?.c2x,
    c2y: c2?.c2y,
  };
}

/**
 * TraceSegment 弧：兼容圆心合同（Allegro 等）与 V5 显示用的弧中点合同（KiCad 导入）。
 * 若 cx/cy 到两端距离 ≈ radius → 圆心；否则按 start/mid/end 三点还原圆心。
 */
export function resolveTraceArcCenter(seg: SegInput): SegInput {
  if ((seg.st | 0) !== 2) return seg;
  const cx = seg.cx ?? 0;
  const cy = seg.cy ?? 0;
  const rStored = seg.rad ?? 0;
  const d0 = Math.hypot(seg.x1 - cx, seg.y1 - cy);
  const d1 = Math.hypot(seg.x2 - cx, seg.y2 - cy);
  const eps = Math.max(10, (rStored > 0 ? rStored : Math.max(d0, d1)) * 1e-6);
  if (
    rStored > 0 &&
    Math.abs(d0 - rStored) <= eps &&
    Math.abs(d1 - rStored) <= eps
  ) {
    return seg;
  }
  const c = circleFrom3(seg.x1, seg.y1, cx, cy, seg.x2, seg.y2);
  if (!c) return seg;
  return { ...seg, cx: c.cx, cy: c.cy, rad: c.radius, cw: c.clockwise };
}

export function addMirroredText(
  img: GerbvImage,
  ox: number,
  oy: number,
  text: string,
  textOpts: Parameters<NonNullable<GerbvImage["addText"]>>[3]
) {
  if (typeof img.addText !== "function") return;
  // 走 addText mirrorX：Newstroke 用 trunc(origin−frac)，避免钩子先 KiROUND 再取反 +1nm。
  img.addText(ox, oy, text, {
    ...textOpts,
    mirrorX: true,
  });
}

export const pointInRing = (x: number, y: number, xs: number[], ys: number[]): boolean => {
  let inside = false;
  for (let i = 0, j = xs.length - 1; i < xs.length; j = i++) {
    const yi = ys[i]!;
    const yj = ys[j]!;
    if (yi > y === yj > y) continue;
    const xi = xs[i]!;
    const xj = xs[j]!;
    const xHit = ((xj - xi) * (y - yi)) / (yj - yi) + xi;
    if (x < xHit) inside = !inside;
  }
  return inside;
};
/**
 * 闭多边形含边界（非启发）：射线法常把落在水平边/顶点上的盘心判外；
 * Cadence ACTUAL 外环含边，同网 via 落在 pour 边线上仍属岛铜连通（14 LYR3 GND 簇）。
 */
export const pointInOrOnRing = (
  x: number,
  y: number,
  xs: number[],
  ys: number[],
): boolean => {
  if (pointInRing(x, y, xs, ys)) return true;
  const eps2 = 1e-12; // mm²：仅几何落边，不扩 pad 半径
  for (let i = 0, j = xs.length - 1; i < xs.length; j = i++) {
    const x1 = xs[j]!;
    const y1 = ys[j]!;
    const x2 = xs[i]!;
    const y2 = ys[i]!;
    const vx = x2 - x1;
    const vy = y2 - y1;
    const len2 = vx * vx + vy * vy;
    if (len2 < 1e-24) {
      const dx = x - x1;
      const dy = y - y1;
      if (dx * dx + dy * dy <= eps2) return true;
      continue;
    }
    let t = ((x - x1) * vx + (y - y1) * vy) / len2;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const dx = x - (x1 + t * vx);
    const dy = y - (y1 + t * vy);
    if (dx * dx + dy * dy <= eps2) return true;
  }
  return false;
};
