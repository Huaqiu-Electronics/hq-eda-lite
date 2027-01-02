import { cellInt, cellNum } from "../../orm";
import type { GerbvHole, GerbvImage, GerbvPolygon } from "./gerbvNative";
import {
  chainSegments,
  clampArcCwToVertexAabb,
  resolveContourArcCw,
  parseControl2,
  type GeomSampleOpts,
  type Polyline,
  type SegInput,
} from "./geomSample";
import { LayerType } from "../kicad/layers";
import { circleFrom3 } from "../kicad/scanUtil";
import { MM_TO_DBU, dbuMm } from "./gerbvCommon";

import { strokePoly, strokeSegs } from "./gerbvStroke";
export { strokePoly, strokeSegs };

/**
 * V5 的 KicadModelWrite 在元件区存放估算的三维器件体，diameter_mm 表示体高。
 * 二维图只消费源 CrtYd 图形。保留有原始用途的区域，不能按层号排除整层。
 */
export function isKicadModelBody(row: Record<string, string>): boolean {
  if (cellInt(row, "figure_type") !== 5 || cellInt(row, "geometry_type") !== 4 ||
      cellInt(row, "is_filled") !== 1 || row.usage_raw || !(cellNum(row, "diameter_mm") > 0)) return false;
  const layer = cellInt(row, "layer_id");
  // 三维体的板面与元件区须成对，原始图形和没有板面标记的图形仍正常出图。
  return (layer === LayerType.ComponentAreaTop && row.corner_usage === "top") ||
    (layer === LayerType.ComponentAreaBottom && row.corner_usage === "bottom");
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
  strokeMm = 0.1,
  clear = false,
) {
  if (!outer || outer.xs.length < 2) return;
  if (strokeOnly) {
    strokePoly(img, outer.xs, outer.ys, strokeMm, false, clear);
    for (const h of holes) strokePoly(img, h.xs, h.ys, strokeMm, false, clear);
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
      img.appendRegionLpc(outerCmds, holeCmds, { clear });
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
  // 正式表为整数 DBU。哪怕一端偏移一个单位，也要按原有斜边出图。
  // 四条非零直边须首尾相连，水平和垂直交替，才能以矩形替代原轮廓。
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]!;
    const next = segs[(i + 1) % segs.length]!;
    if (s.st !== 1 && s.st !== 0) return null;
    if (s.x2 !== next.x1 || s.y2 !== next.y1) return null;
    const vertical = s.x1 === s.x2;
    if (vertical === (s.y1 === s.y2) || vertical === (next.x1 === next.x2)) return null;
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
    clear?: boolean;
  },
) {
  if (!outerSegs.length) return;
  const sample = lpcOpts?.sample;
  const prepHole = (h: SegInput[]) =>
    lpcOpts?.holeArcAabbClamp ? clampArcCwToVertexAabb(h) : h;
  if (strokeOnly) {
    strokeSegs(img, outerSegs, strokeMm, sample, false, !!lpcOpts?.clear);
    for (const hs of holeSegLists) strokeSegs(img, prepHole(hs), strokeMm, sample, false, !!lpcOpts?.clear);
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
    // CPR1 铜段只保留有符号 sweep_angle_deg：负扫角为顺时针。旧表仍写 clockwise。
    cw:
      row.clockwise != null && String(row.clockwise) !== ""
        ? cellInt(row, "clockwise") !== 0
        : (Number(row.sweep_angle_deg || 0) || 0) < 0,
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
