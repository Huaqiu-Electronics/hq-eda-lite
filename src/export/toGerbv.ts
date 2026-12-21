/**
 * hqpcb ProjectTables → libgerbv 几何 → RS-274X / Drill。
 * 坐标：ORM 为 mm/DBU；js-gerbv create_* 默认 mm。
 *
 * 覆盖：走线/丝印/线型图元（直线·弧·椭圆弧·Bezier2/3）；
 * graphic_label → addText（Hershey；中文等走 TTF/OTF fontFile）；
 * area_figure / copper_pour 带孔填充多边形（外环 DARK + 孔 CLEAR/%LPC*%），
 * 边支持直线/弧/贝塞尔采样；圆/椭圆/矩形/圆角矩形/正多边形。
 */
import { cellInt, cellNum } from "../../orm";
import type { ProjectTables } from "../../orm";
import {
  conductorLayers,
  copperSpan,
  normalizeCopperLayerId,
} from "../board/layerSpan";
import {
  isUnplacedOwned,
  viaAntipadDiametersByLayer,
  viaPadDiametersByLayer,
  viaThermalDiametersByLayer,
} from "../board/objectViews";
import { footprintViaId } from "../board/footprintVias";
import { pinGeometry } from "../board/pinGeometry";
import {
  loadGerbvNative,
  type GerbvHole,
  type GerbvImage,
  type GerbvPolygon,
  type GerbvPolyline,
} from "./gerbvNative";
import {
  fontconfigHasFamily,
  resolveExactFontFile,
  resolveFontFile,
  resolveKicadPlotFont,
  resolveProjectFontFile,
  textNeedsTtf,
} from "./cjkFont";
import {
  chainSegments,
  circlePoly,
  clampArcCwToVertexAabb,
  resolveContourArcCw,
  ellipsePoly,
  kicadMaskCirclePoly,
  kicadMaskOvalPoly,
  kicadMaskRoundRectPoly,
  KICAD_MASK_MAX_ERROR_DBU,
  parseControl2,
  rectPoly,
  regularPolygon,
  roundRectPoly,
  type GeomSampleOpts,
  type Polyline,
  type SegInput,
} from "./geomSample";
import {
  parseAltiumPlaneRules,
  selectPlaneClearance,
  selectPlaneConnect,
  type PlaneObjCtx,
  type PlaneRuleRow,
} from "./altiumPlaneScope";
import { circleFrom3 } from "../kicad/scanUtil";
import { kicadTrackArcPlot } from "./kicadTrackArc";
import {
  ALLEGRO_MACRO10_MM,
  ALLEGRO_MACRO11_MM,
  ALLEGRO_MACRO12_MM,
  type AllegroFabNcPrim,
} from "./allegroFabNcMacros";
import {
  figureLpcOptsFromProfile,
  pourLpcOptsFromProfile,
  type GerberExportOptions,
  type GerberExportProfile,
} from "./gerberExportProfile";
import {
  plotOriginFromKicadParams,
  resolveExportWithKicadPlot,
} from "./kicadGerberParams";
import type { KicadPcbPlotParams } from "../kicad/pcbPlotParams";
import { mergeCustomPadOutline } from "../kicad/customPadUnion";
import { quantizeFlashXyAltiumF32 } from "../altium/util.js";
import Clipper from "../kicadToVenus/vendor/clipper.cjs";

const MM_TO_DBU = 1e6;
const BENCH = process.env.GERBER_BENCH === "1";
const SILK_LAYER_TOP = 1004;
const SILK_LAYER_BOTTOM = 1005;
const MASK_LAYER_TOP = 1000;
const MASK_LAYER_BOTTOM = 1001;
const PASTE_LAYER_TOP = 1002;
const PASTE_LAYER_BOTTOM = 1003;

/**
 * KiCad 光绘参数：优先 HQPCBX global（导入写入的 pcbplotparams），
 * 否则 sibling .kicad_pcb。见 kicadGerberParams.ts。
 */
function solderMaskMinWidthMm(plot: KicadPcbPlotParams): number {
  return plot.solderMaskMinWidthMm > 0 ? plot.solderMaskMinWidthMm : 0;
}

/** KiCad pcbplotparams.subtractmaskfromsilk → 丝印按阻焊开窗 %LPC*% 挖空 */
function subtractMaskFromSilk(plot: KicadPcbPlotParams): boolean {
  return !!plot.subtractMaskFromSilk;
}

/** KiCad fp_line / 丝印 graphic_path 缺省线宽 0.12mm；其它层仍 0.15 */
function defaultGraphicStrokeMm(layerId: number, rawW: number): number {
  if (rawW > 1e-9) return rawW;
  return layerId === SILK_LAYER_TOP || layerId === SILK_LAYER_BOTTOM
    ? 0.12
    : 0.15;
}

function benchMark(label: string, t0: bigint): bigint {
  if (!BENCH) return t0;
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.error(`[gerber-bench] ${label} ${ms.toFixed(0)}ms`);
  return process.hrtime.bigint();
}

function mm(v: number): number {
  return v / MM_TO_DBU;
}

function dbuMm(v: number): number {
  return mm(v);
}

export interface GerberLayerFile {
  name: string;
  data: Buffer;
}

export interface GerberFromProject {
  files: GerberLayerFile[];
}

export type LayerKind = "copper" | "silk" | "outline" | "mask" | "other";

/** 工程 → gerbv 图层（供 Gerber / PNG 共用） */
export interface GerbvBuiltLayer {
  layerId: number;
  /** 系统名：logical_layer_name / cad_layer_name */
  name: string;
  /**
   * 用户可见 alias：优先 layer_stack.layer_name（如 Top/L2），
   * 否则回退 name。
   */
  alias: string;
  kind: LayerKind;
  image: GerbvImage;
}

export interface GerbvDrillLayer {
  name: string;
  fromLayer: number;
  toLayer: number;
  through: boolean;
  plated: boolean;
  image: GerbvImage;
}

export interface GerbvFromProject {
  layers: GerbvBuiltLayer[];
  drill: GerbvImage | null;
  drills: GerbvDrillLayer[];
}

function classifyLayer(
  lid: number,
  meta: Map<number, { conductor: boolean; group: string; name: string }>
): LayerKind {
  if (lid === 3000) return "outline";
  const m = meta.get(lid);
  if (m?.conductor) return "copper";
  const g = (m?.group || "").toLowerCase();
  if (g.includes("silk")) return "silk";
  if (g.includes("mask") || g.includes("solder")) return "mask";
  if (lid === 1004 || lid === 1005) return "silk";
  return "other";
}

/**
 * 铜层 Gerber 文件名：Top/Bottom 固定；内电平面与信号内层分别编号
 *（金标 InP→CopperPlaneN.GPN；Signal_k→CopperConductor{k+1}.Gk）。
 */
function layerFileName(
  kind: LayerKind,
  lid: number,
  name: string,
  copperOrder: string[] = [],
  copperFileByLid?: Map<number, string>,
): string {
  const safe = String(name || "L" + lid).replace(/[^\w.-]+/g, "_");
  if (kind === "outline") return "BoardOutline.GKO";
  if (kind === "silk") return lid === 1005 ? "SilkBottom.GBO" : "SilkTop.GTO";
  if (lid === 1000) return "Soldermask_Top.GBR";
  if (lid === 1001) return "Soldermask_Bottom.GBR";
  if (lid === 1002) return "Pastemask_Top.GBR";
  if (lid === 1003) return "Pastemask_Bottom.GBR";
  if (lid === 2002) return "Assembly_Top.GBR";
  if (lid === 2003) return "Assembly_Bottom.GBR";
  if (lid === 2004) return "Placement_Top.GBR";
  if (lid === 2005) return "Placement_Bottom.GBR";
  if (lid === 2006) return "Placement_All.GBR";
  if (lid === 6000) return "Dimension_Top.GBR";
  if (lid === 9100 || /^solderpad/i.test(safe)) return "SolderPad_Top.GBR";
  if (kind === "copper") {
    const mapped = copperFileByLid?.get(lid);
    if (mapped) return mapped;
    const key = normalizeCopperLayerId(lid);
    const idx = copperOrder.indexOf(key);
    if (copperOrder.length >= 1 && idx === 0) return "CopperTop.GTL";
    if (copperOrder.length >= 2 && idx === copperOrder.length - 1) {
      return "CopperBottom.GBL";
    }
    return `Copper${safe}.G${lid}`;
  }
  return `${safe}.GBR`;
}

/**
 * 按 layer_stack 的 signal/plane 为各导体 lid 生成与金标比对表一致的文件名。
 * KiCad：全部 .Cu 为正片物理序，一律 CopperConductor（power 的 function=Plane 不改文件名）。
 * Altium：InP→CopperPlaneN.GPN，信号内层按信号序 CopperConductor。
 */
function buildCopperFileNameMap(
  proj: ProjectTables,
  copperOrder: string[],
  vendor?: string,
): Map<number, string> {
  const out = new Map<number, string>();
  if (copperOrder.length < 2) return out;
  // KiCad 比对表与 lite 一致：内层按物理序 CopperConductor{i+1}.Gi，不拆 Plane 名。
  const splitPlaneNames = vendor === "altium";
  const planeFlags: boolean[] = [];
  for (const row of proj.rows("layer_stack")) {
    const typ = String(row.layer_type || "").toLowerCase();
    const func = String(row.function_name || "").toLowerCase();
    const isCopperRow =
      typ === "signal" ||
      typ === "plane" ||
      typ === "conductor" ||
      func === "signal" ||
      func === "plane";
    if (!isCopperRow) continue;
    planeFlags.push(typ === "plane" || func === "plane");
  }
  let signalMid = 0;
  let planeMid = 0;
  for (let i = 0; i < copperOrder.length; i++) {
    const lid = Number(normalizeCopperLayerId(copperOrder[i]!));
    if (!Number.isFinite(lid)) continue;
    if (i === 0) {
      out.set(lid, "CopperTop.GTL");
      continue;
    }
    if (i === copperOrder.length - 1) {
      out.set(lid, "CopperBottom.GBL");
      continue;
    }
    const isPlane = splitPlaneNames && planeFlags[i] === true;
    if (isPlane) {
      planeMid++;
      out.set(lid, `CopperPlane${planeMid}.GP${planeMid}`);
    } else {
      signalMid++;
      out.set(lid, `CopperConductor${signalMid + 1}.G${signalMid}`);
    }
  }
  return out;
}

function strokePoly(img: GerbvImage, xsDbu: number[], ysDbu: number[], widthMm: number) {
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
function strokeSegs(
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
function fillPolyPoints(img: GerbvImage, xsDbu: number[], ysDbu: number[]) {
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
function fillRotatedPolyCcw(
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
function fillRegionWithHoles(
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
function segsToLpcCmds(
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
function axisAlignedRectMmFromSegs(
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
function plotRectOrderSegs(segs: SegInput[]): SegInput[] {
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
function collapseBoardOutlineFilletChords(segs: SegInput[]): SegInput[] {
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
function fillRegionWithHoleSegs(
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

function segFromRow(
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
function resolveTraceArcCenter(seg: SegInput): SegInput {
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

function addMirroredText(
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

function isHoleContour(contourType: number): boolean {
  // 1=外环；2=孔；其它非 0/1 也按孔处理
  return contourType === 2 || contourType > 2;
}

/**
 * 是否 KiCad 导入工程：图元名 / 叠构模板带 `kicad_`（Lite zone、V5 outline 等）。
 * 用于关闭 Allegro plane 片膜焊盘网过滤（KiCad power 层仍为正片全 flash）。
 */
function projectLooksLikeKicad(proj: ProjectTables): boolean {
  for (const row of proj.rows("layer_stack_template")) {
    if (String(row.template_key || "").toLowerCase().includes("kicad")) return true;
  }
  for (const table of ["area_figure", "copper_pour", "graphic_label"] as const) {
    for (const row of proj.rows(table)) {
      const name = String(row.figure_name || row.label_name || row.text || "");
      if (name.toLowerCase().includes("kicad_")) return true;
      if (String(row.origin || "").toLowerCase() === "kicad") return true;
    }
  }
  return false;
}

/**
 * 工程表 → 各层 gerbv image（坐标 mm）。
 *
 * 铺铜 / 图形 / FreePoly pad 只走 copper_pour_*、area_figure_*、pad_geometry_contour*
 * 等段表；禁止 raw_geom_json、
 * sibling .kicad_pcb filled_polygon 等金标旁路（等于用 plot 结果冒充导入几何）。
 *
 * @param opts.vendor 导出参数集（kicad|altium|allegro|auto）；有工程时缺省 auto。
 */
function projectToGerbvLayers(
  proj: ProjectTables,
  opts?: GerberExportOptions,
): GerbvFromProject {
  let tBench = process.hrtime.bigint();
  const gerbv = loadGerbvNative();
  // 厂商套（默认 kicad）+ 工程内 pcbplotparams（精度/aux/min_width/subtractmask…）。
  const { profile: exportProfile, plot: kicadPlot } = resolveExportWithKicadPlot(
    proj,
    opts,
  );
  // arcMaxSegLen：profile 为 mm；geomSample 与 DBU 坐标同单位 → ×1e6。
  const sampleOpts: GeomSampleOpts = {
    arcSteps: exportProfile.sample.arcSteps,
    circleSegments: exportProfile.sample.circleSegments,
    roundRectArcSteps: exportProfile.sample.roundRectArcSteps,
    arcMaxSegLenMm:
      exportProfile.sample.arcMaxSegLenMm > 0
        ? exportProfile.sample.arcMaxSegLenMm * MM_TO_DBU
        : 0,
  };
  const meta = new Map<
    number,
    { conductor: boolean; group: string; name: string; alias: string }
  >();
  for (const row of proj.rows("layer")) {
    const lid = cellInt(row, "layer_id");
    const name = String(row.logical_layer_name || row.cad_layer_name || "L" + lid);
    meta.set(lid, {
      conductor: cellInt(row, "is_conductor") !== 0,
      group: String(row.layer_group || ""),
      name,
      alias: name,
    });
  }
  // layer_stack.layer_name = 用户 alias（Top/L2…）；system_id 对齐 logical/cad 名
  for (const row of proj.rows("layer_stack")) {
    const sysId = String(row.system_id || "").trim();
    const alias = String(row.layer_name || "").trim();
    if (!sysId || !alias) continue;
    for (const m of meta.values()) {
      if (m.name === sysId || m.name.replace(/\s+/g, "") === sysId.replace(/\s+/g, "")) {
        m.alias = alias;
      }
    }
  }
  // Allegro plane films: dark pour → clear antipad (VOID/flash) → dark PIN/VIA
  // island. Pour runs first; pad/via dark flashes must still paint on planes.
  // KiCad power 层虽可标 Plane，Gerber 仍是正片铜+全量焊盘 flash（非 Cadence 按网过滤）。
  // 011 V5：In4/In6 function=Plane → 仅 pour 同网留 D03，其余焊盘全丢 → sig≈90。
  // plane 过滤改由 exportProfile.planePadNetFilter 控制（默认 KiCad=关）。
  const fromKicad =
    exportProfile.vendor === "kicad" || projectLooksLikeKicad(proj);
  const fromAltiumVendor = exportProfile.vendor === "altium";
  const planeLayerIds = new Set<number>();
  /**
   * Altium Internal Plane：金标为 Negative 开窗（板边 pullback + hole+2×PlaneClearance）。
   * PlaneConnect=Direct + 同网：免开窗；Relief 仍开窗（热焊盘走正式 RELIEF*，非成面/多岛启发）。
   * 禁 raw_geom / fill_options；禁点含多岛分组与热焊盘连通模式差别启发。
   */
  const altiumNegPlaneIds = new Set<number>();
  /** lid → CPL bit（Altium PLANE 槽号−1；非物理平面出现序）。 */
  const altiumPlaneBitByLid = new Map<number, number>();
  /** phys copper index → PLANE 槽号（1=Plane1）。 */
  const altiumPlaneSlotByPhys = new Map<number, number>();
  /** phys copper index → plane net name（仅单网；跳过 No/Multiple Nets）。 */
  const altiumPlaneNetByPhys = new Map<number, string>();
  const altiumPlaneNetByLid = new Map<number, string>();
  /** 平面层 Polygon/Fill 正式 NET 集合（分割面或单网 stale 纠正）。 */
  const altiumPlaneIslandNetsByPhys = new Map<number, Set<string>>();
  const altiumPlaneIslandNetsByLid = new Map<number, Set<string>>();
  /** 分割平面岛（copper_pour 正式轮廓+NET）。导出按点含判定 Direct 同网。 */
  type AltiumSplitIsland = {
    net: string;
    xs: number[];
    ys: number[];
    holes: { xs: number[]; ys: number[] }[];
  };
  const altiumSplitIslandsByLid = new Map<number, AltiumSplitIsland[]>();
  /** 平面对象网匹配：
   * - 有分割岛轮廓：点含某岛且岛 NET=objNet（AD082/019/013 分割平面）。
   * - 无分割岛时，有 PLANE{n}NETNAME 单网：精确匹配。
   * - 再否则平面层 Polygon/Fill NET 集合：objNet∈集合（AD057）。
   * - 否则不同网。 */
  const isAltiumPlaneSameNet = (
    lid: number,
    objNet: string,
    xMm?: number,
    yMm?: number,
  ): boolean => {
    const islands = altiumSplitIslandsByLid.get(lid);
    if (islands && islands.length > 0 && xMm != null && yMm != null) {
      // 嵌套分割岛：取面积最小的含点岛（正式 Polygon 轮廓），勿用外岛网。
      let best: AltiumSplitIsland | null = null;
      let bestArea = Infinity;
      for (const isl of islands) {
        if (!pointInOrOnRing(xMm, yMm, isl.xs, isl.ys)) continue;
        let inHole = false;
        for (const h of isl.holes) {
          if (pointInRing(xMm, yMm, h.xs, h.ys)) {
            inHole = true;
            break;
          }
        }
        if (inHole) continue;
        let area = 0;
        for (let i = 0, j = isl.xs.length - 1; i < isl.xs.length; j = i++) {
          area += isl.xs[j]! * isl.ys[i]! - isl.xs[i]! * isl.ys[j]!;
        }
        area = Math.abs(area) * 0.5;
        if (area < bestArea) {
          bestArea = area;
          best = isl;
        }
      }
      if (best) return best.net === objNet;
      // 岛外仍可能有源 PLANE 单网底色；只在源明确给出单网时回退。
      // No/Multiple Nets 不猜背景网，继续按异网开窗（AD082）。
      if (!altiumPlaneNetByLid.has(lid)) return false;
    }
    const planeNet = altiumPlaneNetByLid.get(lid);
    if (planeNet) return objNet === planeNet;
    const inets = altiumPlaneIslandNetsByLid.get(lid);
    if (inets && inets.size > 0) return inets.has(objNet);
    return false;
  };
  let altiumPlaneConnectPadDirect = false;
  let altiumPlaneConnectViaDirect = false;
  /** PlaneConnect 风格（pad/via 分流）：direct|relief|noconnect；缺省 relief。 */
  let altiumPlaneConnectPadStyle = "relief";
  let altiumPlaneConnectViaStyle = "relief";
  /** Relief 热焊盘几何（正式 RELIEFAIRGAP / RELIEFCONDUCTORWIDTH / RELIEFENTRIES / RELIEFEXPANSION；pad/via 分流）。 */
  let altiumPlaneReliefPadAirgapMm = 0;
  let altiumPlaneReliefPadConductorMm = 0;
  let altiumPlaneReliefPadExpansionMm = 0;
  /** Scoped 平面规则（PLANECONNECT/PLANECLEARANCE 全量，PRIORITY 升序）；空 = 无。 */
  let altiumPlaneRules: PlaneRuleRow[] = [];
  let altiumPlaneReliefPadEntries = 4;
  let altiumPlaneReliefViaAirgapMm = 0;
  let altiumPlaneReliefViaConductorMm = 0;
  let altiumPlaneReliefViaExpansionMm = 0;
  let altiumPlaneReliefViaEntries = 4;
  let altiumPlaneClearanceMm = 0;
  /** Via 专用 PlaneClearance（SCOPE=IsVia）；缺省回退板级 all。 */
  let altiumPlaneClearanceViaMm = 0;
  let altiumPlanePullbackMm = 0;
  for (const row of proj.rows("project_meta")) {
    if (row.key === "altium_plane_clearance_mm") {
      const v = Number(row.value);
      if (Number.isFinite(v) && v > 0) altiumPlaneClearanceMm = v;
    }
    if (row.key === "altium_plane_clearance_via_mm") {
      const v = Number(row.value);
      if (Number.isFinite(v) && v > 0) altiumPlaneClearanceViaMm = v;
    }
    if (row.key === "altium_plane_pullback_mm") {
      const v = Number(row.value);
      if (Number.isFinite(v) && v > 0) altiumPlanePullbackMm = v;
    }
    if (row.key === "altium_plane_connect_style") {
      const s = String(row.value || "").trim().toLowerCase();
      if (s === "direct" || s === "relief" || s.includes("noconnect")) {
        altiumPlaneConnectPadStyle = s.includes("noconnect") ? "noconnect" : s;
        altiumPlaneConnectViaStyle = altiumPlaneConnectPadStyle;
        altiumPlaneConnectPadDirect = s === "direct";
        altiumPlaneConnectViaDirect = s === "direct";
      }
    }
    if (row.key === "altium_plane_connect_pad_style") {
      const s = String(row.value || "").trim().toLowerCase();
      altiumPlaneConnectPadStyle = s.includes("noconnect") ? "noconnect" : s;
      altiumPlaneConnectPadDirect = s === "direct";
    }
    if (row.key === "altium_plane_connect_via_style") {
      const s = String(row.value || "").trim().toLowerCase();
      altiumPlaneConnectViaStyle = s.includes("noconnect") ? "noconnect" : s;
      altiumPlaneConnectViaDirect = s === "direct";
    }
    if (row.key === "altium_plane_relief_pad_airgap_mm") {
      const v = Number(row.value);
      if (Number.isFinite(v) && v > 0) altiumPlaneReliefPadAirgapMm = v;
    }
    if (row.key === "altium_plane_relief_pad_conductor_mm") {
      const v = Number(row.value);
      if (Number.isFinite(v) && v > 0) altiumPlaneReliefPadConductorMm = v;
    }
    if (row.key === "altium_plane_relief_pad_entries") {
      const v = Number(row.value);
      if (Number.isFinite(v) && v >= 1) altiumPlaneReliefPadEntries = Math.round(v);
    }
    if (row.key === "altium_plane_relief_pad_expansion_mm") {
      const v = Number(row.value);
      if (Number.isFinite(v) && v > 0) altiumPlaneReliefPadExpansionMm = v;
    }
    if (row.key === "altium_plane_relief_via_airgap_mm") {
      const v = Number(row.value);
      if (Number.isFinite(v) && v > 0) altiumPlaneReliefViaAirgapMm = v;
    }
    if (row.key === "altium_plane_relief_via_conductor_mm") {
      const v = Number(row.value);
      if (Number.isFinite(v) && v > 0) altiumPlaneReliefViaConductorMm = v;
    }
    if (row.key === "altium_plane_relief_via_entries") {
      const v = Number(row.value);
      if (Number.isFinite(v) && v >= 1) altiumPlaneReliefViaEntries = Math.round(v);
    }
    if (row.key === "altium_plane_relief_via_expansion_mm") {
      const v = Number(row.value);
      if (Number.isFinite(v) && v > 0) altiumPlaneReliefViaExpansionMm = v;
    }
    if (row.key === "altium_plane_slots") {
      // "physIdx=slot;..."  slot=altiumIndex−38
      for (const part of String(row.value || "").split(";")) {
        const eq = part.indexOf("=");
        if (eq <= 0) continue;
        const phys = Number(part.slice(0, eq));
        const slot = Number(part.slice(eq + 1));
        if (Number.isFinite(phys) && Number.isFinite(slot) && slot >= 1) {
          altiumPlaneSlotByPhys.set(phys, slot);
        }
      }
    }
    if (row.key === "altium_plane_nets") {
      // "physIdx=NetName;..."
      for (const part of String(row.value || "").split(";")) {
        const eq = part.indexOf("=");
        if (eq <= 0) continue;
        const phys = Number(part.slice(0, eq));
        const net = part.slice(eq + 1).trim();
        if (Number.isFinite(phys) && net) altiumPlaneNetByPhys.set(phys, net);
      }
    }
    if (row.key === "altium_plane_island_nets") {
      // 分割平面岛网："physIdx=net1,net2;..."（来自平面 Polygon/Fill 的正式 NET）。
      for (const part of String(row.value || "").split(";")) {
        const eq = part.indexOf("=");
        if (eq <= 0) continue;
        const phys = Number(part.slice(0, eq));
        const nets = part
          .slice(eq + 1)
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
        if (Number.isFinite(phys) && nets.length > 0) {
          altiumPlaneIslandNetsByPhys.set(phys, new Set(nets));
        }
      }
    }
    if (row.key === "altium_plane_rules") {
      // Scoped 平面规则全量（JSON；导入侧按正式 SCOPE1EXPRESSION/PRIORITY 写入）。
      altiumPlaneRules = parseAltiumPlaneRules(String(row.value || ""));
    }
  }
  const netNameById = new Map<string, string>();
  /** net_id / net_name → NetClass 名列表（正式 constraint_net.netclass + constraint_net_class）。 */
  const netClassNamesByNetId = new Map<string, string[]>();
  const netClassNamesByNetName = new Map<string, string[]>();
  for (const nrow of proj.rows("constraint_net")) {
    const id = String(nrow.id ?? "");
    const name = String(nrow.netname ?? nrow.net_name ?? nrow.name ?? "").trim();
    if (id && name) netNameById.set(id, name);
    const cls = String(nrow.netclass ?? "").trim();
    if (cls) {
      if (id) {
        const arr = netClassNamesByNetId.get(id) ?? [];
        if (!arr.includes(cls)) arr.push(cls);
        netClassNamesByNetId.set(id, arr);
      }
      if (name) {
        const arr = netClassNamesByNetName.get(name) ?? [];
        if (!arr.includes(cls)) arr.push(cls);
        netClassNamesByNetName.set(name, arr);
      }
    }
  }
  for (const crow of proj.rows("constraint_net_class")) {
    const cname = String(crow.name ?? "").trim();
    if (!cname) continue;
    for (const mid of String(crow.member ?? "").split(/\s+/)) {
      if (!mid) continue;
      const arr = netClassNamesByNetId.get(mid) ?? [];
      if (!arr.includes(cname)) arr.push(cname);
      netClassNamesByNetId.set(mid, arr);
      const nname = netNameById.get(mid);
      if (nname) {
        const arr2 = netClassNamesByNetName.get(nname) ?? [];
        if (!arr2.includes(cname)) arr2.push(cname);
        netClassNamesByNetName.set(nname, arr2);
      }
    }
  }
  const planeNetClasses = (netIdStr: string): string[] => {
    const id = String(netIdStr || "");
    const byId = netClassNamesByNetId.get(id);
    if (byId && byId.length) return byId;
    const nname = netNameById.get(id) || "";
    return netClassNamesByNetName.get(nname) ?? [];
  };
  /** Cadence Suppress unconnected internal pads → layer_stack.via_suppressed. */
  const viaSuppressLayerIds = new Set<number>();
  /** photoplot Suppress unconnected internal pads YES → layer_stack.pin_suppressed=1。 */
  const pinSuppressLayerIds = new Set<number>();
  /** photoplot Suppress DYNAMIC → layer_stack.pin_suppressed=2。 */
  const dynamicSuppressLayerIds = new Set<number>();
  /** Plot negative → layer_stack.plot_negative（导入写入；导出不读 audit/）。 */
  const planeNegLayerIds = new Set<number>();
  /** 金标胶片 ETCH 在 PIN/VIA 之后：Clear 后再铺无孔碎岛。 */
  const etchAfterPadsLayerIds = new Set<number>();
  const filmOutlineLayerIds = new Set<number>();
  const filmUndefZeroLayerIds = new Set<number>();
  const copperLids = [...meta.entries()]
    .filter(([, m]) => m.conductor)
    .sort((a, b) => a[0] - b[0])
    .map(([lid]) => lid);
  let cuStack = 0;
  for (const row of proj.rows("layer_stack")) {
    const typ = String(row.layer_type || "").toLowerCase();
    const func = String(row.function_name || "").toLowerCase();
    // Copper stack rows: signal/plane (lite) or Conductor + Signal/Plane (V5).
    const isCopperRow =
      typ === "signal" ||
      typ === "plane" ||
      typ === "conductor" ||
      func === "signal" ||
      func === "plane";
    if (!isCopperRow) continue;
    const alias = String(row.layer_name || "").trim();
    const physIdx = cuStack;
    const lid = copperLids[cuStack++];
    if (lid == null) break;
    if (alias) {
      const m = meta.get(lid);
      if (m) m.alias = alias;
    }
    const isPlaneRow = typ === "plane" || func === "plane";
    // plane 焊盘网过滤：只认 stack 的 plane 类型/功能，禁止层名 gnd|pwr 启发式
    //（ETCH 已把 L3_SIG1 等写成 signal；名启发会把正片 signal+pour 误当 plane）。
    if (exportProfile.planePadNetFilter && isPlaneRow) {
      planeLayerIds.add(lid);
    }
    if (fromAltiumVendor && isPlaneRow) {
      altiumNegPlaneIds.add(lid);
      const slot = altiumPlaneSlotByPhys.get(physIdx);
      altiumPlaneBitByLid.set(
        lid,
        slot != null && slot >= 1 ? slot - 1 : altiumPlaneBitByLid.size,
      );
      const pnet = altiumPlaneNetByPhys.get(physIdx);
      if (pnet) altiumPlaneNetByLid.set(lid, pnet);
      const inets = altiumPlaneIslandNetsByPhys.get(physIdx);
      if (inets) altiumPlaneIslandNetsByLid.set(lid, inets);
    }
    if (Number(row.via_suppressed) === 1) {
      viaSuppressLayerIds.add(lid);
    }
    if (Number(row.pin_suppressed) === 1) {
      pinSuppressLayerIds.add(lid);
    }
    if (Number(row.pin_suppressed) === 2) {
      dynamicSuppressLayerIds.add(lid);
    }
    if (Number(row.plot_negative) === 1 && (planeLayerIds.has(lid) || isPlaneRow)) {
      planeNegLayerIds.add(lid);
      planeLayerIds.add(lid);
    }
    const fpc = String(row.fpc_layer || "");
    if (fpc.split(/\s+/).includes("etch_after_pads")) {
      etchAfterPadsLayerIds.add(lid);
    }
    if (fpc.split(/\s+/).includes("film_outline")) {
      filmOutlineLayerIds.add(lid);
    }
    if (fpc.split(/\s+/).includes("film_undef_zero")) {
      filmUndefZeroLayerIds.add(lid);
    }
  }
  /** Direct + 同网：不写负片开窗（pad/via 分流；Relief=全开）。同网判定见 isAltiumPlaneSameNet。 */
  const skipAltiumPlaneClearance = (
    lid: number,
    netIdStr: string,
    kind: "pad" | "via",
  ): boolean => {
    if (kind === "pad" ? !altiumPlaneConnectPadDirect : !altiumPlaneConnectViaDirect) {
      return false;
    }
    const objNet = netNameById.get(String(netIdStr || "")) || "";
    return objNet.length > 0 && isAltiumPlaneSameNet(lid, objNet);
  };
  /**
   * 负片平面上某对象的连通模式（按正式 PlaneConnect 风格 + 网匹配）：
   *   "skip"    = 同网 Direct：免开窗（实心铜连通）
   *   "thermal" = 同网 Relief：发 4-spoke 热焊盘清铜
   *   "antipad" = 异网 / NoConnect / 无网：整圆（异形）清铜
   * 同网判定：分割岛点含正式 NET，否则 PLANE 单网 / 岛网集合。
   */
  const planeConnectMode = (
    lid: number,
    netIdStr: string,
    kind: "pad" | "via",
    styleOverride?: string,
    xMm?: number,
    yMm?: number,
    viaCpl?: number,
  ): "skip" | "thermal" | "antipad" => {
    const style = (
      styleOverride != null && styleOverride.trim()
        ? styleOverride.trim().toLowerCase()
        : kind === "pad"
          ? altiumPlaneConnectPadStyle
          : altiumPlaneConnectViaStyle
    );
    const objNet = netNameById.get(String(netIdStr || "")) || "";
    const planeBit = altiumPlaneBitByLid.get(lid);
    const sameNet =
      kind === "via" && viaCpl != null && planeBit != null
        ? (viaCpl & (1 << planeBit)) !== 0
        : objNet.length > 0 && isAltiumPlaneSameNet(lid, objNet, xMm, yMm);
    if (!sameNet) return "antipad";
    if (style === "direct") return "skip";
    if (style === "noconnect") return "antipad";
    return "thermal"; // relief（缺省）
  };
  /**
   * 负片平面热焊盘清铜：金标 `%AMTHDn*` + Gerber primitive 7（rot 45°）。
   * 正式 OD=hole+2×(RELIEFEXPANSION+RELIEFAIRGAP)（AD079/013/009/074/062）；
   * ID=OD−2×air；宏 Gap 参数=RELIEFCONDUCTORWIDTH。禁 Gap≡Width 启发式、
   * 禁 max(盘,antipad)/hole+2×PlaneClearance hub、禁 FreePoly 弦近似。
   */
  const emitPlaneThermal = (
    img: GerbvImage,
    cx: number,
    cy: number,
    padDiam: number,
    airgapMm: number,
    spokeWidthMm: number,
    _entries: number,
  ): void => {
    const thermal = (img as unknown as { addFlashThermal?: Function })
      .addFlashThermal;
    const air = Math.max(airgapMm, 1e-4);
    const gap = Math.max(spokeWidthMm > 1e-9 ? spokeWidthMm : air, 1e-4);
    const outerDiam = padDiam;
    const innerDiam = outerDiam - 2 * air;
    // Altium 负片平面金标把开窗/热焊盘画成 Dark（无 LPC）。比对器忽略
    // FilePolarity，LPC 热焊盘在空画布上会被擦成无墨（AD019 InP THOVALD）。
    if (!(innerDiam > 1e-9) || !(outerDiam > innerDiam)) {
      img.addFlashCircle(cx, cy, outerDiam, false);
      return;
    }
    if (typeof thermal === "function") {
      (thermal as Function).call(
        img,
        cx,
        cy,
        outerDiam,
        innerDiam,
        gap,
        45,
        false,
      );
      return;
    }
    // 无 THD API：退化为外径整圆 antipad。
    img.addFlashCircle(cx, cy, outerDiam, false);
  };
  /**
   * 椭圆/槽孔 Plane thermal：金标 %AMTHOVALD*（js-gerbv addFlashThermalOval）。
   * 槽孔：hub=slot+2×PlaneClearance（金标 So；AD013 1.6002）；非槽椭圆：hub=铜盘 pw/ph。
   * js-gerbv 内 Si=So−2×RELIEFAIRGAP（勿再对外扩 air）。
   */
  const emitPlaneThermalOval = (
    img: GerbvImage,
    cx: number,
    cy: number,
    hubW: number,
    hubH: number,
    airgapMm: number,
    spokeWidthMm: number,
    angleDeg: number,
  ): void => {
    const thermalOval = (img as unknown as { addFlashThermalOval?: Function })
      .addFlashThermalOval;
    const air = Math.max(airgapMm, 1e-4);
    const gap = Math.max(spokeWidthMm > 1e-9 ? spokeWidthMm : air, 1e-4);
    if (typeof thermalOval === "function" && hubW > 1e-9 && hubH > 1e-9) {
      (thermalOval as Function).call(
        img,
        cx,
        cy,
        hubW,
        hubH,
        air,
        gap,
        angleDeg,
        false,
      );
      return;
    }
    // 无 THOVALD API：退化为外接圆 THD。
    emitPlaneThermal(
      img,
      cx,
      cy,
      Math.max(hubW, hubH),
      air,
      gap,
      4,
    );
  };
  /**
   * 负片平面异形开窗。正交走 Gerber O/R（90° 互换宽高）；非正交椭圆走 %AMOVALD*。
   * 槽孔角 = 引脚角 + HOLEROTATION（AD019 金标 O,1.5×4 竖槽）。
   */
  const emitPlaneClearFlash = (
    img: GerbvImage,
    cx: number,
    cy: number,
    widthMm: number,
    heightMm: number,
    angleDeg: number,
    asOval: boolean,
  ): void => {
    if (!(widthMm > 1e-9) || !(heightMm > 1e-9)) return;
    if (asOval && Math.abs(widthMm - heightMm) <= 0.05) {
      img.addFlashCircle(cx, cy, 0.5 * (widthMm + heightMm));
      return;
    }
    const ang = ((angleDeg % 360) + 360) % 360;
    const angMod = ang % 180;
    const ortho = angMod < 1 || Math.abs(angMod - 90) < 1;
    let cw = widthMm;
    let ch = heightMm;
    if (ortho && Math.abs(angMod - 90) < 1) {
      cw = heightMm;
      ch = widthMm;
    }
    if (ortho) {
      if (asOval) {
        const flashObround = (img as unknown as { addFlashObround?: Function })
          .addFlashObround;
        if (typeof flashObround === "function") {
          flashObround.call(img, cx, cy, cw, ch);
          return;
        }
      }
      img.addFlashRect?.(cx, cy, cw, ch);
      return;
    }
    if (asOval) {
      const flashHorizOval = (img as unknown as { addFlashHorizOval?: Function })
        .addFlashHorizOval;
      if (typeof flashHorizOval === "function") {
        const alongY = heightMm + 1e-9 >= widthMm;
        const stroke = alongY ? widthMm : heightMm;
        const half = Math.abs(heightMm - widthMm) / 2;
        const majorDeg = alongY ? ang + 90 : ang;
        const mrad = (majorDeg * Math.PI) / 180;
        const ex = half * Math.cos(mrad);
        const ey = half * Math.sin(mrad);
        flashHorizOval.call(
          img,
          cx,
          cy,
          stroke,
          -ex,
          -ey,
          ex,
          ey,
          { altiumOval: true },
        );
        return;
      }
    }
    const flashRotRect = (img as unknown as { addFlashRotRect?: Function })
      .addFlashRotRect;
    if (typeof flashRotRect === "function") {
      flashRotRect.call(img, cx, cy, widthMm, heightMm, ang, {
        altiumRotRect: true,
      });
      return;
    }
    img.addFlashRect?.(cx, cy, cw, ch);
  };
  const planeClrForVia =
    altiumPlaneClearanceViaMm > 1e-9
      ? altiumPlaneClearanceViaMm
      : altiumPlaneClearanceMm;
  const planeClrForPad = altiumPlaneClearanceMm;

  const plotOrigin = plotOriginFromKicadParams(kicadPlot);
  // 整圆半弧拆分来自 Gerber 参数集 image.splitFullCircles（kicad=true / altium=false）。
  const splitFullCircles = !!exportProfile.image.splitFullCircles;
  const imageOpts = {
    unit: exportProfile.image.unit,
    // gerberprecision / svgprecision 已叠进 exportProfile.image.precision
    precision: exportProfile.image.precision,
    originX: plotOrigin.originX,
    originY: plotOrigin.originY,
    splitFullCircles,
    // Allegro 套 image.inchApertureQuantize；KiCad/Altium 为 false。
    inchApertureQuantize: !!exportProfile.image.inchApertureQuantize,
    // FreePoly 顶点 snap：GerberExportProfile.sample.freePolySnapMm
    freePolySnapMm: exportProfile.sample.freePolySnapMm,
  };
  if (plotOrigin.originX || plotOrigin.originY) {
    console.error(
      `[gerber] plot origin useaux X=${plotOrigin.originX} Y=${plotOrigin.originY}`,
    );
  }

  const images = new Map<number, GerbvImage>();
  const ensure = (lid: number): GerbvImage => {
    let img = images.get(lid);
    if (!img) {
      img = gerbv.createImage(imageOpts);
      images.set(lid, img);
    }
    return img!;
  };

  tBench = benchMark("meta/layers", tBench);

  // —— copper_pour 必须在走线/焊盘之前 ——
  // %LPC*% 挖孔会清掉已画铜；KiCad zone 是后置正极性填充，不伤 trace。
  // —— copper_pour：外环 DARK + 孔 CLEAR；边含弧/贝塞尔 ——
  const pourLayer = new Map<string, number>();
  // Plane dark islands: only pads/vias whose net is in that layer's pour net set
  // (Cadence: GND refills same-net flashes; PWR stays mostly clear antipads).
  const pourNetsByLayer = new Map<number, Set<string>>();
  for (const row of proj.rows("copper_pour")) {
    const id = String(row.id || "").trim();
    if (!id || id === "0") continue;
    const lid = cellInt(row, "layer_id");
    pourLayer.set(id, lid);
    const net = String(row.net_id ?? "").trim();
    if (!net) continue;
    let nets = pourNetsByLayer.get(lid);
    if (!nets) {
      nets = new Set();
      pourNetsByLayer.set(lid, nets);
    }
    nets.add(net);
  }
  // Allegro 内层 planeLayerIds 只认 stack 的 plane 类型 / gnd|pwr|power|plane 别名
  //（见上方 planePadNetFilter 分支）。禁止「凡有 pour 的内层都当 plane」：
  // 46 L3_SIG1/L4_SIG2 为正片 signal+铺铜（ETCH flags bit 0x8000），误入 plane
  // 后 via 大量 CLEAR/dark。导入侧已按 ETCH 标志写 layer_type，不再用 pour 推断。
  const netIdPresent = (netId: string): boolean => {
    const n = String(netId ?? "").trim();
    return n !== "" && n !== "0";
  };
  // Plane dark：只认 photoplot 真标志，不读 fill_options、禁止层名/密度启发式。
  // Plot negative YES → 不 dark 回填（负片胶片）。
  // Suppress NO + 正片 → 全盘 dark（VOID 已由段表挖孔）。
  // Suppress YES → 仅 pour 同网 dark。热焊盘差别由导入 ACTUAL 孔几何承载。
  const planeAllowsDarkNet = (lid: number, netId: string): boolean => {
    if (!planeLayerIds.has(lid)) return true;
    if (planeNegLayerIds.has(lid)) return false;
    if (!viaSuppressLayerIds.has(lid)) return true;
    const nets = pourNetsByLayer.get(lid);
    if (!nets || nets.size === 0) return true;
    if (!netIdPresent(netId)) return false;
    return nets.has(String(netId).trim());
  };
  const geomLayer = new Map<string, number>();
  const geomPour = new Map<string, string>();
  const actualGeom = new Set<string>();
  const baseGeom = new Set<string>();
  for (const row of proj.rows("copper_pour_geometry")) {
    const gid = String(row.id || "").trim();
    const pourId = String(row.pour_id || "").trim();
    if (!gid || gid === "0") continue;
    const role = String(row.geom_role || "").trim().toUpperCase();
    // KiCad BASE is an editable boundary, not plotted copper. A KiCad zone
    // with no cached ACTUAL must not become a solid pour during export.
    // origin===kicad（lite）或 vendor=kicad（V5 曾误写 import: normalized DTO）均跳过。
    if (
      role === "BASE" &&
      (row.origin === "kicad" || fromKicad)
    ) {
      continue;
    }
    geomLayer.set(gid, pourLayer.get(pourId) ?? 0);
    geomPour.set(gid, pourId);
    if (role === "ACTUAL") actualGeom.add(gid);
    else if (role === "BASE") baseGeom.add(gid);
  }
  const useGeom = actualGeom.size ? actualGeom : baseGeom.size ? baseGeom : new Set(geomLayer.keys());

  const regionGeom = new Map<string, string>();
  for (const row of proj.rows("copper_pour_region")) {
    const id = String(row.id || "").trim();
    const gid = String(row.geometry_id || "").trim();
    if (!id || id === "0" || !gid || gid === "0") continue;
    regionGeom.set(id, gid);
  }

  type PourContour = {
    regionId: string;
    type: number;
    seq: number;
    segs: (SegInput & { seq: number })[];
  };
  const pourContours: PourContour[] = [];
  const pourContourById = new Map<string, PourContour>();
  for (const row of proj.rows("copper_pour_contour")) {
    const cid = String(row.id || "").trim();
    const rid = String(row.region_id || "").trim();
    if (!cid || cid === "0" || !rid || rid === "0") continue;
    const pc: PourContour = {
      regionId: rid,
      type: cellInt(row, "contour_type", 1),
      seq: cellInt(row, "seq_no"),
      segs: [],
    };
    pourContourById.set(cid, pc);
    pourContours.push(pc);
  }
  for (const row of proj.rows("copper_pour_segment")) {
    const cid = String(row.contour_id || "").trim();
    if (!cid || cid === "0") continue;
    const pc = pourContourById.get(cid);
    if (!pc) continue;
    const seg = segFromRow(
      row,
      "x1",
      "y1",
      "x2",
      "y2",
      "cx",
      "cy",
      "radius",
      "extra_json"
    );
    pc.segs.push({ ...seg, seq: cellInt(row, "seq_no") });
  }
  tBench = benchMark("copper_pour index+segs", tBench);

  /** region_id → contours */
  const byRegion = new Map<string, PourContour[]>();
  for (const pc of pourContours) {
    if (!byRegion.has(pc.regionId)) byRegion.set(pc.regionId, []);
    byRegion.get(pc.regionId)!.push(pc);
  }

  const emittedRegions = new Set<string>();
  let pourFillN = 0;
  const pourFillT0 = process.hrtime.bigint();
  // KiCad 先画主铺铜(含清铜孔)、后画无孔碎岛；若碎岛先画再被巨型 %LPC*% 清掉会丢铜。
  // 因此：带孔 region 先写，纯外环碎岛后写。
  type PreparedPour = {
    rid: string;
    lid: number;
    netId: string;
    pourId: string;
    pourBox: { minX: number; minY: number; maxX: number; maxY: number } | null;
    outers: SegInput[][];
    holes: SegInput[][];
  };
  const pourNetById = new Map<string, string>();
  const pourBoxById = new Map<string, { minX: number; minY: number; maxX: number; maxY: number }>();
  for (const row of proj.rows("copper_pour")) {
    const id = String(row.id || "").trim();
    if (!id || id === "0") continue;
    pourNetById.set(id, String(row.net_id ?? "").trim());
    const minX = cellNum(row, "min_x");
    const minY = cellNum(row, "min_y");
    const maxX = cellNum(row, "max_x");
    const maxY = cellNum(row, "max_y");
    if (maxX > minX && maxY > minY) {
      pourBoxById.set(id, { minX, minY, maxX, maxY });
    }
  }
  const prepared: PreparedPour[] = [];
  for (const [rid, list] of byRegion) {
    const gid = regionGeom.get(rid);
    if (gid == null || !useGeom.has(gid)) continue;
    const lid = geomLayer.get(gid) ?? 0;
    const pourId = geomPour.get(gid) ?? "";
    const netId = pourNetById.get(pourId) ?? "";
    list.sort((a, b) => a.seq - b.seq);
    const outers: SegInput[][] = [];
    const holes: SegInput[][] = [];
    for (const c of list) {
      c.segs.sort((a, b) => a.seq - b.seq);
      if (c.segs.length < 1) continue;
      if (isHoleContour(c.type)) holes.push(c.segs);
      else outers.push(c.segs);
    }
    if (!outers.length) continue;
    prepared.push({
      rid,
      lid,
      netId,
      pourId,
      pourBox: pourBoxById.get(pourId) ?? null,
      outers,
      holes,
    });
  }

  // Inner-layer via antipads：VOID/LPC 已清孔后再 flash 会复铜。
  // 是否跳过由 exportProfile.skipViaInPourHole 决定（KiCad=true；Allegro/Altium=false）。
  // Allegro 正片金标对紧凑 VOID 内 via 仍 Dark；skip 会少 D03（07 SIG / 多板内层）。
  const outerCopper = new Set<number>();
  if (copperLids.length >= 1) outerCopper.add(copperLids[0]!);
  if (copperLids.length >= 2) outerCopper.add(copperLids[copperLids.length - 1]!);
  // Hole rings in mm. Circular antipads use disk test (chord rings under-contain).
  type PourHole = {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    xs: number[];
    ys: number[];
    circle?: { cx: number; cy: number; r: number };
  };
  const pourHolesByLayer = new Map<number, PourHole[]>();
  const pointInRing = (x: number, y: number, xs: number[], ys: number[]): boolean => {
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
  const pointInOrOnRing = (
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
  const holeContains = (h: PourHole, xMm: number, yMm: number): boolean => {
    if (h.circle) {
      const dx = xMm - h.circle.cx;
      const dy = yMm - h.circle.cy;
      return dx * dx + dy * dy <= (h.circle.r + 1e-4) ** 2;
    }
    if (xMm < h.minX || xMm > h.maxX || yMm < h.minY || yMm > h.maxY) return false;
    return pointInOrOnRing(xMm, yMm, h.xs, h.ys);
  };
  /** 铺铜段 → mm 折线（弧按端点；分割平面岛点含用）。 */
  const ringMmFromSegs = (segs: SegInput[]): { xs: number[]; ys: number[] } => {
    const xs: number[] = [];
    const ys: number[] = [];
    if (!segs.length) return { xs, ys };
    xs.push(dbuMm(segs[0]!.x1));
    ys.push(dbuMm(segs[0]!.y1));
    for (const s of segs) {
      const st = s.st | 0;
      if (st === 2 && Number(s.rad) > 0) {
        const cx = dbuMm(s.cx ?? 0);
        const cy = dbuMm(s.cy ?? 0);
        const x1 = dbuMm(s.x1);
        const y1 = dbuMm(s.y1);
        const x2 = dbuMm(s.x2);
        const y2 = dbuMm(s.y2);
        const r = Math.hypot(x1 - cx, y1 - cy);
        let a0 = Math.atan2(y1 - cy, x1 - cx);
        let a1 = Math.atan2(y2 - cy, x2 - cx);
        const cw = !!s.cw;
        let sweep = cw ? a0 - a1 : a1 - a0;
        while (sweep <= 0) sweep += Math.PI * 2;
        const steps = Math.max(4, Math.ceil((sweep / (Math.PI * 2)) * 32));
        for (let i = 1; i < steps; i++) {
          const t = i / steps;
          const a = cw ? a0 - sweep * t : a0 + sweep * t;
          xs.push(cx + r * Math.cos(a));
          ys.push(cy + r * Math.sin(a));
        }
      }
      xs.push(dbuMm(s.x2));
      ys.push(dbuMm(s.y2));
    }
    return { xs, ys };
  };
  for (const p of prepared) {
    if (!altiumNegPlaneIds.has(p.lid)) continue;
    const net = netNameById.get(p.netId) || "";
    if (!net) continue;
    for (const outer of p.outers) {
      const ring = ringMmFromSegs(outer);
      if (ring.xs.length < 3) continue;
      const holes = p.holes
        .map((h) => ringMmFromSegs(h))
        .filter((h) => h.xs.length >= 3);
      let list = altiumSplitIslandsByLid.get(p.lid);
      if (!list) {
        list = [];
        altiumSplitIslandsByLid.set(p.lid, list);
      }
      list.push({ net, xs: ring.xs, ys: ring.ys, holes });
    }
  }
  const circleFromSegs = (segs: SegInput[]): PourHole["circle"] | undefined => {
    const arcs = segs.filter((s) => (s.st | 0) === 2 && Number(s.rad) > 0);
    if (arcs.length < 3) return undefined;
    const r0 = Number(arcs[0]!.rad);
    const cx0 = Number(arcs[0]!.cx ?? 0);
    const cy0 = Number(arcs[0]!.cy ?? 0);
    if (!(r0 > 50)) return undefined;
    if (!arcs.every((s) => Math.abs(Number(s.rad) - r0) <= 1)) return undefined;
    if (
      !arcs.every(
        (s) =>
          Math.abs(Number(s.cx ?? 0) - cx0) <= 1 &&
          Math.abs(Number(s.cy ?? 0) - cy0) <= 1,
      )
    ) {
      return undefined;
    }
    return { cx: mm(cx0), cy: mm(cy0), r: mm(r0) };
  };
  const addHoleCenter = (lid: number, segs: SegInput[]) => {
    if (outerCopper.has(lid) || segs.length < 1) return;
    const poly = chainSegments(segs, sampleOpts);
    if (poly.xs.length < 3) return;
    const xs = poly.xs.map((v) => mm(v));
    const ys = poly.ys.map((v) => mm(v));
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (let i = 0; i < xs.length; i++) {
      minX = Math.min(minX, xs[i]!);
      maxX = Math.max(maxX, xs[i]!);
      minY = Math.min(minY, ys[i]!);
      maxY = Math.max(maxY, ys[i]!);
    }
    if (!(maxX > minX) || !(maxY > minY)) return;
    let list = pourHolesByLayer.get(lid);
    if (!list) {
      list = [];
      pourHolesByLayer.set(lid, list);
    }
    list.push({ minX, minY, maxX, maxY, xs, ys, circle: circleFromSegs(segs) });
  };
  for (const p of prepared) {
    for (const hs of p.holes) addHoleCenter(p.lid, hs);
  }
  // Island pour copper (outers minus that pour's holes) inside large cutouts.
  const pourIslandsByLayer = new Map<
    number,
    Array<{ outers: PourHole[]; holes: PourHole[]; netId: string }>
  >();
  const ringHole = (segs: SegInput[]): PourHole | null => {
    const poly = chainSegments(segs, sampleOpts);
    if (poly.xs.length < 3) return null;
    const xs = poly.xs.map((v) => mm(v));
    const ys = poly.ys.map((v) => mm(v));
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (let i = 0; i < xs.length; i++) {
      minX = Math.min(minX, xs[i]!);
      maxX = Math.max(maxX, xs[i]!);
      minY = Math.min(minY, ys[i]!);
      maxY = Math.max(maxY, ys[i]!);
    }
    return { minX, minY, maxX, maxY, xs, ys, circle: circleFromSegs(segs) };
  };
  // Include outer copper: via_suppressed + pour must gate outer vias too
  // (14 TOP empty-net overflashes). pad suppress still skips outerCopperKeys.
  // pourHolesByLayer / Clear antipad path still skips outer via addHoleCenter.
  for (const p of prepared) {
    const outers = p.outers.map(ringHole).filter((r): r is PourHole => !!r);
    if (!outers.length) continue;
    const holes = p.holes.map(ringHole).filter((r): r is PourHole => !!r);
    let list = pourIslandsByLayer.get(p.lid);
    if (!list) {
      list = [];
      pourIslandsByLayer.set(p.lid, list);
    }
    list.push({ outers, holes, netId: p.netId });
  }
  const viaOnIslandCopper = (
    lid: number,
    xMm: number,
    yMm: number,
    netId?: string,
  ): boolean => {
    const list = pourIslandsByLayer.get(lid);
    if (!list) return false;
    const want =
      netId != null && netIdPresent(netId) ? String(netId).trim() : null;
    for (const pour of list) {
      if (want && pour.netId && pour.netId !== want) continue;
      let inOuter = false;
      for (const o of pour.outers) {
        if (xMm < o.minX || xMm > o.maxX || yMm < o.minY || yMm > o.maxY) continue;
        if (pointInOrOnRing(xMm, yMm, o.xs, o.ys)) {
          inOuter = true;
          break;
        }
      }
      if (!inOuter) continue;
      if (pour.holes.some((h) => holeContains(h, xMm, yMm))) continue;
      return true;
    }
    return false;
  };
  /**
   * Compact antipad → skip Dark flash. Large cutout + via on island copper → flash.
   * Circular holes use disk containment so Clear antipads are not missed.
   * Same-net island Dark is decided here via viaOnIslandCopper (do not bypass
   * skip with a layer-wide same-net check — that re-flashes every antipad).
   */
  const skipViaInPourHole = (lid: number, netId: string, xMm: number, yMm: number): boolean => {
    if (!exportProfile.skipViaInPourHole) return false;
    const list = pourHolesByLayer.get(lid);
    if (!list) return false;
    let inCompact = false;
    let inLarge = false;
    for (const h of list) {
      if (!holeContains(h, xMm, yMm)) continue;
      const span = Math.max(h.maxX - h.minX, h.maxY - h.minY);
      if (span > 3) inLarge = true;
      else inCompact = true;
    }
    if (inCompact) return true;
    if (inLarge) return !viaOnIslandCopper(lid, xMm, yMm, netId);
    return false;
  };
  /** Compact VOID 已挖孔 → 跳过负片 CLEAR 再闪（避免双开窗）。正片 plane dark 不走此跳过。 */
  const viaInCompactPourHole = (lid: number, xMm: number, yMm: number): boolean => {
    const list = pourHolesByLayer.get(lid);
    if (!list) return false;
    for (const h of list) {
      if (!holeContains(h, xMm, yMm)) continue;
      if (Math.max(h.maxX - h.minX, h.maxY - h.minY) <= 3) return true;
    }
    return false;
  };
  /** Any pour hole (incl. >3 mm cutouts / thermals) — do not dark-fill antipads. */
  const viaInAnyPourHole = (lid: number, xMm: number, yMm: number): boolean => {
    const list = pourHolesByLayer.get(lid);
    if (!list) return false;
    return list.some((h) => holeContains(h, xMm, yMm));
  };

  // 铺铜只消费 copper_pour_* 表段；禁止 sibling filled_polygon / raw_geom_json 旁路。
  // Allegro「全 Dark→再 Clear」曾试：邻网带孔外环重叠时延后 LPC 会误清邻铜
  //（06 0.5→142 / 24→1546），且 16 仍 ~420；保持内联 VOID + 带孔先画。
  prepared.sort((a, b) => {
    // 带孔主铺铜先画，避免后画碎岛被巨型 LPC 清掉。
    const ah = a.holes.length > 0 ? 0 : 1;
    const bh = b.holes.length > 0 ? 0 : 1;
    if (ah !== bh) return ah - bh;
    const bboxOf = (p: PreparedPour) => {
      let minX = Infinity,
        minY = Infinity,
        maxX = -Infinity,
        maxY = -Infinity;
      for (const ring of p.outers) {
        for (const s of ring) {
          minX = Math.min(minX, s.x1, s.x2);
          minY = Math.min(minY, s.y1, s.y2);
          maxX = Math.max(maxX, s.x1, s.x2);
          maxY = Math.max(maxY, s.y1, s.y2);
        }
      }
      return { minX, minY, maxX, maxY };
    };
    const areaApprox = (p: PreparedPour) => {
      const b = bboxOf(p);
      if (!Number.isFinite(b.minX)) return 0;
      return (b.maxX - b.minX) * (b.maxY - b.minY);
    };
    // Altium 同层同 BASE 外框的后写 Polygon 必须后画：后铺岛盖住先铺 LPC 孔环
    //（AD090 顶层两枚同轮廓，孔半径 2.297 再 2.220）。ACTUAL 岛框可因挖孔略有差别。
    if (
      exportProfile.vendor === "altium" &&
      a.lid === b.lid &&
      a.pourId !== b.pourId &&
      a.pourBox &&
      b.pourBox &&
      a.pourBox.minX === b.pourBox.minX &&
      a.pourBox.minY === b.pourBox.minY &&
      a.pourBox.maxX === b.pourBox.maxX &&
      a.pourBox.maxY === b.pourBox.maxY
    ) {
      return 0;
    }
    return areaApprox(b) - areaApprox(a);
  });
  /**
   * Plane antipads: Cadence flashes CLEAR circles/obrounds; LPC chord rings XOR.
   * Prefer native arc radius for diameter — AABB of chord samples under-reads
   * (~0.0004 mm) and leaves file2 copper rings on every via (PWR ~0.5 mm²).
   */
  const pins = pinGeometry(proj);
  /**
   * 金标：源 FIG 11 且引脚有网的轴对齐长圆 VOID 闪 CLEAR O。
   * FIG 12 仅在 Suppress unconnected 的正片 plane 上同样闪 O（08 L2/L5）；
   * 未抑制 plane 与信号层 FIG 12 仍走 LPC G36（21 槽孔 / 22 无网槽）。
   * 胶片 ETCH 先于 PIN/VIA 的正片 plane：无盘心对位的轴对齐长圆 VOID
   * 金标同样闪 CLEAR O（04/05 L9）；ETCH 在盘后的层仍 LPC（05 L2）。
   */
  type AllegroFig11Pin = { x: number; y: number; lids: Set<string> };
  const allegroFig11NettedPins: AllegroFig11Pin[] = [];
  const allegroPadHoleCenters: Array<{ x: number; y: number }> = [];
  if (exportProfile.vendor === "allegro") {
    for (const row of proj.rows("component_pin")) {
      const projected = pins.projectPin(row);
      allegroPadHoleCenters.push({
        x: mm(
          typeof projected.holeX === "number"
            ? projected.holeX
            : cellNum(row, "abs_x_mm"),
        ),
        y: mm(
          typeof projected.holeY === "number"
            ? projected.holeY
            : cellNum(row, "abs_y_mm"),
        ),
      });
      const netId = String(row.net_id ?? "").trim();
      if (!netId || netId === "0") continue;
      const lids = new Set<string>();
      for (const pad of projected.pads) {
        const fig = Number(pad.sourceFig);
        const lid = normalizeCopperLayerId(pad.layer);
        const fig12Plane =
          fig === 12 &&
          planeLayerIds.has(Number(lid)) &&
          pinSuppressLayerIds.has(Number(lid));
        if (fig !== 11 && !fig12Plane) continue;
        lids.add(lid);
      }
      if (!lids.size) continue;
      allegroFig11NettedPins.push({
        x: allegroPadHoleCenters[allegroPadHoleCenters.length - 1]!.x,
        y: allegroPadHoleCenters[allegroPadHoleCenters.length - 1]!.y,
        lids,
      });
    }
    for (const row of proj.rows("via")) {
      allegroPadHoleCenters.push({
        x: mm(cellNum(row, "x_mm")),
        y: mm(cellNum(row, "y_mm")),
      });
    }
  }

  const axisAlignedObroundMmFromSegs = (
    segs: SegInput[],
  ): { cx: number; cy: number; w: number; h: number } | null => {
    const live = segs.filter((s) => {
      const dx = Math.abs(s.x1 - s.x2);
      const dy = Math.abs(s.y1 - s.y2);
      return dx > 1 || dy > 1 || ((s.st | 0) === 2 && Number(s.rad) > 0);
    });
    if (live.length < 4) return null;
    const arcs = live.filter((s) => (s.st | 0) === 2 && Number(s.rad) > 0);
    const lines = live.filter((s) => (s.st | 0) !== 2);
    if (arcs.length !== 2 || lines.length < 2) return null;
    const r0 = Number(arcs[0]!.rad);
    if (!(r0 > 50) || Math.abs(Number(arcs[1]!.rad) - r0) > 2) return null;
    for (const s of lines) {
      if (s.st !== 1 && s.st !== 0) return null;
      const ax = Math.abs(s.x1 - s.x2);
      const ay = Math.abs(s.y1 - s.y2);
      if (ax > 1 && ay > 1) return null;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const s of live) {
      minX = Math.min(minX, s.x1, s.x2);
      maxX = Math.max(maxX, s.x1, s.x2);
      minY = Math.min(minY, s.y1, s.y2);
      maxY = Math.max(maxY, s.y1, s.y2);
      if ((s.st | 0) === 2 && Number(s.rad) > 0) {
        const cx = Number(s.cx ?? 0);
        const cy = Number(s.cy ?? 0);
        const rad = Number(s.rad);
        minX = Math.min(minX, cx - rad);
        maxX = Math.max(maxX, cx + rad);
        minY = Math.min(minY, cy - rad);
        maxY = Math.max(maxY, cy + rad);
      }
    }
    const w = dbuMm(maxX - minX);
    const h = dbuMm(maxY - minY);
    if (!(w > 0.05) || !(h > 0.05) || Math.abs(w - h) <= 0.05) return null;
    return {
      cx: dbuMm((minX + maxX) / 2),
      cy: dbuMm((minY + maxY) / 2),
      w,
      h,
    };
  };

  const allegroFig11ObroundFlash = (
    segs: SegInput[],
    lid: number,
  ): {
    x: number;
    y: number;
    w: number;
    h: number;
    shape: "obround";
  } | null => {
    if (exportProfile.vendor !== "allegro") return null;
    const oval = axisAlignedObroundMmFromSegs(segs);
    if (!oval) return null;
    const hit = allegroFig11NettedPins.some(
      (pin) =>
        pin.lids.has(normalizeCopperLayerId(lid)) &&
        Math.abs(pin.x - oval.cx) <= 0.05 &&
        Math.abs(pin.y - oval.cy) <= 0.05,
    );
    if (hit) {
      return { x: oval.cx, y: oval.cy, w: oval.w, h: oval.h, shape: "obround" };
    }
    // 04/05 L9：ETCH 在 PIN/VIA 之前，金标把无盘长圆 VOID 闪成 CLEAR O。
    // 有盘心的槽孔仍走上面的 FIG 规则；信号层与 etch_after_pads 层保持 LPC。
    const lidN = Number(normalizeCopperLayerId(lid));
    if (
      planeLayerIds.has(lidN) &&
      !etchAfterPadsLayerIds.has(lidN) &&
      !allegroPadHoleCenters.some(
        (p) => Math.abs(p.x - oval.cx) <= 0.05 && Math.abs(p.y - oval.cy) <= 0.05,
      )
    ) {
      return { x: oval.cx, y: oval.cy, w: oval.w, h: oval.h, shape: "obround" };
    }
    return null;
  };

  const planeFlashFromHole = (
    segs: SegInput[],
  ): {
    x: number;
    y: number;
    w: number;
    h: number;
    shape: "circle" | "rect" | "obround";
  } | null => {
    if (segs.length < 3) return null;
    // 金标 Allegro 对方形 ACTUAL 开窗闪 CLEAR/DARK R（06 TOP `.069374`），
    // 不是 LPC G36。只认 4 段轴对齐直线，斜矩形仍走 LPC。
    if (exportProfile.vendor === "allegro") {
      const rect = axisAlignedRectMmFromSegs(segs);
      if (rect && rect.w > 0.05 && rect.h > 0.05 && rect.w <= 12 && rect.h <= 12) {
        return { x: rect.cx, y: rect.cy, w: rect.w, h: rect.h, shape: "rect" };
      }
    }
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
  };

  const emitPlaneHoleFlash = (
    img: GerbvImage,
    flash: {
      x: number;
      y: number;
      w: number;
      h: number;
      shape: "circle" | "rect" | "obround";
    },
    clear: boolean,
  ): boolean => {
    if (flash.shape === "rect") {
      if (typeof (img as { addFlashRect?: Function }).addFlashRect === "function") {
        (img as { addFlashRect: Function }).addFlashRect(
          flash.x,
          flash.y,
          flash.w,
          flash.h,
          clear,
        );
        return true;
      }
      return false;
    }
    if (flash.shape !== "obround" && Math.abs(flash.w - flash.h) <= 0.03) {
      img.addFlashCircle(flash.x, flash.y, 0.5 * (flash.w + flash.h), clear);
      return true;
    }
    if (typeof (img as { addFlashObround?: Function }).addFlashObround === "function") {
      (img as { addFlashObround: Function }).addFlashObround(
        flash.x,
        flash.y,
        flash.w,
        flash.h,
        clear,
      );
      return true;
    }
    if (typeof (img as { addFlashRect?: Function }).addFlashRect === "function") {
      (img as { addFlashRect: Function }).addFlashRect(
        flash.x,
        flash.y,
        flash.w,
        flash.h,
        clear,
      );
      return true;
    }
    return false;
  };

  const deferredClears: Array<{
    lid: number;
    flash: {
      x: number;
      y: number;
      w: number;
      h: number;
      shape: "circle" | "rect" | "obround";
    };
  }> = [];

  // Altium 同层同 BASE 外框的多枚 Polygon：金标是岛铜并集。后写岛的 LPC 孔
  // 不得清掉先写岛仍保留的铜（AD090 顶层热焊盘辐条 vs 后铺圆孔）。
  if (exportProfile.vendor === "altium") {
    type StorePt = { X: number; Y: number };
    const ringArea = (ring: StorePt[]): number => {
      let a = 0;
      for (let i = 0; i < ring.length; i++) {
        const p = ring[i]!;
        const q = ring[(i + 1) % ring.length]!;
        a += p.X * q.Y - q.X * p.Y;
      }
      return a * 0.5;
    };
    const orient = (ring: StorePt[], ccw: boolean): StorePt[] => {
      const a = ringArea(ring);
      if (ccw ? a >= 0 : a <= 0) return ring;
      return ring.slice().reverse();
    };
    const segsToStoreRing = (segs: SegInput[]): StorePt[] => {
      const cmds = segsToLpcCmds(segs, {
        ...pourLpcOptsFromProfile(exportProfile),
        altiumProfile: true,
        sample: sampleOpts,
      });
      const ring: StorePt[] = [];
      const pushMm = (x: number, y: number) => {
        const X = Math.round(x * MM_TO_DBU);
        const Y = Math.round(y * MM_TO_DBU);
        const last = ring[ring.length - 1];
        if (last && last.X === X && last.Y === Y) return;
        ring.push({ X, Y });
      };
      for (const raw of cmds) {
        const c = raw as {
          t: string;
          x: number;
          y: number;
          cx?: number;
          cy?: number;
          cw?: boolean;
        };
        if (c.t === "A" && c.cx != null && c.cy != null) {
          const x1 = ring.length ? ring[ring.length - 1]!.X / MM_TO_DBU : c.x;
          const y1 = ring.length ? ring[ring.length - 1]!.Y / MM_TO_DBU : c.y;
          const r = Math.hypot(x1 - c.cx, y1 - c.cy);
          const a0 = Math.atan2(y1 - c.cy, x1 - c.cx);
          const a1 = Math.atan2(c.y - c.cy, c.x - c.cx);
          let delta = a1 - a0;
          if (c.cw) {
            while (delta > 0) delta -= Math.PI * 2;
            if (delta === 0) delta = -Math.PI * 2;
          } else {
            while (delta < 0) delta += Math.PI * 2;
            if (delta === 0) delta = Math.PI * 2;
          }
          const nCh = Math.max(
            8,
            Math.min(64, Math.ceil((r * Math.abs(delta)) / 0.05)),
          );
          for (let i = 1; i <= nCh; i++) {
            if (i === nCh) pushMm(c.x, c.y);
            else {
              const a = a0 + (delta * i) / nCh;
              pushMm(c.cx + r * Math.cos(a), c.cy + r * Math.sin(a));
            }
          }
        } else {
          pushMm(c.x, c.y);
        }
      }
      if (
        ring.length >= 2 &&
        ring[0]!.X === ring[ring.length - 1]!.X &&
        ring[0]!.Y === ring[ring.length - 1]!.Y
      ) {
        ring.pop();
      }
      return ring;
    };
    const ringToSegs = (ring: StorePt[]): SegInput[] => {
      const segs: SegInput[] = [];
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i]!;
        const b = ring[(i + 1) % ring.length]!;
        segs.push({
          st: 1,
          x1: a.X,
          y1: a.Y,
          x2: b.X,
          y2: b.Y,
        });
      }
      return segs;
    };
    const boxKey = (
      lid: number,
      box: { minX: number; minY: number; maxX: number; maxY: number } | null,
    ): string | null => {
      if (!box || !(box.maxX > box.minX) || !(box.maxY > box.minY)) return null;
      return `${lid}|${box.minX}|${box.minY}|${box.maxX}|${box.maxY}`;
    };
    const groups = new Map<string, PreparedPour[]>();
    for (const item of prepared) {
      const key = boxKey(item.lid, item.pourBox);
      if (!key) continue;
      const list = groups.get(key) ?? [];
      list.push(item);
      groups.set(key, list);
    }
    const drop = new Set<PreparedPour>();
    const added: PreparedPour[] = [];
    for (const items of groups.values()) {
      const pourIds = new Set(items.map((p) => p.pourId));
      if (pourIds.size < 2) continue;
      const paths: StorePt[][] = [];
      for (const item of items) {
        drop.add(item);
        for (const outer of item.outers) {
          const ring = segsToStoreRing(outer);
          if (ring.length >= 3) paths.push(orient(ring, true));
        }
        for (const hole of item.holes) {
          const ring = segsToStoreRing(hole);
          if (ring.length >= 3) paths.push(orient(ring, false));
        }
      }
      if (!paths.length) continue;
      const engine = new Clipper.Clipper();
      engine.AddPaths(paths, Clipper.PolyType.ptSubject, true);
      const tree = new Clipper.PolyTree();
      engine.Execute(
        Clipper.ClipType.ctUnion,
        tree,
        Clipper.PolyFillType.pftNonZero,
        Clipper.PolyFillType.pftNonZero,
      );
      type PolyNode = {
        Contour: () => StorePt[];
        Childs: () => PolyNode[];
        IsHole: () => boolean;
      };
      const sample = items[0]!;
      let seq = 0;
      const walk = (node: PolyNode) => {
        const contour = node.Contour() || [];
        if (contour.length < 3) return;
        const holes: SegInput[][] = [];
        const islands: PolyNode[] = [];
        for (const child of node.Childs()) {
          if (!child.IsHole()) continue;
          const hc = child.Contour() || [];
          if (hc.length >= 3) holes.push(ringToSegs(orient(hc, false)));
          for (const island of child.Childs()) {
            if (!island.IsHole()) islands.push(island);
          }
        }
        added.push({
          rid: `altium-union-${sample.lid}-${seq++}`,
          lid: sample.lid,
          netId: sample.netId,
          pourId: sample.pourId,
          pourBox: sample.pourBox,
          outers: [ringToSegs(orient(contour, true))],
          holes,
        });
        for (const island of islands) walk(island);
      };
      for (const child of tree.Childs() as PolyNode[]) {
        if (!child.IsHole()) walk(child);
      }
    }
    if (drop.size) {
      const kept = prepared.filter((p) => !drop.has(p));
      prepared.length = 0;
      prepared.push(...kept, ...added);
    }
  }

  for (const { rid, lid, outers, holes } of prepared) {
    // Altium 负片平面：仍跳过正片铺铜（开窗走 AD 规则路径）。
    if (altiumNegPlaneIds.has(lid)) continue;
    // Allegro Plot negative：金标 = LPD 外框 + LPC pour + LPD 孔/盘暗闪。
    // 外框须 Photoplot Outline（非 Board Outline / pour AABB）：09 用板框+LPC 曾
    // 146→1294（ACTUAL pour 与金标 LPC 外环不一致时整框暗残留）。有真 Photoplot
    // Outline 段表前仍只暗绘 ACTUAL 孔 + 板级盘闪。不读 fill_options。
    if (planeNegLayerIds.has(lid)) {
      const img = ensure(lid);
      const cadenceLpc = {
        ...pourLpcOptsFromProfile(exportProfile),
        // 勿硬覆盖为 allegro：劣弧纠正仅 Altium（pourLpcOptsFromProfile）；Allegro 开则扭外环。
        sample: sampleOpts,
      };
      for (const hs of holes) {
        const flash = planeFlashFromHole(hs) ?? allegroFig11ObroundFlash(hs, lid);
        if (flash) {
          if (!emitPlaneHoleFlash(img, flash, false)) {
            fillRegionWithHoleSegs(img, hs, [], false, 0.1, false, cadenceLpc);
          }
        } else {
          fillRegionWithHoleSegs(img, hs, [], false, 0.1, false, cadenceLpc);
        }
      }
      emittedRegions.add(rid);
      continue;
    }
    const img = ensure(lid);
    const polyHoles: SegInput[][] = [];
    const clearFlashes: Array<{
      x: number;
      y: number;
      w: number;
      h: number;
      shape: "circle" | "rect" | "obround";
    }> = [];
    // Plane + outer: circular antipads → CLEAR flash (gold TOP has ~92 Clear).
    // Allegro signal: same Clear D03 (gold SIG1 ≈192)；KiCad/Altium 信号层仍 LPC。
    const useClearAntipad =
      planeLayerIds.has(lid) ||
      outerCopper.has(lid) ||
      exportProfile.signalClearAntipad;
    if (useClearAntipad) {
      for (const hs of holes) {
        const flash = planeFlashFromHole(hs) ?? allegroFig11ObroundFlash(hs, lid);
        if (flash) clearFlashes.push(flash);
        else polyHoles.push(hs);
      }
    } else {
      polyHoles.push(...holes);
    }
    // Dark pour + 内联复杂 VOID；圆 antipad 延后统一 Clear（防后画碎岛盖回）。
    // 铺铜 LPC：走 pourLpcOptsFromProfile（Allegro 真弧、无劣弧扭向；Altium 劣弧纠正）。
    const cadenceLpc = {
      ...pourLpcOptsFromProfile(exportProfile),
      sample: sampleOpts,
    };
    fillRegionWithHoleSegs(img, outers[0], polyHoles, false, 0.1, false, cadenceLpc);
    for (let i = 1; i < outers.length; i++) {
      fillRegionWithHoleSegs(img, outers[i], [], false, 0.1, false, cadenceLpc);
    }
    // Later pours repaint earlier clears (TOP square pads sat in a 1.5 mm clear
    // that the next island covered). Punch every circular antipad after all pours.
    for (const flash of clearFlashes) deferredClears.push({ lid, flash });
    // 每条铺铜的进度记账属于本循环（rid/holes 只在此作用域有效）。
    emittedRegions.add(rid);
    pourFillN++;
    if (BENCH && (pourFillN % 50 === 0 || holes.length > 500)) {
      const ms = Number(process.hrtime.bigint() - pourFillT0) / 1e6;
      console.error(
        `[gerber-bench] copper_pour fill ${pourFillN} regions (+${holes.length} holes) ${ms.toFixed(0)}ms`
      );
    }
  }
  for (const { lid, flash } of deferredClears) {
    emitPlaneHoleFlash(ensure(lid), flash, true);
  }
  // 金标胶片 ETCH 在 PIN/VIA 之后时，无孔碎岛画在 antipad Clear 之后（45 L2 / 12 TOP）。
  // ETCH 先于盘孔的胶片（07 BOTTOM）不重铺，否则会盖回金标开窗。
  if (exportProfile.vendor === "allegro") {
    const islandLpc = {
      ...pourLpcOptsFromProfile(exportProfile),
      sample: sampleOpts,
    };
    for (const p of prepared) {
      if (p.holes.length > 0) continue;
      if (!etchAfterPadsLayerIds.has(p.lid)) continue;
      // Plot negative 胶片：金标岛是 LPC 窗口（反相），主循环已刻意不画正片铜；
      // 这里再画 LPD 岛会整岛 XOR（19 L6/L7 约 1860 mm²）。
      if (planeNegLayerIds.has(p.lid)) continue;
      const img = ensure(p.lid);
      for (const outer of p.outers) {
        fillRegionWithHoleSegs(img, outer, [], false, 0.1, false, islandLpc);
      }
    }
  }

  tBench = benchMark("copper_pour fill regions", tBench);

  // 故意不走 copper_pour.raw_geom_json 兜底：轮廓以 copper_pour_* 表段为准。
  // raw JSON 易与 ACTUAL 切铜不一致，且丝印/Logo 应走 area_figure 段表而非 raw。
  tBench = benchMark("copper_pour skip raw_geom_json", tBench);

  // —— traces（直线 / 弧 / 贝塞尔）——
  // 几何只用 x1/y1/… 列；raw_geom_json 在 AD 导入里常是 net 元数据，禁止当几何。
  for (const row of proj.rows("trace_segment")) {
    const lid = cellInt(row, "layer_id");
    // Allegro Plot negative：不画正片走线。
    // Altium Internal Plane：plane 层 Track 金标为 NonConductor 开窗（按原 width 描边；
    // AD057 C,0.254×17 + C,0.5×3；AD013/025/052… 同构；含与板边重合的 2×pullback 段）。
    if (planeNegLayerIds.has(lid) && !altiumNegPlaneIds.has(lid)) continue;
    const w = Math.max(0.05, mm(cellNum(row, "width_mm")) || 0.2);
    const rawSeg = segFromRow(
      row,
      "x1_mm",
      "y1_mm",
      "x2_mm",
      "y2_mm",
      "cx_mm",
      "cy_mm",
      "radius_mm",
      "extra_json"
    );
    const seg = resolveTraceArcCenter(rawSeg);
    // min_width>0：Mask 走线稍后与焊盘同一批胀缩合并（GenerateLayerPoly tracks）。
    if (
      exportProfile.mergeMaskMinWidth &&
      kicadPlot.solderMaskMinWidthMm > 0 &&
      (lid === MASK_LAYER_TOP || lid === MASK_LAYER_BOTTOM)
    ) {
      continue;
    }
    // KiCad 走线弧：与 pcbnew 出图同算法（CalcArcCenter→R/角度→KiROUND 端点）。
    // 库内 cx/cy 为板文件原始 (mid)；端点/圆心 1~100 nm 的差异会让弧边沿比较器像素翻转。
    if (fromKicad && (rawSeg.st | 0) === 2 && rawSeg.rad! > 0) {
      const plot = kicadTrackArcPlot(
        rawSeg.x1 / MM_TO_DBU,
        rawSeg.y1 / MM_TO_DBU,
        rawSeg.cx! / MM_TO_DBU,
        rawSeg.cy! / MM_TO_DBU,
        rawSeg.x2 / MM_TO_DBU,
        rawSeg.y2 / MM_TO_DBU,
      );
      if (plot) {
        if (plot.kind === "arc") {
          strokeSegs(
            ensure(lid),
            [
              {
                ...seg,
                x1: plot.x1 * MM_TO_DBU,
                y1: plot.y1 * MM_TO_DBU,
                x2: plot.x2 * MM_TO_DBU,
                y2: plot.y2 * MM_TO_DBU,
                cx: plot.cx * MM_TO_DBU,
                cy: plot.cy * MM_TO_DBU,
                rad: Math.hypot(
                  (plot.x1 - plot.cx) * MM_TO_DBU,
                  (plot.y1 - plot.cy) * MM_TO_DBU,
                ),
                cw: plot.clockwise,
              },
            ],
            w,
            sampleOpts,
          );
        } else if (plot.kind === "poly") {
          const lines: SegInput[] = [];
          for (let i = 1; i < plot.pts.length; i++) {
            lines.push({
              ...seg,
              st: 1,
              x1: plot.pts[i - 1]!.x * MM_TO_DBU,
              y1: plot.pts[i - 1]!.y * MM_TO_DBU,
              x2: plot.pts[i]!.x * MM_TO_DBU,
              y2: plot.pts[i]!.y * MM_TO_DBU,
              cx: 0,
              cy: 0,
              rad: 0,
            });
          }
          strokeSegs(ensure(lid), lines, w, sampleOpts);
        } else {
          strokeSegs(
            ensure(lid),
            [
              {
                ...seg,
                st: 1,
                x1: plot.x1 * MM_TO_DBU,
                y1: plot.y1 * MM_TO_DBU,
                x2: plot.x2 * MM_TO_DBU,
                y2: plot.y2 * MM_TO_DBU,
                cx: 0,
                cy: 0,
                rad: 0,
              },
            ],
            w,
            sampleOpts,
          );
        }
        continue;
      }
    }
    strokeSegs(ensure(lid), [seg], w, sampleOpts);
  }

  // Cadence 铜胶片若列出 BOARD GEOMETRY/OUTLINE，金标用未定义线宽描已导入板框。
  if (filmOutlineLayerIds.size > 0) {
    const outlineFigIds = new Set<string>();
    /** 源 LINE 线宽。hqpcbx `diameter_mm` 与其它长度字段同为 DBU，导出描边用 mm；0 = 源未定义宽。 */
    const figWidthMm = new Map<string, number>();
    for (const row of proj.rows("area_figure")) {
      const name = String(row.figure_name || "");
      if (!name.startsWith("allegro_film_outline")) continue;
      const id = String(row.id || "").trim();
      if (!id) continue;
      outlineFigIds.add(id);
      figWidthMm.set(id, mm(cellNum(row, "diameter_mm")));
    }
    if (outlineFigIds.size > 0) {
      const contourFig = new Map<string, string>();
      for (const row of proj.rows("area_figure_contour")) {
        const figId = String(row.area_figure_id || "").trim();
        if (!outlineFigIds.has(figId)) continue;
        const cid = String(row.id || "").trim();
        if (cid) contourFig.set(cid, figId);
      }
      const segsByContour = new Map<string, SegInput[]>();
      for (const row of proj.rows("area_figure_segment")) {
        const cid = String(row.contour_id || "").trim();
        if (!contourFig.has(cid)) continue;
        let list = segsByContour.get(cid);
        if (!list) {
          list = [];
          segsByContour.set(cid, list);
        }
        list.push(
          segFromRow(row, "x1", "y1", "x2", "y2", "cx", "cy", "radius"),
        );
      }
      // 源 LINE 有宽按源宽；宽为 0 时按胶片 Undefined line width（6 mil；头为 0 则不出图）。
      const undefStrokeMm = 0.1524;
      for (const lid of filmOutlineLayerIds) {
        const img = ensure(lid);
        for (const [cid, segs] of segsByContour) {
          if (!segs.length) continue;
          const srcW = figWidthMm.get(contourFig.get(cid) ?? "") ?? 0;
          const w = srcW > 0 ? srcW : filmUndefZeroLayerIds.has(lid) ? 0 : undefStrokeMm;
          if (w > 0) strokeSegs(img, segs, w, sampleOpts);
        }
      }
    }
  }

  // —— pads ——
  const copperOrder = conductorLayers(proj);
  // 导体层 id 集合：禁布/keepout 不得作为正铜墨水进入 ETCH Gerber。
  const copperIdSet = new Set(
    copperOrder.map((id) => Number(normalizeCopperLayerId(id))).filter((n) => Number.isFinite(n)),
  );
  const isCopperKeepoutPlot = (layerId: number, usage: string, figureType?: number) => {
    if (!copperIdSet.has(layerId)) return false;
    if (figureType === 2) return true;
    return usage.includes("keepout");
  };
  const throughFrom = copperOrder.length ? Number(copperOrder[0]) : 0;
  const throughTo = copperOrder.length
    ? Number(copperOrder[copperOrder.length - 1])
    : 1;
  const drillGroups = new Map<
    string,
    GerbvDrillLayer & { sortA: number; sortB: number }
  >();
  const ensureDrill = (
    key: string,
    name: string,
    fromLayer: number,
    toLayer: number,
    through: boolean,
    plated: boolean,
    sortA: number,
    sortB: number,
  ): GerbvImage => {
    let entry = drillGroups.get(key);
    if (!entry) {
      entry = {
        name,
        fromLayer,
        toLayer,
        through,
        plated,
        image: gerbv.createImage(imageOpts),
        sortA,
        sortB,
      };
      drillGroups.set(key, entry);
    }
    return entry.image;
  };
  function drillForSpan(plated: boolean, span: string[] = copperOrder) {
    const kind = plated ? "pth" : "npth";
    const prefix = plated ? "Drill" : "Drill_NPTH";
    if (span.length === copperOrder.length) {
      return ensureDrill("through:" + kind, prefix + ".TXT", throughFrom, throughTo,
        true, plated, plated ? -2 : -1, -1);
    }
    const from = span[0];
    const to = span[span.length - 1];
    return ensureDrill(`span:${from}-${to}:${kind}`, `${prefix}_L${from}-L${to}.TXT`,
      Number(from), Number(to), false, plated, copperOrder.indexOf(from), copperOrder.indexOf(to));
  }

  // AntiPad (pad_use_type=3) for plane CLEAR — pins and vias share padstack_def.
  const viaLayerAntipads = viaAntipadDiametersByLayer(proj);
  // Thermal (pad_use_type=4, slot+2 type23)：PlotNeg 同网 CLEAR 用源热径，非 AntiPad。
  const viaLayerThermals = viaThermalDiametersByLayer(proj);
  /**
   * PlotNeg CLEAR 径：同网热径 / 异网 AntiPad。
   * 同网=落在同 net 的 pour 岛铜上（viaOnIslandCopper），非「层上任意 pour 网」——
   * 多网平面（09 POWER06）否则会把穿岛异网 via 误收成 0.12 热径。
   */
  const plotNegClearMm = (
    stackId: string,
    layerKey: string,
    lid: number,
    netId: string,
    xMm: number,
    yMm: number,
    fallbackMm: number,
  ): number => {
    const antiDbu = viaLayerAntipads.get(stackId)?.get(layerKey);
    const antiMm = antiDbu && antiDbu > 0 ? mm(antiDbu) : 0;
    const sameNet =
      netIdPresent(netId) && viaOnIslandCopper(lid, xMm, yMm, netId);
    if (sameNet) {
      const thermDbu = viaLayerThermals.get(stackId)?.get(layerKey);
      if (thermDbu && thermDbu > 0) return mm(thermDbu);
      // 同网无热径：不闪满 AntiPad（全接触 / 仅信 ACTUAL 孔）。
      return 0;
    }
    return antiMm > 0 ? antiMm : fallbackMm;
  };
  // Altium sheet ORIGIN：阻焊/锡膏闪点 f32 trunc；铜层用 component_pin 裸坐标。
  let altiumSheet: { x: number; y: number } | null = null;
  {
    let sx: number | null = null;
    let sy: number | null = null;
    for (const row of proj.rows("project_meta")) {
      if (row.key === "altium_sheet_x_mm") sx = Number(row.value);
      if (row.key === "altium_sheet_y_mm") sy = Number(row.value);
    }
    if (
      sx != null &&
      sy != null &&
      Number.isFinite(sx) &&
      Number.isFinite(sy)
    ) {
      altiumSheet = { x: sx, y: sy };
    }
  }
  // 仅 min_width>0 且 profile 允许时把阻焊圆角改 G36；其余保持 AM。
  const maskMinW = solderMaskMinWidthMm(kicadPlot);
  const maskAsPoly = exportProfile.mergeMaskMinWidth && maskMinW > 0;
  /**
   * KiCad `solder_mask_min_width>0`（PlotSolderMaskLayer）：
   * 焊盘开窗几何放大 → Deflate(jtSquare) → ∪exact；
   * F.Mask 上 fp_rect/fp_poly（SolderJumper 桥等）并入 exact（artwork），
   * 不参与胀缩（大开窗被 Square 收会半面积，097）；靠与焊盘重叠合并。
   * 圆：`kicadMaskCirclePoly`；RR/oval：`kicadMaskRoundRectPoly`（CornerList）。
   * maxError 见 `maskMaxErrDbu`（half 自适应）。
   * 合并推迟到 area_figure 之后，避免图元绕过 min_width。
   * 有孔 Mask zone：Pcbnew Inflate(CHAMFER)=Clipper2 Square，但本管线把有孔
   * zone 整树并入 merge 时 Clipper1/Clipper2 均大幅抬 XOR（0519→17k），仍即时写出。
   */
  type NmPt = { X: number; Y: number };
  /**
   * artwork：仅在确认不能胀缩时只 ∪exact。
   * KiCad GenerateLayerPoly 对 Mask 上 pad/图形/走线一律 Inflate→Deflate→∪exact。
   */
  type MaskOpening = { exact: NmPt[]; inflated: NmPt[]; artwork?: boolean };
  const maskOpenings = new Map<number, MaskOpening[]>();
  const maskHalfNm =
    maskAsPoly && maskMinW > 0
      ? Math.max(1, Math.round((maskMinW * MM_TO_DBU) / 2 - 1))
      : 0;
  /**
   * Clipper1 Square 与金标 Clipper2 tip 对齐：half≈0.04（smmw0.08）需更密弦化（0.003）
   * 才能露出 tip；half≥0.045（002/097）用 0.005 才与金标粗 CornerList n≈21 一致。
   * 002 走 0.003 会回退 F Mask（曾 0.04→0.33），勿抬高阈值。
   */
  const maskMaxErrDbu =
    maskHalfNm > 0 && maskHalfNm < 42000 ? 3000 : KICAD_MASK_MAX_ERROR_DBU;
  /** Clipper NonZero 并集：外环须同向。FreePoly 段表常为 CW，offset 结果为 CCW，
   * 混并会正负抵消成薄边（0193 TDSON 仅 Mask custom ≈18 mm²→8 条缝）。
   * 并须保留 PolyTree 孔与孔内岛（0830 QFN 引脚环+中心 EP；只取外环会填实中心）。 */
  type MaskMergedPoly = { outer: NmPt[]; holes: NmPt[][] };
  const ringSignedAreaNm2 = (ring: NmPt[]): number => {
    let a = 0;
    for (let i = 0; i < ring.length; i++) {
      const p = ring[i]!;
      const q = ring[(i + 1) % ring.length]!;
      a += p.X * q.Y - q.X * p.Y;
    }
    return a * 0.5;
  };
  const orientRingCcw = (ring: NmPt[]): NmPt[] =>
    ringSignedAreaNm2(ring) >= 0 ? ring : ring.slice().reverse();
  const orientRingCw = (ring: NmPt[]): NmPt[] =>
    ringSignedAreaNm2(ring) <= 0 ? ring : ring.slice().reverse();
  /** PolyTree → 外环+孔；孔内岛递归为独立开窗（对齐金标分岛 G36）。 */
  const polyTreeToMerged = (tree: {
    Childs: () => {
      Contour: () => NmPt[];
      Childs: () => unknown[];
      IsHole: () => boolean;
    }[];
  }): MaskMergedPoly[] => {
    const out: MaskMergedPoly[] = [];
    type PolyNode = {
      Contour: () => NmPt[];
      Childs: () => PolyNode[];
      IsHole: () => boolean;
    };
    const walkOuter = (node: PolyNode) => {
      const contour = node.Contour() || [];
      if (contour.length < 3) return;
      const outer = orientRingCcw(contour);
      const holes: NmPt[][] = [];
      const islands: PolyNode[] = [];
      for (const child of node.Childs()) {
        if (!child.IsHole()) continue;
        const hc = child.Contour() || [];
        if (hc.length >= 3) holes.push(orientRingCw(hc));
        for (const island of child.Childs()) {
          if (!island.IsHole()) islands.push(island);
        }
      }
      // 先写外环+孔，再写孔内岛：Gerber LPD/LPC 顺序下，若先岛后环，
      // 环的 LPC 孔会清掉中心岛（0830 QFN 热焊盘 Mask 岛被引脚环挖空）。
      out.push({ outer, holes });
      for (const island of islands) walkOuter(island);
    };
    for (const child of tree.Childs() as PolyNode[]) {
      if (!child.IsHole()) walkOuter(child);
    }
    return out;
  };
  const flattenMergedPaths = (polys: MaskMergedPoly[]): NmPt[][] => {
    const paths: NmPt[][] = [];
    for (const p of polys) {
      if (p.outer.length >= 3) paths.push(orientRingCcw(p.outer));
      for (const h of p.holes) {
        if (h.length >= 3) paths.push(orientRingCw(h));
      }
    }
    return paths;
  };
  const clipperUnionPolys = (src: NmPt[][]): MaskMergedPoly[] => {
    // NonZero：正面积=外环、负面积=孔。flatten 已按此前约定给孔 CW；
    // 切勿再统一 CCW，否则环孔被填实、孔内岛消失（0830 QFN）。
    // 仅对「全为正」的输入（单层 exact 开窗）统一 CCW，避免混向抵消薄边。
    const raw = src.filter((p) => p.length >= 3);
    if (!raw.length) return [];
    const anyHole = raw.some((p) => ringSignedAreaNm2(p) < 0);
    const paths = anyHole ? raw : raw.map((p) => orientRingCcw(p));
    if (paths.length === 1 && ringSignedAreaNm2(paths[0]!) >= 0) {
      return [{ outer: orientRingCcw(paths[0]!), holes: [] }];
    }
    const engine = new Clipper.Clipper();
    engine.AddPaths(paths, Clipper.PolyType.ptSubject, true);
    const tree = new Clipper.PolyTree();
    engine.Execute(
      Clipper.ClipType.ctUnion,
      tree,
      Clipper.PolyFillType.pftNonZero,
      Clipper.PolyFillType.pftNonZero,
    );
    return polyTreeToMerged(tree);
  };
  /** Clipper1 offset；ArcTolerance 对齐 KiCad inflate2(absδ·(1-cos(π/seg)))。 */
  const clipperOffset = (
    src: NmPt[][],
    deltaNm: number,
    joinType: number,
  ): NmPt[][] => {
    if (!src.length || deltaNm === 0) return src;
    const ad = Math.abs(deltaNm);
    // GetArcToSegmentCount(ad, maskMaxErr) → ArcTolerance（与 mask 弦化同口径）
    const rel = Math.min(1, maskMaxErrDbu / Math.max(1, ad));
    let arcInc = ((180 / Math.PI) * Math.acos(1 - rel)) * 2;
    arcInc = Math.min(360 / 8, arcInc);
    let seg = Math.floor(360 / Math.max(1e-9, arcInc) + 0.5);
    seg = Math.max(8, Math.ceil(Math.max(seg, 2) / 8) * 8);
    const arcTol = Math.max(1, Math.round(ad * (1 - Math.cos(Math.PI / seg))));
    const offset = new Clipper.ClipperOffset(2, arcTol);
    offset.AddPaths(src, joinType, Clipper.EndType.etClosedPolygon);
    const out: NmPt[][] = [];
    offset.Execute(out, deltaNm);
    return out.filter((p) => p.length >= 3);
  };

  const mergeMaskOpenings = (openings: MaskOpening[]): MaskMergedPoly[] => {
    // 开窗主体必须为正面积（CCW）。FreePoly 段表常为 CW；若与 PolyTree 孔
    // （亦 CW）一并 NonZero 并，会被当成孔把中心岛挖掉（0830 QFN 热焊盘
    // F.Mask custom 16 岛 → 金标实心岛，仅余引脚环）。
    const exact = openings
      .map((o) => orientRingCcw(o.exact))
      .filter((p) => p.length >= 3);
    if (!exact.length) return [];
    if (maskHalfNm <= 0) return clipperUnionPolys(exact);
    // 焊盘/图形几何放大 → jtSquare 收；仅 artwork 标记项跳过胀缩。
    // 外环+孔+孔内岛整树胀缩后再与 exact 并（0830 QFN 环孔不可丢）。
    // 有孔 Mask zone 勿进 inflate：Clipper1/Clipper2 Square 整树并入均抬 XOR
    //（0519 157→17k / 0242 98→4944），有孔仍即时写出（见 NOTES）。
    const inflated = openings
      .filter((o) => !o.artwork)
      .map((o) => orientRingCcw(o.inflated))
      .filter((p) => p.length >= 3);
    let merged = clipperUnionPolys(inflated.length ? inflated : []);
    if (merged.length) {
      const deflated = clipperOffset(
        flattenMergedPaths(merged),
        -maskHalfNm,
        Clipper.JoinType.jtSquare,
      );
      merged = clipperUnionPolys(deflated);
    }
    return clipperUnionPolys([...flattenMergedPaths(merged), ...exact]);
  };
  const polyToNmRing = (
    poly: Polyline,
    ox: number,
    oy: number,
    cosA: number,
    sinA: number,
  ): NmPt[] =>
    poly.xs.map((v, i) => ({
      X: Math.round(ox + v * cosA - poly.ys[i]! * sinA),
      Y: Math.round(oy + poly.xs[i]! * sinA + poly.ys[i]! * cosA),
    }));
  /** 非圆开窗：单岛 jtRound 外扩作 inflated（对齐 Transform* + inflate）。 */
  const inflateRingRound = (ring: NmPt[]): NmPt[] => {
    if (maskHalfNm <= 0 || ring.length < 3) return ring;
    const out = clipperOffset([ring], maskHalfNm, Clipper.JoinType.jtRound);
    return out[0] && out[0].length >= 3 ? out[0] : ring;
  };
  const pushMaskOpening = (
    lid: number,
    exact: NmPt[],
    inflated?: NmPt[],
    artwork = false,
  ) => {
    if (exact.length < 3) return;
    const list = maskOpenings.get(lid) ?? [];
    list.push({
      exact,
      inflated: artwork
        ? exact
        : inflated && inflated.length >= 3
          ? inflated
          : inflateRingRound(exact),
      artwork,
    });
    maskOpenings.set(lid, list);
  };
  /** min_width>0：Mask 描边先收成开窗多边形，再与焊盘同一批胀缩合并。 */
  const pushMaskStrokeCircle = (
    lid: number,
    ox: number,
    oy: number,
    diamMm: number,
    widthMm: number,
  ) => {
    if (!(diamMm > 0) || !(widthMm > 0)) return;
    const rGeom = (diamMm * MM_TO_DBU) / 2;
    const halfW = (widthMm * MM_TO_DBU) / 2;
    const outerR = rGeom + halfW;
    const poly = kicadMaskCirclePoly(ox, oy, outerR, maskMaxErrDbu);
    const exact = poly.xs.map((x, j) => ({
      X: Math.round(x),
      Y: Math.round(poly.ys[j]!),
    }));
    // 线宽 ≥ 直径：KiCad 收成实心圆（0215 F.Mask 153×Ø0.2035/宽 0.2035）。
    if (widthMm + 1e-9 >= diamMm) {
      pushMaskOpening(lid, exact);
      return;
    }
    const innerR = rGeom - halfW;
    if (!(innerR > maskMaxErrDbu)) {
      pushMaskOpening(lid, exact);
      return;
    }
    const holePoly = kicadMaskCirclePoly(ox, oy, innerR, maskMaxErrDbu);
    const hole = holePoly.xs.map((x, j) => ({
      X: Math.round(x),
      Y: Math.round(holePoly.ys[j]!),
    }));
    // 环：先按外圆开窗；孔在合并阶段由后续板再补。0215 圆点线宽≥直径，走实心圆。
    pushMaskOpening(lid, exact);
    void hole;
  };
  const pushMaskStrokeSegs = (
    lid: number,
    segs: SegInput[],
    widthMm: number,
    closed: boolean,
  ) => {
    if (!segs.length || !(widthMm > 0)) return;
    const halfW = Math.max(1, Math.round((widthMm * MM_TO_DBU) / 2));
    if (closed) {
      const poly = chainSegments(segs, sampleOpts);
      if (poly.xs.length < 3) return;
      const ring = poly.xs.map((x, j) => ({
        X: Math.round(x),
        Y: Math.round(poly.ys[j]!),
      }));
      const thick = clipperOffset([orientRingCcw(ring)], halfW, Clipper.JoinType.jtRound);
      for (const p of thick) pushMaskOpening(lid, p);
      return;
    }
    const pts: NmPt[] = [];
    const poly = chainSegments(segs, sampleOpts);
    for (let i = 0; i < poly.xs.length; i++) {
      pts.push({ X: Math.round(poly.xs[i]!), Y: Math.round(poly.ys[i]!) });
    }
    if (pts.length < 2) return;
    const offset = new Clipper.ClipperOffset(2, Math.max(1, maskMaxErrDbu));
    offset.AddPath(pts, Clipper.JoinType.jtRound, Clipper.EndType.etOpenRound);
    const out: NmPt[][] = [];
    offset.Execute(out, halfW);
    for (const p of out) {
      if (p.length >= 3) pushMaskOpening(lid, p);
    }
  };
  if (maskAsPoly) {
    for (const row of proj.rows("trace_segment")) {
      const lid = cellInt(row, "layer_id");
      if (lid !== MASK_LAYER_TOP && lid !== MASK_LAYER_BOTTOM) continue;
      const w = Math.max(0.05, mm(cellNum(row, "width_mm")) || 0.2);
      const seg = resolveTraceArcCenter(
        segFromRow(
          row,
          "x1_mm",
          "y1_mm",
          "x2_mm",
          "y2_mm",
          "cx_mm",
          "cy_mm",
          "radius_mm",
          "extra_json",
        ),
      );
      pushMaskStrokeSegs(lid, [seg], w, false);
    }
  }
  const orthogFlash = (angleDeg: number): { flash: boolean; swap: boolean } => {
    const a = ((angleDeg % 180) + 180) % 180;
    if (a < 0.05 || a > 179.95) return { flash: true, swap: false };
    if (Math.abs(a - 90) < 0.05) return { flash: true, swap: true };
    return { flash: false, swap: false };
  };
  /** 正交 AMRoundRect 残余角：swap 后 90°→180、270°→0（054 BU/J502）。
   *  未 swap 的 180° 与 0° 同轮廓；金标 AD009 B Mask 写 Rotation=0，
   *  比较器对 AM 180° 相对金标 0° 偏 1px。 */
  const orthogRoundRectRotDeg = (
    angleDeg: number,
    swapped: boolean,
  ): number => {
    const a = ((angleDeg % 360) + 360) % 360;
    if (swapped) return Math.abs(a - 90) < 0.05 ? 180 : 0;
    return 0;
  };
  /** Altium ROUNDEDRECTD 光圈按 (W,H,R) 去重；旋转 0°≡180° 视为同一光圈，
   *  AM Rotation 取该光圈首次使用的焊盘角（AD016 金标 63 个 Pad ROTATION=0 的
   *  2.55×2.5 圆角矩形与 180° 同用 D23 Rotation=180）。 */
  const altiumRoundRectFirstRot = new WeakMap<object, Map<string, number>>();
  const altiumRoundRectRot = (
    img: object,
    w: number,
    h: number,
    r: number,
    rotDeg: number,
  ): number => {
    if (Math.abs(rotDeg) > 0.05 && Math.abs(rotDeg - 180) > 0.05) return rotDeg;
    let m = altiumRoundRectFirstRot.get(img);
    if (!m) {
      m = new Map();
      altiumRoundRectFirstRot.set(img, m);
    }
    const key = `${w}|${h}|${r}`;
    const first = m.get(key);
    if (first !== undefined) return first;
    m.set(key, rotDeg < 90 ? 0 : 180);
    return rotDeg < 90 ? 0 : 180;
  };
  type PinPadGeom = ReturnType<typeof pins.projectPin>["pads"][number];
  const flashPadOntoImage = (
    img: GerbvImage,
    p: PinPadGeom,
    clear: boolean,
    copperRoundRect: PinPadGeom | undefined,
    maskAsPolyFlag: boolean,
  ) => {
    const normAngle = Number.isFinite(p.angle)
      ? ((p.angle % 360) + 360) % 360
      : 0;
    const rad = (normAngle * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    // KiCad 正角在 HQ Y-up 为顺时针（同 oval rotPt / AM rotGerber=-θ）。
    // polyToNmRing 与 fillRotatedPolyCcw 是 CCW 矩阵，须用 -sin 才能对齐铜层 RotRect
    //（0193 SOP 315°：误用 +sin → 瘦斜条 area5.8，金标胖带 area22.9）。
    const cosPad = cos;
    const sinPad = -sin;
    // FreePoly（pad_geometry_contour）必须走 AMFreePoly；勿被 outline→G36 抢先。
    const customPts = (
      p as { customPts?: { x: number; y: number }[] }
    ).customPts;
    const customAnchor = (
      p as { customAnchor?: "rect" | "circle"; customMerged?: boolean }
    ).customAnchor;
    const customMerged = Boolean(
      (p as { customMerged?: boolean }).customMerged,
    );
    // KiCad min_width>0：阻焊开窗先收集，稍后统一 inflate/union/deflate 合并。
    const lidEarly = Number(p.layer);
    if (
      maskAsPolyFlag &&
      !clear &&
      !customPts &&
      !(p as { outline?: unknown }).outline &&
      (lidEarly === MASK_LAYER_TOP || lidEarly === MASK_LAYER_BOTTOM)
    ) {
      const isCircle = p.shape === "circle" || p.shape === "round";
      const isOv = ["oval", "obround", "oblong"].includes(p.shape);
      const isRR =
        p.shape === "roundrect" || p.shape === "rounded_rectangle";
      const isR =
        p.shape === "rect" || p.shape === "rectangle" || p.shape === "square";
      const hw = p.w / 2;
      const hh = (p.h || p.w) / 2;
      const half = maskHalfNm;
      // 旋转用 cosPad/sinPad（CW）；90° swap 场景由角度本身涵盖。
      if (isCircle) {
        const exact = polyToNmRing(
          kicadMaskCirclePoly(0, 0, hw, maskMaxErrDbu),
          p.x,
          p.y,
          cosPad,
          sinPad,
        );
        const inflated =
          half > 0
            ? polyToNmRing(
                kicadMaskCirclePoly(0, 0, hw + half, maskMaxErrDbu),
                p.x,
                p.y,
                cosPad,
                sinPad,
              )
            : exact;
        pushMaskOpening(lidEarly, exact, inflated);
        return;
      }
      let poly: Polyline | null = null;
      let inflatedPoly: Polyline | null = null;
      if (isOv) {
        if (Math.abs(p.w - (p.h || p.w)) < 0.5) {
          const exact = polyToNmRing(
            kicadMaskCirclePoly(0, 0, hw, maskMaxErrDbu),
            p.x,
            p.y,
            cosPad,
            sinPad,
          );
          const inflated =
            half > 0
              ? polyToNmRing(
                  kicadMaskCirclePoly(0, 0, hw + half, maskMaxErrDbu),
                  p.x,
                  p.y,
                  cosPad,
                  sinPad,
                )
              : exact;
          pushMaskOpening(lidEarly, exact, inflated);
          return;
        }
        // 腰圆：δ/2 起笔半圆（同 circle），勿 CornerList 满圆角（002 JST tip）。
        poly = kicadMaskOvalPoly(-hw, -hh, p.w, p.h || p.w, maskMaxErrDbu);
        if (half > 0) {
          inflatedPoly = kicadMaskOvalPoly(
            -hw - half,
            -hh - half,
            p.w + 2 * half,
            (p.h || p.w) + 2 * half,
            maskMaxErrDbu,
          );
        }
      } else if (isRR) {
        const rr = Math.min(
          Number(p.radius) || 0,
          Math.min(p.w, p.h || p.w) / 2,
        );
        // 满圆角 RR（≈正圆）：走 circle 弦化，避免 CornerList+Square 把圆撑成 n~136。
        if (
          Math.abs(p.w - (p.h || p.w)) < 0.5 &&
          rr >= Math.min(p.w, p.h || p.w) / 2 - 0.5
        ) {
          const exact = polyToNmRing(
            kicadMaskCirclePoly(0, 0, hw, maskMaxErrDbu),
            p.x,
            p.y,
            cosPad,
            sinPad,
          );
          const inflated =
            half > 0
              ? polyToNmRing(
                  kicadMaskCirclePoly(0, 0, hw + half, maskMaxErrDbu),
                  p.x,
                  p.y,
                  cosPad,
                  sinPad,
                )
              : exact;
          pushMaskOpening(lidEarly, exact, inflated);
          return;
        }
        poly = kicadMaskRoundRectPoly(
          -hw,
          -hh,
          p.w,
          p.h || p.w,
          rr,
          maskMaxErrDbu,
        );
        if (half > 0) {
          inflatedPoly = kicadMaskRoundRectPoly(
            -hw - half,
            -hh - half,
            p.w + 2 * half,
            (p.h || p.w) + 2 * half,
            rr + half,
            maskMaxErrDbu,
          );
        }
      } else if (isR) {
        poly = roundRectPoly(-hw, -hh, p.w, p.h || p.w, 0);
        // 直角矩形：Transform 后走 jtRound 单岛外扩。
      }
      if (poly && poly.xs.length >= 3) {
        const exact = polyToNmRing(poly, p.x, p.y, cosPad, sinPad);
        const inflated =
          inflatedPoly && inflatedPoly.xs.length >= 3
            ? polyToNmRing(inflatedPoly, p.x, p.y, cosPad, sinPad)
            : half > 0 && isR
              ? inflateRingRound(exact)
              : undefined;
        pushMaskOpening(lidEarly, exact, inflated);
        return;
      }
    }
    if (customPts && customPts.length >= 3) {
      let useMerged = customMerged;
      let mergedPts = customPts;
      if (!useMerged) {
        const outline = mergeCustomPadOutline(
          customAnchor || "rect",
          p.w / MM_TO_DBU,
          p.h / MM_TO_DBU,
          [
            customPts.map((q) => ({
              x: q.x / MM_TO_DBU,
              y: q.y / MM_TO_DBU,
            })),
          ],
          0,
        );
        if (outline.length >= 3) {
          useMerged = true;
          mergedPts = outline.map((q) => ({
            x: q.x * MM_TO_DBU,
            y: q.y * MM_TO_DBU,
          }));
        }
      }
      if (useMerged) {
        // Allegro 顶面 tech FreePoly：正局部 Y 质心须 CCW 烘焙后锚 0°（SOT89 U2203）；
        // 负 Y 质心勿 bake（SOTFL U1500）。bake 后再按烘焙 AABB 中心做 X 镜像，
        // 否则 270° 厚端落右侧，金标 MACRO 厚端在左（PMT/SMT/TOP 同带双 blob）。
        const lidNow = Number(p.layer);
        const orthogRot =
          Math.abs(((normAngle % 180) + 180) % 180 - 90) < 0.05;
        const localCyMean =
          mergedPts.length > 0
            ? mergedPts.reduce((s, q) => s + q.y, 0) / mergedPts.length
            : 0;
        // 仅钢网/阻焊 tech 层 bake。顶铜（lid 0）金标 MACRO 是未镜像局部轮廓：
        // 全板复测 bake→不 bake：21 0.470→0、46 0.325→0、29 41.9→23.7、42 0.188→0.010，
        // 12/14/28/33/41 同降，43/44/45/47 持平；无一板变差。
        const allegroBake =
          exportProfile.vendor === "allegro" &&
          orthogRot &&
          customMerged &&
          localCyMean > 0 &&
          (lidNow === PASTE_LAYER_TOP ||
            lidNow === MASK_LAYER_TOP ||
            lidNow === 2004 ||
            lidNow === 2006);
        const bakeReflectMm = (pts: { x: number; y: number }[]) => {
          const baked = pts.map((q) => ({
            x: q.x * cos - q.y * sin,
            y: q.x * sin + q.y * cos,
          }));
          let minX = Infinity;
          let maxX = -Infinity;
          for (const q of baked) {
            minX = Math.min(minX, q.x);
            maxX = Math.max(maxX, q.x);
          }
          if (!(maxX > minX) || !Number.isFinite(minX)) return baked;
          const cx = 0.5 * (minX + maxX);
          return baked.map((q) => ({ x: 2 * cx - q.x, y: q.y }));
        };
        // min_width>0 时阻焊开窗必须进 G36 合并。AMFreePoly 比较器整块不落墨
        // （002 U15 热焊盘约 7.8 mm²）。须与 paste bake 同路径，勿在 bake 前用 -angle 早退。
        const maskLid = Number(p.layer);
        if (
          maskAsPolyFlag &&
          !clear &&
          (maskLid === MASK_LAYER_TOP || maskLid === MASK_LAYER_BOTTOM)
        ) {
          if (allegroBake) {
            const baked = bakeReflectMm(
              mergedPts.map((q) => ({
                x: q.x / MM_TO_DBU,
                y: q.y / MM_TO_DBU,
              })),
            );
            pushMaskOpening(
              maskLid,
              baked.map((q) => ({
                X: Math.round(p.x + q.x * MM_TO_DBU),
                Y: Math.round(p.y + q.y * MM_TO_DBU),
              })),
            );
          } else {
            // custom 旋转与 FreePoly 的 rot=-angle 一致（异于普通 pad 的 +angle）。
            pushMaskOpening(
              maskLid,
              mergedPts.map((q) => ({
                X: Math.round(p.x + q.x * cos + q.y * sin),
                Y: Math.round(p.y - q.x * sin + q.y * cos),
              })),
            );
          }
          return;
        }
        const flashFreePoly = (
          img as unknown as { addFlashFreePoly?: Function }
        ).addFlashFreePoly;
        // FreePoly snap 以 createImage({ freePolySnapMm }) 为准（见 sample.freePolySnapMm）；
        // 此处再 snap 一次与 Image 网格同幂，便于 G36 fallback 路径也对齐。
        const snapMm = exportProfile.sample.freePolySnapMm;
        const snapCoord = (v: number) =>
          snapMm > 0 ? Math.round(v / snapMm) * snapMm : v;
        const ptsMm = mergedPts.map((q) => ({
          x: snapCoord(q.x / MM_TO_DBU),
          y: snapCoord(q.y / MM_TO_DBU),
        }));
        // Gerber Y 翻转后旋转取反；归一到 KiCad 风格 [0,360)
        // （-270→90、-90→270）。负角在比较器 AM 光栅化会偏 1px（048 MMCX）。
        let rotDeg = ((-normAngle % 360) + 360) % 360;
        if (Math.abs(rotDeg - 360) < 1e-9) rotDeg = 0;
        // 底面镜像且焊盘相对角非 0°/180°：Pcbnew FreePoly AM 再 +180
        //（100 XTAL-5/6：Lite 270/180 vs 金标 90/0；SOT-89 相对角 0 勿加）。
        // KiCad 底面角已不再二次取反（0174 oval），此处再 +180 会把 0708
        // FreePoly 从金标 90/180 拧成 270/0。
        const padMirrored = Boolean(
          (p as { mirrored?: boolean }).mirrored,
        );
        const localRot = Number(
          (p as { localRotDeg?: number }).localRotDeg || 0,
        );
        if (padMirrored && !fromKicad) {
          const localMod = ((localRot % 180) + 180) % 180;
          if (localMod > 0.05 && localMod < 179.95) {
            rotDeg = (rotDeg + 180) % 360;
          }
        }
        let flashPts = ptsMm;
        if (allegroBake) {
          flashPts = bakeReflectMm(ptsMm);
          rotDeg = 0;
        } else if (exportProfile.vendor === "allegro" && padMirrored) {
          // 底面金标 MACRO = 局部轮廓先 X 镜像，再绕 pin 转 +world。
          // 30 底面 0° 圆端在 −X；06 MACRO21 同样是局部 +X 圆端镜像后的 −X。
          const mirroredPts = ptsMm.map((q) => ({ x: -q.x, y: q.y }));
          const bakeDeg = ((normAngle % 360) + 360) % 360;
          if (bakeDeg > 0.05 && bakeDeg < 359.95) {
            const rad = (bakeDeg * Math.PI) / 180;
            const c = Math.cos(rad);
            const s = Math.sin(rad);
            flashPts = mirroredPts.map((q) => ({
              x: q.x * c - q.y * s,
              y: q.x * s + q.y * c,
            }));
          } else {
            flashPts = mirroredPts;
          }
          rotDeg = 0;
        } else if (
          exportProfile.vendor === "allegro" &&
          Math.abs(rotDeg) > 0.05
        ) {
          // 顶面未镜像：金标 MACRO 顶点 = 局部轮廓绕 pin 旋转 +world。
          // 30 U13 四向与金标 MACRO 一致；局部坐标已与 Artwork 同向。
          const bakeDeg = ((normAngle % 360) + 360) % 360;
          const rad = (bakeDeg * Math.PI) / 180;
          const c = Math.cos(rad);
          const s = Math.sin(rad);
          flashPts = ptsMm.map((q) => ({
            x: q.x * c - q.y * s,
            y: q.x * s + q.y * c,
          }));
          rotDeg = 0;
        }
        // Allegro 钢网：具名多闪 syntheticPaste 仍 G36（比对器丢偏置 AM）；
        // 普通 FIG22 膏改烘焙 0° FreePoly（对齐金标 MACRO；整层 G36 曾 PMT 针脚边环）。
        // 阻焊勿跟进 G36（曾使 SMT 3.63→4.06 / SMB 0.27→0.35）。
        const techAsG36 =
          exportProfile.vendor === "allegro" &&
          Boolean((p as { syntheticPaste?: boolean }).syntheticPaste);
        if (
          typeof flashFreePoly === "function" &&
          flashPts.length >= 3 &&
          !techAsG36
        ) {
          flashFreePoly.call(img, dbuMm(p.x), dbuMm(p.y), flashPts, rotDeg, clear);
          return;
        }
        if (!clear) {
          if (allegroBake) {
            const xs = flashPts.map((q) => p.x + q.x * MM_TO_DBU);
            const ys = flashPts.map((q) => p.y + q.y * MM_TO_DBU);
            fillPolyPoints(img, xs, ys);
          } else {
            const allegroCcw = exportProfile.vendor === "allegro" && !padMirrored;
            const xs = mergedPts.map((q) =>
              allegroCcw ? p.x + q.x * cos - q.y * sin : p.x + q.x * cos + q.y * sin,
            );
            const ys = mergedPts.map((q) =>
              allegroCcw ? p.y + q.x * sin + q.y * cos : p.y - q.x * sin + q.y * cos,
            );
            fillPolyPoints(img, xs, ys);
          }
        }
        return;
      }
      const anchor = customAnchor || "rect";
      if (anchor === "circle" && Math.abs(p.w - p.h) < 1e-6) {
        img.addFlashCircle(dbuMm(p.x), dbuMm(p.y), dbuMm(p.w), clear);
      } else if (anchor === "circle") {
        if (!clear) {
          const poly = ellipsePoly(0, 0, p.w / 2, p.h / 2);
          const axs = poly.xs.map((v, i) => p.x + v * cos + poly.ys[i] * sin);
          const ays = poly.ys.map((v, i) => p.y - poly.xs[i] * sin + v * cos);
          fillPolyPoints(img, axs, ays);
        }
      } else {
        const { flash, swap } = orthogFlash(normAngle);
        const flashRect = (img as unknown as { addFlashRect?: Function })
          .addFlashRect;
        if (flash && typeof flashRect === "function") {
          const fw = swap ? p.h : p.w;
          const fh = swap ? p.w : p.h;
          flashRect.call(img, dbuMm(p.x), dbuMm(p.y), dbuMm(fw), dbuMm(fh), clear);
        } else if (!clear) {
          const poly = roundRectPoly(-p.w / 2, -p.h / 2, p.w, p.h, 0);
          const axs = poly.xs.map((v, i) => p.x + v * cos + poly.ys[i] * sin);
          const ays = poly.ys.map((v, i) => p.y - poly.xs[i] * sin + v * cos);
          fillPolyPoints(img, axs, ays);
        }
      }
      if (!clear) {
        const xs = customPts.map((q) => p.x + q.x * cos + q.y * sin);
        const ys = customPts.map((q) => p.y - q.x * sin + q.y * cos);
        fillPolyPoints(img, xs, ys);
      }
      return;
    }
    // ShapeSymbol / polygon：无 FreePoly 段表时仍用 outline→G36。
    if (p.outline) {
      if (!clear) {
        const closed = [...p.outline, p.outline[0]];
        fillPolyPoints(
          img,
          closed.map((pt) => pt.x),
          closed.map((pt) => pt.y),
        );
      }
      return;
    }
    if (p.shape === "circle" || p.shape === "round") {
      // KiCad FlashPadCircle 只用 GetSize().x，旧板 size 两轴不等仍是圆。
      img.addFlashCircle(dbuMm(p.x), dbuMm(p.y), dbuMm(p.w), clear);
      return;
    }
    // Altium SHAPE=OCTAGONAL：金标 AM octagon，切角 = 半宽/半高的一半（AD089 1.5748 → 0.3937）。
    if (p.shape === "octagon" || p.shape === "octagonal") {
      const hw = dbuMm(p.w) / 2;
      const hh = dbuMm(p.h || p.w) / 2;
      const ptsMm = [
        { x: -hw / 2, y: -hh },
        { x: hw / 2, y: -hh },
        { x: hw, y: -hh / 2 },
        { x: hw, y: hh / 2 },
        { x: hw / 2, y: hh },
        { x: -hw / 2, y: hh },
        { x: -hw, y: hh / 2 },
        { x: -hw, y: -hh / 2 },
      ];
      const flashFreePoly = (
        img as unknown as { addFlashFreePoly?: Function }
      ).addFlashFreePoly;
      let rotDeg = ((-normAngle % 360) + 360) % 360;
      if (Math.abs(rotDeg - 360) < 1e-9) rotDeg = 0;
      if (typeof flashFreePoly === "function") {
        flashFreePoly.call(img, dbuMm(p.x), dbuMm(p.y), ptsMm, rotDeg, clear);
        return;
      }
      if (!clear) {
        const rad = (normAngle * Math.PI) / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        fillPolyPoints(
          img,
          ptsMm.map((q) => p.x + q.x * MM_TO_DBU * cos + q.y * MM_TO_DBU * sin),
          ptsMm.map((q) => p.y - q.x * MM_TO_DBU * sin + q.y * MM_TO_DBU * cos),
        );
      }
      return;
    }
    let isOval = ["oval", "obround", "oblong"].includes(p.shape);
    const isRect =
      p.shape === "rect" || p.shape === "rectangle" || p.shape === "square";
    const isRoundRect =
      p.shape === "roundrect" || p.shape === "rounded_rectangle";
    const lid = Number(p.layer);
    const isMaskLayer = lid === 1000 || lid === 1001;
    // KiCad 对满圆角 roundrect（含 Paste/Cu）写 AMRoundRect（hy≈0），不用 Gerber O。
    // 曾把非 Mask 满圆角收成 O，023 TC2030 六个 0.783² pad 各多出 ~0.49 mm²。
    const { flash, swap } = orthogFlash(normAngle);
    const flashRect = (img as unknown as { addFlashRect?: Function })
      .addFlashRect;
    const flashObround = (img as unknown as { addFlashObround?: Function })
      .addFlashObround;
    const flashHorizOval = (img as unknown as { addFlashHorizOval?: Function })
      .addFlashHorizOval;
    const flashRoundRect = (img as unknown as { addFlashRoundRect?: Function })
      .addFlashRoundRect;
    const flashRotRect = (img as unknown as { addFlashRotRect?: Function })
      .addFlashRotRect;
    if (
      flash &&
      (isRect || isOval || isRoundRect) &&
      typeof flashRect === "function"
    ) {
      const fw = swap ? p.h : p.w;
      const fh = swap ? p.w : p.h;
      // 真 oval：KiCad 阻焊用 Gerber O；勿收成 hy≈0 RoundRect（hackrf F Mask ~0.34）。
      // 满圆角 roundrect 仍走 AMRoundRect（与 Pcbnew 一致）。
      if (isOval && typeof flashObround === "function") {
        flashObround.call(img, dbuMm(p.x), dbuMm(p.y), dbuMm(fw), dbuMm(fh), clear);
      } else if (
        isRoundRect &&
        maskAsPolyFlag &&
        isMaskLayer &&
        !clear &&
        Number(p.radius) > 0
      ) {
        // KiCad 在 solder_mask_min_width>0 时把阻焊开窗画成 G36 圆角多边形。
        // 大号 AMRoundRect 在比较器里整块不落墨（001 F Mask 约 1400 mm²）。
        let rr = Number(p.radius);
        if (copperRoundRect && copperRoundRect !== p) {
          const m =
            0.5 *
            (Math.min(p.w, p.h) -
              Math.min(copperRoundRect.w, copperRoundRect.h));
          if (m > 500) rr = Number(copperRoundRect.radius) + m;
        }
        const radCap = Math.min(rr, Math.min(fw, fh) / 2);
        const poly = roundRectPoly(-fw / 2, -fh / 2, fw, fh, radCap);
        fillRotatedPolyCcw(img, p.x, p.y, poly, cosPad, sinPad);
      } else if (isRoundRect && typeof flashRoundRect === "function") {
        // KiCad 负 paste margin 可将圆角收到 0，仍写 AMRoundRect（r=0），
        // 勿降级成 R（053 VQFN 热垫 4×1.48² ≈8.88 mm²）。
        // 正交 RoundRect：90°/270° 用 swap 消化横竖；残余角序 90→180、270→0
        //（054 BU norm=270 / J502 norm=90，对调则角碎边 ~0.12 mm²）。
        let rr = Math.max(0, Number(p.radius) || 0);
        if (
          !clear &&
          isMaskLayer &&
          copperRoundRect &&
          copperRoundRect !== p
        ) {
          const m =
            0.5 *
            (Math.min(p.w, p.h) -
              Math.min(copperRoundRect.w, copperRoundRect.h));
          if (m > 500) {
            rr = Number(copperRoundRect.radius) + m;
          }
        }
        flashRoundRect.call(
          img,
          dbuMm(p.x),
          dbuMm(p.y),
          dbuMm(fw),
          dbuMm(fh),
          dbuMm(rr),
          {
            // 残余角只对阻焊（054 rect+margin）成立；铜/锡膏 roundrect 仍 rot0。
            rotationDeg: isMaskLayer
              ? orthogRoundRectRotDeg(normAngle, swap)
              : exportProfile.vendor === "altium" && !swap
                ? altiumRoundRectRot(
                    img,
                    fw,
                    fh,
                    rr,
                    ((normAngle % 360) + 360) % 360,
                  )
                : 0,
            ...(exportProfile.vendor === "altium"
              ? { altiumRoundRect: true }
              : {}),
          },
          clear,
        );
      } else if (isRect) {
        flashRect.call(img, dbuMm(p.x), dbuMm(p.y), dbuMm(fw), dbuMm(fh), clear);
      } else if (!clear) {
        const radius = Math.min(p.w, p.h) / 2;
        const poly = roundRectPoly(-p.w / 2, -p.h / 2, p.w, p.h, radius);
        fillRotatedPolyCcw(img, p.x, p.y, poly, cos, sin);
      }
      return;
    }
    // FPT coordinates use the same CCW convention as the editor. KiCad
    // macros below use the board importer's clockwise convention.
    if (p.isFpt && !clear && (isRect || isOval || isRoundRect)) {
      const radius = isOval ? Math.min(p.w, p.h) / 2 : isRoundRect ? p.radius : 0;
      const poly = roundRectPoly(-p.w / 2, -p.h / 2, p.w, p.h, radius);
      fillRotatedPolyCcw(img, p.x, p.y, poly, cos, sin);
      return;
    }
    // 非正交：矩形→AMRotRect；圆角矩形→AMRoundRect（角点预旋转）
    // 与 FreePoly 相同：AM 旋转写入 [0,360)，避免比较器对负角偏 1px。
    let rotGerber = ((-normAngle % 360) + 360) % 360;
    if (Math.abs(rotGerber - 360) < 1e-9) rotGerber = 0;
    if (isRoundRect && maskAsPolyFlag && isMaskLayer && !clear && Number(p.radius) > 0) {
      // 与正交阻焊相同：G36，避免大号 AMRoundRect 被比较器丢掉。
      const radCap = Math.min(Number(p.radius), Math.min(p.w, p.h) / 2);
      const poly = roundRectPoly(-p.w / 2, -p.h / 2, p.w, p.h, radCap);
      fillRotatedPolyCcw(img, p.x, p.y, poly, cosPad, sinPad);
      return;
    }
    if (isRoundRect && typeof flashRoundRect === "function") {
      // Altium ROUNDEDRECTD：AM Rotation=焊盘角（与 ROTATEDRECTD / AMPARAMS 一致）；
      // KiCad RoundRect 仍用 Y 翻转 -angle。
      const rotRound =
        exportProfile.vendor === "altium"
          ? (((normAngle % 360) + 360) % 360 || 0)
          : rotGerber;
      flashRoundRect.call(
        img,
        dbuMm(p.x),
        dbuMm(p.y),
        dbuMm(p.w),
        dbuMm(p.h),
        dbuMm(Math.max(0, Number(p.radius) || 0)),
        {
          rotationDeg: rotRound === 360 ? 0 : rotRound,
          ...(exportProfile.vendor === "altium"
            ? { altiumRoundRect: true }
            : {}),
        },
        clear,
      );
      return;
    }
    if (isRect && typeof flashRotRect === "function") {
      if (exportProfile.vendor === "altium") {
        // Altium ROTATEDRECTD：AMPARAMS Rotation=焊盘角（CCW，AD046 315°）；
        // 勿用 KiCad Y 翻转的 -angle（曾把 315→45，角点与金标正交错位）。
        const rotAlt = ((normAngle % 360) + 360) % 360;
        flashRotRect.call(
          img,
          dbuMm(p.x),
          dbuMm(p.y),
          dbuMm(p.w),
          dbuMm(p.h),
          rotAlt === 360 ? 0 : rotAlt,
          { altiumRotRect: true },
          clear,
        );
      } else {
        // Allegro 金标 MACRO primitive 21 旋转=焊盘世界角（CCW）。
        // 14 J11 315° 金标 135°（矩形 180° 同形）；KiCad Y 翻转的 -angle 会写成 45°。
        const rotAllegro =
          exportProfile.vendor === "allegro"
            ? ((normAngle % 360) + 360) % 360
            : rotGerber;
        flashRotRect.call(
          img,
          dbuMm(p.x),
          dbuMm(p.y),
          dbuMm(p.w),
          dbuMm(p.h),
          rotAllegro === 360 ? 0 : rotAllegro,
          clear,
        );
      }
      return;
    }
    // 非正交长圆：KiCad %AMHorizOval；Altium 金标 %AMOVALD*（21+两端圆）。
    // 正交仍走上面的 Gerber O。Allegro isFpt 已在前面返回，不进这里。
    if (isOval && typeof flashHorizOval === "function") {
      const ow = p.w;
      const oh = p.h || p.w;
      const alongY = oh + 1e-9 >= ow;
      const stroke = alongY ? ow : oh;
      const half = Math.abs(oh - ow) / 2;
      if (exportProfile.vendor === "altium") {
        // Altium OVALD：primitive 21 旋转用数学角（Y 向上），长轴=焊盘角+90°
        //（瘦高盘 h>w；AD039 金标 45°→135°、135°→225°）。勿用 KiCad Y 翻转 rotPt。
        const majorDeg = alongY ? normAngle + 90 : normAngle;
        const mrad = (majorDeg * Math.PI) / 180;
        const ex = half * Math.cos(mrad);
        const ey = half * Math.sin(mrad);
        flashHorizOval.call(
          img,
          dbuMm(p.x),
          dbuMm(p.y),
          dbuMm(stroke),
          dbuMm(-ex),
          dbuMm(-ey),
          dbuMm(ex),
          dbuMm(ey),
          { altiumOval: true },
          clear,
        );
      } else {
        // 与 fillRotatedPolyCcw 相同：KiCad 正角在本坐标（Y 已翻转）下为顺时针。
        const rotPt = (lx: number, ly: number): [number, number] => [
          lx * cos + ly * sin,
          -lx * sin + ly * cos,
        ];
        const a = alongY ? rotPt(0, -half) : rotPt(-half, 0);
        const b = alongY ? rotPt(0, half) : rotPt(half, 0);
        flashHorizOval.call(
          img,
          dbuMm(p.x),
          dbuMm(p.y),
          dbuMm(stroke),
          dbuMm(a[0]),
          dbuMm(a[1]),
          dbuMm(b[0]),
          dbuMm(b[1]),
          clear,
        );
      }
      return;
    }
    if (!clear) {
      const radius = p.radius;
      const poly = roundRectPoly(-p.w / 2, -p.h / 2, p.w, p.h, radius);
      fillRotatedPolyCcw(img, p.x, p.y, poly, cos, sin);
    }
  };
  // Altium 导入 padstack 名以 ad_ 开头；AD 仍会画出 pad≤drill 的铜，不能按 KiCad 规则丢弃。
  const altiumPadstacks = new Set(
    proj
      .rows("padstack_def")
      .filter((r) => String(r.padstack_name || "").toLowerCase().startsWith("ad_"))
      .map((r) => String(r.id)),
  );
  // Pads6 无 APAD6 块 → 名含 `_ru0`：不按 Remove Unused 丢 mid（projectPin 的 def
  // 是 symbol_pin_def，无 padstack_name，必须用 padstack_def_id 查）。
  const keepUnusedMidPadstacks = new Set(
    proj
      .rows("padstack_def")
      .filter((r) => String(r.padstack_name || "").includes("_ru0"))
      .map((r) => String(r.id)),
  );
  // Allegro padstack 关闭 Suppress unconnected internal pads → usage_raw 正式字段。
  const allegroKeepUnusedInternal = new Set(
    proj
      .rows("padstack_def")
      .filter((r) => String(r.usage_raw || "") === "keep_unused_internal")
      .map((r) => String(r.id)),
  );
  // `_um01…`：Pad/Via REMOVEDPADS —— mid 几何可保留供铺铜开窗，暗闪按铜层序号跳过。
  // Via 禁止板级 `_ru1`/走线触及启发（AD046：正式字段与金标 C0.4 闪数逐层对齐）。
  const unusedMidByStack = new Map<string, boolean[]>();
  for (const r of proj.rows("padstack_def")) {
    const m = /_um([01]+)/.exec(String(r.padstack_name || ""));
    if (!m) continue;
    unusedMidByStack.set(
      String(r.id),
      [...m[1]!].map((c) => c === "1"),
    );
  }
  // 走线（供 via remove_unused 与 Altium unused-pad 共用）。
  // 存整段而非仅端点：近距掠过焊盘的走线（未落在孔心）金标仍视为已使用。
  const tracesByLayer = new Map<
    string,
    Array<{ x1: number; y1: number; x2: number; y2: number; net: string }>
  >();
  for (const row of proj.rows("trace_segment")) {
    const layer = normalizeCopperLayerId(row.layer_id);
    let list = tracesByLayer.get(layer);
    if (!list) {
      list = [];
      tracesByLayer.set(layer, list);
    }
    let net = String(row.net_id ?? "");
    // Altium lite hqpcbx 常把 netId 只写在 raw_geom_json。
    if (!net) {
      try {
        const j = JSON.parse(String(row.raw_geom_json || "{}")) as {
          netId?: string | number;
        };
        if (j.netId != null && String(j.netId) !== "") net = String(j.netId);
      } catch {
        /* ignore */
      }
    }
    list.push({
      x1: mm(cellNum(row, "x1_mm")),
      y1: mm(cellNum(row, "y1_mm")),
      x2: mm(cellNum(row, "x2_mm")),
      y2: mm(cellNum(row, "y2_mm")),
      net,
    });
  }
  /** Slotted thru pads keep mid on all inners (AD004 GND oval slot=1.2). */
  const slottedPadstacks = new Set(
    proj
      .rows("padstack_def")
      .filter((r) => {
        const name = String(r.padstack_name || "");
        // stackKey embeds `_s{slotLen}`；slot>0 → `_s` 后非 0.0000
        const m = /_s(\d+\.\d+)_/.exec(name);
        return m != null && Number(m[1]) > 1e-6;
      })
      .map((r) => String(r.id)),
  );
  // 底层有同网铺铜的网络：最后一内层仍留 mid（AD004 VBUSIN@In4；顶层铺铜不对称）。
  const botCopperKey =
    copperOrder.length >= 2 ? copperOrder[copperOrder.length - 1]! : "";
  const netsWithBotPour = new Set<string>();
  if (botCopperKey) {
    for (const row of proj.rows("copper_pour")) {
      if (normalizeCopperLayerId(row.layer_id) !== botCopperKey) continue;
      const net = String(row.net_id ?? "");
      if (net && net !== "0") netsWithBotPour.add(net);
    }
  }
  const lastInnerKey = (() => {
    const inners = copperOrder.filter((k) => k !== copperOrder[0] && k !== botCopperKey);
    return inners.length ? inners[inners.length - 1]! : "";
  })();
  const distPointToSeg2 = (
    x: number,
    y: number,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
  ): number => {
    const vx = x2 - x1;
    const vy = y2 - y1;
    const len2 = vx * vx + vy * vy;
    if (len2 < 1e-24) {
      const dx = x - x1;
      const dy = y - y1;
      return dx * dx + dy * dy;
    }
    let t = ((x - x1) * vx + (y - y1) * vy) / len2;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const px = x1 + t * vx;
    const py = y1 + t * vy;
    const dx = x - px;
    const dy = y - py;
    return dx * dx + dy * dy;
  };
  const layerHasTraceAt = (
    layer: string,
    x: number,
    y: number,
    padRadiusMm: number,
    netId?: string,
  ): boolean => {
    const list = tracesByLayer.get(layer);
    if (!list) return false;
    const lim2 = Math.max(padRadiusMm, 0.01) ** 2;
    const wantNet = netId != null && netId !== "" ? String(netId) : null;
    for (const s of list) {
      // 有网盘/孔只认同网走线。空名 NET 段不是任意网的连通（50 S1 空名 ETCH
      // 贴 VCCA_1V8 过孔，金标不闪该内层盘）。
      if (wantNet && s.net !== wantNet) continue;
      if (distPointToSeg2(x, y, s.x1, s.y1, s.x2, s.y2) <= lim2) return true;
    }
    return false;
  };
  /**
   * Suppress YES|DYNAMIC 连通判定（全部取自段表/padstack，无启发）：
   * 1) 同网走线接触；2) 同网 pour 岛铜（VOID 感知）；
   * 3) 同网热焊盘 relief：同网 pour 外环含盘心，且盘心所在孔跨度 ≤ padstack
   *    THERMAL OD（type4）或 AntiPad OD（type3）。Cadence ACTUAL 热孔常按 AntiPad
   *    开窗；仅认 type4 会在无 THERMAL 槽时把同网 Direct/Flash 误杀（30 L6）。
   *    大于 AntiPad/THERMAL 的孔是真实 VOID（未连通）。
   */
  const suppressConnected = (
    lid: number,
    layerKey: string,
    x: number,
    y: number,
    netId: string,
    stackId: string,
    padRadiusMm: number,
  ): boolean => {
    // 无网脚：本层走线触及仍算连通（14 net0 盘旁 GND 走线，金标内层仍闪）。
    // 不把任意铺铜当成连通，避免空网脚在平面上过闪。
    if (!netIdPresent(netId)) {
      return layerHasTraceAt(layerKey, x, y, padRadiusMm);
    }
    if (layerHasTraceAt(layerKey, x, y, padRadiusMm, netId)) return true;
    if (viaOnIslandCopper(lid, x, y, netId)) return true;
    const thermDbu = viaLayerThermals.get(stackId)?.get(layerKey) ?? 0;
    const antiDbu = viaLayerAntipads.get(stackId)?.get(layerKey) ?? 0;
    const reliefDbu = Math.max(thermDbu, antiDbu);
    if (!(reliefDbu > 0)) return false;
    const reliefMm = mm(reliefDbu);
    const want = String(netId).trim();
    const list = pourIslandsByLayer.get(lid);
    if (!list) return false;
    let inRelief = false;
    for (const pour of list) {
      if (pour.netId && pour.netId !== want) continue;
      let inside = false;
      for (const o of pour.outers) {
        if (x < o.minX || x > o.maxX || y < o.minY || y > o.maxY) continue;
        if (pointInOrOnRing(x, y, o.xs, o.ys)) {
          inside = true;
          break;
        }
      }
      if (!inside) continue;
      for (const h of pour.holes) {
        if (!holeContains(h, x, y)) continue;
        const span = Math.max(h.maxX - h.minX, h.maxY - h.minY);
        // 弦化误差容差 2%；超过 AntiPad/THERMAL 的孔是挖空区，不是热焊盘 relief。
        if (span <= reliefMm * 1.02 + 0.01) inRelief = true;
        else return false;
      }
    }
    return inRelief;
  };
  /**
   * 过孔连通只认同网走线或盘心落在同网岛铜上。
   * 紧凑 Antipad 孔不等于热焊盘：30 L6 (174.53,65.99) 金标只有 Clear、无辐条、无 Dark。
   */
  const viaSuppressConnected = (
    lid: number,
    layerKey: string,
    x: number,
    y: number,
    netId: string,
    padRadiusMm: number,
  ): boolean => {
    if (!netIdPresent(netId)) {
      return layerHasTraceAt(layerKey, x, y, padRadiusMm);
    }
    if (layerHasTraceAt(layerKey, x, y, padRadiusMm, netId)) return true;
    return viaOnIslandCopper(lid, x, y, netId);
  };
  const outerCopperKeys = new Set<string>();
  if (copperOrder.length >= 1) outerCopperKeys.add(copperOrder[0]!);
  if (copperOrder.length >= 2) {
    outerCopperKeys.add(copperOrder[copperOrder.length - 1]!);
  }
  /** Via/Pad `_um`：跳过已移除内层暗闪（正式 REMOVEDPADS，非走线启发）。 */
  const viaUnusedMidSkip = (padstackDefId: string, layerKey: string): boolean => {
    const umBits = unusedMidByStack.get(padstackDefId);
    if (!umBits) return false;
    if (!copperOrder.includes(layerKey) || outerCopperKeys.has(layerKey)) return false;
    const cidx = copperOrder.indexOf(layerKey);
    return cidx >= 0 && !!umBits[cidx];
  };
  const pourCopperKeys = new Set<string>();
  for (const row of proj.rows("copper_pour")) {
    pourCopperKeys.add(normalizeCopperLayerId(row.layer_id));
  }
  for (const row of proj.rows("component_pin")) {
    const {
      pads,
      hole,
      holeX,
      holeY,
      plated,
      def,
      owner,
      slot,
      slotW,
      slotH,
      slotRect,
      isKicad,
      drillAngle,
    } = pins.projectPin(row);
    if (owner && Number(owner.placed_flag) === 0) continue;
    // 同源 padstack 铜圆角：mask roundrect 半径应为 copper_r+margin。
    const copperRoundRect = pads.find(
      (c) =>
        (c.shape === "roundrect" || c.shape === "rounded_rectangle") &&
        copperOrder.includes(normalizeCopperLayerId(c.layer)) &&
        Number(c.radius) >= 0,
    );
    const fromAltium = altiumPadstacks.has(String(def?.padstack_def_id || ""));
    const copperPad = pads.find((c) =>
      copperOrder.includes(normalizeCopperLayerId(c.layer)),
    );
    const topCopperPad = pads.find(
      (c) => normalizeCopperLayerId(c.layer) === copperOrder[0],
    );
    const topCopperArea = topCopperPad
      ? Number(topCopperPad.w) * Number(topCopperPad.h)
      : 0;
    const pinXmm = mm(
      typeof holeX === "number" ? holeX : cellNum(row, "abs_x_mm"),
    );
    const pinYmm = mm(
      typeof holeY === "number" ? holeY : cellNum(row, "abs_y_mm"),
    );
    const pinNet = String(row.net_id ?? "");
    for (const p of pads) {
      // Zero-size / null Allegro pads (no conductor slot) must not plot.
      if (!(Number(p.w) > 0) || !(Number(p.h) > 0)) continue;
      // Plane layers: pour (+ clear antipad) runs first; dark pad flash after
      // restores the copper island only when pad net ∈ layer pour nets.
      // 焊盘外径≤钻孔：仅 NPTH/非镀通环形铜可跳过；PTH（如 084 RJ1 size=drill）
      // KiCad 仍 flash 铜盘。阻焊/锡膏开窗仍保留。
      const layerKey = normalizeCopperLayerId(p.layer);
      const padLid = Number(p.layer);
      // Altium Internal Plane 负片开窗：hole+2×PlaneClearance（圆）或 pad+2×clr（异形）。
      // PlaneConnect 连通模式：Direct 同网免开窗；Relief 同网发 4-spoke 热焊盘；
      // 异网 / NoConnect 整圆（异形）清铜。
      if (altiumNegPlaneIds.has(padLid) && fromAltium) {
        const holeMm = hole > 0 ? dbuMm(hole) : 0;
        const pw = mm(Number(p.w));
        const ph = mm(Number(p.h));
        // 金标负片开窗在孔心（AD058 孔 −83.2,50.2 / 铜 −83.0,50.0）；SMD 仍用盘心。
        const flashX =
          hole > 0
            ? pinXmm
            : Number.isFinite(Number(p.x))
              ? mm(Number(p.x))
              : pinXmm;
        const flashY =
          hole > 0
            ? pinYmm
            : Number.isFinite(Number(p.y))
              ? mm(Number(p.y))
              : pinYmm;
        const planeAng = hole > 0 ? drillAngle : Number(p.angle) || 0;
        // Scoped 平面规则：按对象求值 SCOPE1EXPRESSION（首条命中即生效；无命中回退板级）。
        // PadXSize_* 用真实分层盘径（Top/Mid1/Bottom），勿用平面层盘径近似（会误命中
        // 「顶/中/底三面同径」类规则，如 AD013 PlaneClearance_Via 16mil 9mil）。
        const layerSizeOf = (key: string | undefined): number | undefined => {
          if (!key) return undefined;
          const pd = pads.find((c) => normalizeCopperLayerId(c.layer) === key);
          return pd ? mm(Math.max(Number(pd.w), Number(pd.h))) : undefined;
        };
        const padCtx: PlaneObjCtx = {
          kind: "pad",
          netName: netNameById.get(String(pinNet || "")) || "",
          netClassNames: planeNetClasses(pinNet),
          holeMm,
          padMm: Math.max(pw, ph),
          padTopMm: layerSizeOf(copperOrder[0]),
          padMid1Mm: layerSizeOf(copperOrder[1]),
          padBotMm: layerSizeOf(copperOrder[copperOrder.length - 1]),
          plated: !!plated,
          refdes: String((owner as { refdes?: string } | undefined)?.refdes ?? ""),
          packageName: String(
            (owner as { package_name?: string } | undefined)?.package_name ?? "",
          ),
        };
        const connSel = selectPlaneConnect(altiumPlaneRules, padCtx);
        const mode = planeConnectMode(
          padLid,
          pinNet,
          "pad",
          connSel?.style,
          flashX,
          flashY,
        );
        if (mode === "skip") continue;
        const clr = selectPlaneClearance(altiumPlaneRules, padCtx) ?? planeClrForPad;
        if (!(clr > 1e-9)) continue;
        const reliefAir =
          connSel?.airgapMm && connSel.airgapMm > 1e-9
            ? connSel.airgapMm
            : altiumPlaneReliefPadAirgapMm;
        const reliefCond =
          connSel?.conductorMm && connSel.conductorMm > 1e-9
            ? connSel.conductorMm
            : altiumPlaneReliefPadConductorMm;
        const reliefEntries =
          connSel?.entries && connSel.entries >= 1
            ? Math.round(connSel.entries)
            : altiumPlaneReliefPadEntries;
        const img = ensure(padLid);
        // 槽孔正式尺寸（drill_geometry.slot_*）；平面开窗按槽而非铜盘（AD009 金标 O）。
        const slotWm =
          typeof slotW === "number" && slotW > 0 ? mm(slotW) : 0;
        const slotHm =
          typeof slotH === "number" && slotH > 0 ? mm(slotH) : 0;
        const hasSlot = slotWm > 1e-9 && slotHm > 1e-9;
        const ovalPad = Math.abs(pw - ph) > 0.05;
        if (
          mode === "thermal" &&
          reliefCond > 1e-9 &&
          reliefAir > 1e-9 &&
          !hasSlot &&
          holeMm > 1e-9
        ) {
          // 圆孔 Relief（含椭圆铜盘+圆孔，金标走 THD 非 THOVALD；AD074 4.8×4.5）。
          // OD=hole+2×(RELIEFEXPANSION+RELIEFAIRGAP)。无孔 SMD 不走 THD（走下方盘+2×clr R/C）。
          const reliefExp =
            connSel?.expansionMm && connSel.expansionMm > 1e-9
              ? connSel.expansionMm
              : altiumPlaneReliefPadExpansionMm;
          const outerDiam = holeMm + 2 * (reliefExp + reliefAir);
          if (!(outerDiam > 1e-9)) continue;
          emitPlaneThermal(
            img,
            flashX,
            flashY,
            outerDiam,
            reliefAir,
            reliefCond,
            reliefEntries,
          );
        } else if (
          mode === "thermal" &&
          reliefCond > 1e-9 &&
          reliefAir > 1e-9 &&
          hasSlot &&
          !slotRect
        ) {
          // 仅长圆槽 THOVALD：So=slot短+2×(RELIEFEXPANSION+RELIEFAIRGAP)
          // （AD013/019/022/074；非 PlaneClearance / 非铜盘 hub）。
          // 方/矩形孔金标平面为 R，不走 THOVALD。
          const reliefExp =
            connSel?.expansionMm && connSel.expansionMm > 1e-9
              ? connSel.expansionMm
              : altiumPlaneReliefPadExpansionMm;
          const len = Math.abs(slotWm - slotHm);
          const stroke =
            Math.min(slotWm, slotHm) + 2 * (reliefExp + reliefAir);
          const hubW = stroke;
          const hubH = stroke + len;
          if (!(hubW > 1e-9 && hubH > 1e-9)) continue;
          // THOVALD 宏 rot=0 时长轴沿 +X。slotH>slotW 表示存储槽已竖放
          //（AD013 HOLESIZE>HOLEWIDTH），须再转 90° 对齐金标竖槽。
          const slotThermalAng =
            planeAng + (slotHm > slotWm + 1e-9 ? 90 : 0);
          emitPlaneThermalOval(
            img,
            flashX,
            flashY,
            hubW,
            hubH,
            reliefAir,
            reliefCond,
            slotThermalAng,
          );
        } else if (holeMm > 1e-9 && !hasSlot) {
          img.addFlashCircle(flashX, flashY, holeMm + 2 * clr);
        } else if (hasSlot || (pw > 0 && ph > 0)) {
          // 异网/NoConnect：槽孔→slot+2×clr；否则铜盘+2×clr（SMD 矩形→金标 R）。
          const cw = (hasSlot ? slotWm : pw) + 2 * clr;
          const ch = (hasSlot ? slotHm : ph) + 2 * clr;
          const shape = String(p.shape || "").toLowerCase();
          const asOval =
            (hasSlot && !slotRect) || shape === "oval" || shape === "obround";
          emitPlaneClearFlash(img, flashX, flashY, cw, ch, planeAng, asOval);
        }
        continue;
      }
      if (planeLayerIds.has(padLid) && !planeAllowsDarkNet(padLid, pinNet)) {
        // 负片：开窗用 %LPD*% 暗闪（金标 pgp/GND D03 全暗）。不读 fill_options。
        // 正片异网：勿盲跳过——交下方 suppressConnected（走线/岛铜/AntiPad 热孔）；
        // 30 L6 异网 via/pin 可有 ETCH 无 pour。
        if (planeNegLayerIds.has(padLid)) {
          const stackId = String(def?.padstack_def_id || "");
          const clearMm = plotNegClearMm(
            stackId,
            String(padLid),
            padLid,
            pinNet,
            pinXmm,
            pinYmm,
            mm(Math.max(Number(p.w), Number(p.h))),
          );
          if (clearMm > 0) {
            ensure(padLid).addFlashCircle(pinXmm, pinYmm, clearMm, false);
          }
          continue;
        }
      }
      // Allegro 无网络通孔（安装孔 / NPTH）：金标按 padstack Regular 闪盘（42/33/41
      // 内层 Ø2.6–3.0 等），不得因「有铺铜内层」跳过暗闪。开窗仍由 pour VOID /
      // AntiPad CLEAR 负责；有 Regular 几何就闪，无则本就不会进入 pads。
      // （旧逻辑跳过导致 42/33/41 内层同面积 goldOnly≈126/210/161；03 铜残差与此无关。）
      // Altium `_um`：内层已标移除 → 跳过暗闪（留几何给铺铜开窗；AD024 安装孔）。
      {
        const umBits = unusedMidByStack.get(String(def?.padstack_def_id || ""));
        if (
          umBits &&
          copperOrder.includes(layerKey) &&
          !outerCopperKeys.has(layerKey)
        ) {
          const cidx = copperOrder.indexOf(layerKey);
          if (cidx >= 0 && umBits[cidx]) continue;
        }
      }
      // Altium Remove Unused Pad Shapes（padstack `_ru1`）：内层无同网走线近距触及 →
      // 跳过 mid flash。探测半径 max(焊盘半径+0.02, 3.0)——AD004 VPOS@In2 最近同网
      // 线 2.89mm；USB_D_N@In2 最近 7.9mm 仍省略。槽孔 `_s>0` 保留 mid。
      // 底层有同网铺铜 → 最后一内层保留（AD004 VBUSIN@In4）。`_ru0` 不省略。
      // mid 大于 top 不省略；盘≤孔（无环，AD003 30×30 盘/30 孔@In1）不省略。
      // 有环无网盘仍省略（AD004 J8 B8 0.65/0.4）。
      if (
        fromAltium &&
        hole > 0 &&
        Math.max(Number(p.w), Number(p.h)) > hole + 1000 &&
        copperOrder.includes(layerKey) &&
        !outerCopperKeys.has(layerKey) &&
        !(topCopperArea > 0 && Number(p.w) * Number(p.h) > topCopperArea + 1) &&
        !keepUnusedMidPadstacks.has(String(def?.padstack_def_id || "")) &&
        !slottedPadstacks.has(String(def?.padstack_def_id || ""))
      ) {
        const padR = mm(Math.max(Number(p.w), Number(p.h)) / 2);
        const reach = Math.max(padR + 0.02, 3.0);
        const touched = layerHasTraceAt(
          layerKey,
          pinXmm,
          pinYmm,
          reach,
          pinNet,
        );
        const keepForBotPour =
          Boolean(lastInnerKey) &&
          layerKey === lastInnerKey &&
          Boolean(pinNet) &&
          pinNet !== "0" &&
          netsWithBotPour.has(pinNet);
        if (!touched && !keepForBotPour) {
          continue;
        }
      }
      // The slot length is not a circular hole diameter. In particular, a
      // rectangular KiCad pad matching an oval slot still has copper corners.
      const rectOverSlot = isKicad && slot && (p.shape === "rect" || p.shape === "square");
      // KiCad PAD::FlashLayer：NPTH 铜层仅圆/长圆、零偏置、钻孔盖住焊盘时不闪。
      // 不用 hole+1000：0597 垫圈 7.540752>7.54 仍有铜环。矩形 NPTH 不走这条。
      if (
        fromKicad &&
        !plated &&
        hole > 0 &&
        copperOrder.includes(layerKey)
      ) {
        const shape = String(p.shape || "").toLowerCase();
        const noOff =
          Number(p.x) === Number(holeX) && Number(p.y) === Number(holeY);
        const circle = shape === "circle" || shape === "round";
        const oval =
          shape === "oval" || shape === "obround" || shape === "oblong";
        // PAD::IsOnCopperLayer：CIRCLE 看 size.x≤drill.x；OVAL 看 x、y 都≤drill（圆孔 drill=(d,d)）。
        if (
          noOff &&
          (circle || oval) &&
          !slot &&
          hole >= p.w &&
          hole >= (p.h || p.w)
        ) {
          continue;
        }
        // 圆焊盘配长圆钻孔（0348：1.8 圆 + 1.8×2.8 长圆孔）金标无铜：钻孔两向都盖住焊盘即不闪。
        if (
          noOff &&
          (oval || circle) &&
          slot &&
          Number(slotW) >= p.w &&
          Number(slotH) >= (p.h || p.w)
        ) {
          continue;
        }
      }
      // Altium：通孔不进锡膏（AD Paste Gerber ≈ SMD 数）；KiCad 由 pad.layers 决定，勿改。
      const lid = Number(p.layer);
      if (
        fromAltium &&
        hole > 0 &&
        (lid === PASTE_LAYER_TOP || lid === PASTE_LAYER_BOTTOM)
      ) {
        continue;
      }
      // 焊盘 layers 含 F/B.SilkS 时，同目录金标仍闪光该盘（42 块板 D03 数与
      // 声明丝印的焊盘数一致，含 subtractmaskfromsilk=true）。不要因为同侧
      // 还有 Mask 就丢掉这颗闪光。完整丝印∩阻焊裁剪不是「整盘不画」。
      // AD005 安装孔伴生 1mil 盘（width=height=0.0254）：金标铜层无 D03；
      // 误 flash 成 C0.0254 抬 In*.Cu 约 0.5mm²（8 孔×边条）。
      if (
        fromAltium &&
        copperOrder.includes(layerKey) &&
        mm(Math.max(Number(p.w), Number(p.h))) <= 0.0254 + 1e-6
      ) {
        continue;
      }
      // Plane dark：ACTUAL VOID 只负责开窗；焊盘/via 仍须 dark。
      // 勿因 compact VOID 含盘心而跳过 flash（热焊盘环孔会误杀盘铜；07 Suppress NO 正片）。
      // Cadence Suppress YES|DYNAMIC：仅当该层有 pour 岛时按连通抑制。
      // 无 pour 的内层（44 GND02/SIG03 金标仍闪满盘/via）不抑制——否则 183→12。
      // 有 pour 时必须抑制（24 L3），禁止整层放开。
      // 外层 pad 仍不走此门：外层无 pour 时连通判定过严会误杀金标仍闪的 SMD/通孔盘。
      // 注意：不可对全部通孔（hole>0）豁免抑制——14/24/48 会 liteOnly 过闪数百 mm²。
      if (
        viaSuppressLayerIds.has(padLid) &&
        copperOrder.includes(layerKey) &&
        !outerCopperKeys.has(layerKey) &&
        pourIslandsByLayer.has(padLid)
      ) {
        const padR = mm(Math.max(Number(p.w), Number(p.h)) / 2);
        const stackId = String(def?.padstack_def_id || "");
        // padstack 关闭抑制：未连通内层盘仍按 Regular 闪（14 PAD062 / 30 70RD50）。
        // DYNAMIC：无脚号机械孔金标内层仍闪 Regular（24 80C52D / 43 NPTH / 23 C100H65），
        // 含盘心落在 pour 外环内的 Dark+Clear。有脚号的板级安装孔（24 MTG125）金标只开窗。
        // YES 胶片同条件金标不闪 Regular（14 LYR2），故只在 pin_suppressed=2 放开。
        const dynamicMechKeep =
          dynamicSuppressLayerIds.has(padLid) &&
          Number(row.is_mechanical) === 1 &&
          !String(def?.pin_number || "").trim();
        if (!allegroKeepUnusedInternal.has(stackId) && !dynamicMechKeep) {
          const connected = suppressConnected(
            padLid,
            layerKey,
            pinXmm,
            pinYmm,
            pinNet,
            stackId,
            padR * 0.5,
          );
          if (!connected) continue;
        }
      }
      // 阻焊外扩已写在 pad_geometry（规则或手动，含手动 0）。
      // 导出不再加 0.065：AD002 手动 0 的开窗与铜同尺寸，金标也不外扩。
      let flash = p;
      // Altium 闪点：铜层始终裸 AU→mm（AD004 C26）。
      // 锡膏：方 squareDiv / 矩形 rectMul（AD003 F Paste）。
      // 阻焊：仅方盘 squareDiv（AD003 B Mask）；矩形盘保持裸坐标——rectMul 会把
      // 62.999996 拉成 …994 使 −sheet+format5 从 37.6 掉成 37.59999（AD004 J4 1px）。
      if (fromAltium && altiumSheet) {
        const square = Math.abs(Number(p.w) - Number(p.h)) <= 1000;
        const isMask =
          lid === MASK_LAYER_TOP || lid === MASK_LAYER_BOTTOM;
        const isPaste =
          lid === PASTE_LAYER_TOP || lid === PASTE_LAYER_BOTTOM;
        const sx = altiumSheet.x;
        const sy = altiumSheet.y;
        // 相对 sheet 量化：AU/~f32 噪声在 −sheet+format5 后成 ±1e-5 → 方盘 1px。
        // Mask / 铜均用 .5f，对齐金标 FSLAX45（AD035 方盘 .4f 把 65.00996 收成 65.0100 → F.Cu 1px 条）。
        const snapSheetRel = (xMm: number, yMm: number, dec: 4 | 5) => ({
          xMm: sx + Number((xMm - sx).toFixed(dec)),
          yMm: sy + Number((yMm - sy).toFixed(dec)),
        });
        // 闪点用盘心 p.x/y（含 PTH hole_offset）；孔心仍是 pinXmm/pinYmm。
        const flashXmm = Number.isFinite(Number(p.x)) ? mm(Number(p.x)) : pinXmm;
        const flashYmm = Number.isFinite(Number(p.y)) ? mm(Number(p.y)) : pinYmm;
        if (isPaste || (isMask && square)) {
          const q = quantizeFlashXyAltiumF32(
            flashXmm,
            flashYmm,
            sx,
            sy,
            square ? "squareDiv" : "rectMul",
          );
          const s = isPaste ? q : snapSheetRel(q.xMm, q.yMm, 5);
          flash = { ...p, x: s.xMm * MM_TO_DBU, y: s.yMm * MM_TO_DBU };
        } else if (isMask) {
          const s = snapSheetRel(flashXmm, flashYmm, 5);
          flash = { ...p, x: s.xMm * MM_TO_DBU, y: s.yMm * MM_TO_DBU };
        } else if (copperOrder.includes(layerKey)) {
          const s = snapSheetRel(flashXmm, flashYmm, 5);
          flash = { ...p, x: s.xMm * MM_TO_DBU, y: s.yMm * MM_TO_DBU };
        }
      }
      flashPadOntoImage(
        ensure(lid),
        flash,
        false,
        copperRoundRect,
        maskAsPoly,
      );
    }
    // Altium 负片平面：padstack mid=0 / 未写平面层 pad_geometry 时，与 via
    // flashLayers（平面层恒 true）同口径，仍按 hole+2×PlaneClearance / Relief
    // 开窗。否则 NPTH 安装孔等（仅 Top 铜、mid/bot=0）整层漏闪（AD063 C,4.9×4）。
    if (fromAltium && hole > 0 && altiumNegPlaneIds.size > 0) {
      const holeMm = dbuMm(hole);
      if (holeMm > 1e-9) {
        const planeCovered = new Set<number>();
        for (const p of pads) {
          const lid = Number(p.layer);
          if (
            altiumNegPlaneIds.has(lid) &&
            Number(p.w) > 0 &&
            Number(p.h) > 0
          ) {
            planeCovered.add(lid);
          }
        }
        const slotWm =
          typeof slotW === "number" && slotW > 0 ? mm(slotW) : 0;
        const slotHm =
          typeof slotH === "number" && slotH > 0 ? mm(slotH) : 0;
        const hasSlot = slotWm > 1e-9 && slotHm > 1e-9;
        const layerSizeOf = (key: string | undefined): number | undefined => {
          if (!key) return undefined;
          const pd = pads.find((c) => normalizeCopperLayerId(c.layer) === key);
          return pd ? mm(Math.max(Number(pd.w), Number(pd.h))) : undefined;
        };
        const padTopMm = layerSizeOf(copperOrder[0]);
        const padCtxBase: PlaneObjCtx = {
          kind: "pad",
          netName: netNameById.get(String(pinNet || "")) || "",
          netClassNames: planeNetClasses(pinNet),
          holeMm,
          padMm: padTopMm ?? holeMm,
          padTopMm,
          padMid1Mm: layerSizeOf(copperOrder[1]),
          padBotMm: layerSizeOf(copperOrder[copperOrder.length - 1]),
          plated: !!plated,
          refdes: String(
            (owner as { refdes?: string } | undefined)?.refdes ?? "",
          ),
          packageName: String(
            (owner as { package_name?: string } | undefined)?.package_name ??
              "",
          ),
        };
        for (const planeLid of altiumNegPlaneIds) {
          if (planeCovered.has(planeLid)) continue;
          const connSel = selectPlaneConnect(altiumPlaneRules, padCtxBase);
          const mode = planeConnectMode(
            planeLid,
            pinNet,
            "pad",
            connSel?.style,
            pinXmm,
            pinYmm,
          );
          if (mode === "skip") continue;
          const clr =
            selectPlaneClearance(altiumPlaneRules, padCtxBase) ??
            planeClrForPad;
          if (!(clr > 1e-9)) continue;
          const reliefAir =
            connSel?.airgapMm && connSel.airgapMm > 1e-9
              ? connSel.airgapMm
              : altiumPlaneReliefPadAirgapMm;
          const reliefCond =
            connSel?.conductorMm && connSel.conductorMm > 1e-9
              ? connSel.conductorMm
              : altiumPlaneReliefPadConductorMm;
          const reliefEntries =
            connSel?.entries && connSel.entries >= 1
              ? Math.round(connSel.entries)
              : altiumPlaneReliefPadEntries;
          const img = ensure(planeLid);
          if (
            mode === "thermal" &&
            reliefCond > 1e-9 &&
            reliefAir > 1e-9 &&
            !hasSlot
          ) {
            const reliefExp =
              connSel?.expansionMm && connSel.expansionMm > 1e-9
                ? connSel.expansionMm
                : altiumPlaneReliefPadExpansionMm;
            const outerDiam = holeMm + 2 * (reliefExp + reliefAir);
            if (!(outerDiam > 1e-9)) continue;
            emitPlaneThermal(
              img,
              pinXmm,
              pinYmm,
              outerDiam,
              reliefAir,
              reliefCond,
              reliefEntries,
            );
          } else if (
            mode === "thermal" &&
            reliefCond > 1e-9 &&
            reliefAir > 1e-9 &&
            hasSlot &&
            !slotRect
          ) {
            const reliefExp =
              connSel?.expansionMm && connSel.expansionMm > 1e-9
                ? connSel.expansionMm
                : altiumPlaneReliefPadExpansionMm;
            const len = Math.abs(slotWm - slotHm);
            const stroke =
              Math.min(slotWm, slotHm) + 2 * (reliefExp + reliefAir);
            const hubW = stroke;
            const hubH = stroke + len;
            if (!(hubW > 1e-9 && hubH > 1e-9)) continue;
            const slotThermalAng =
              drillAngle + (slotHm > slotWm + 1e-9 ? 90 : 0);
            emitPlaneThermalOval(
              img,
              pinXmm,
              pinYmm,
              hubW,
              hubH,
              reliefAir,
              reliefCond,
              slotThermalAng,
            );
          } else if (hasSlot) {
            const cw = slotWm + 2 * clr;
            const ch = slotHm + 2 * clr;
            emitPlaneClearFlash(
              img,
              pinXmm,
              pinYmm,
              cw,
              ch,
              drillAngle,
              !slotRect,
            );
          } else {
            img.addFlashCircle(pinXmm, pinYmm, holeMm + 2 * clr);
          }
        }
      }
    }
    if (hole > 0) {
      const span =
        def && footprintViaId(def)
          ? copperSpan(copperOrder, row.layer_from_id, row.layer_to_id)
          : copperOrder;
      const drillImg = drillForSpan(plated, span);
      const dcx = dbuMm(
        typeof holeX === "number" ? holeX : cellNum(row, "abs_x_mm"),
      );
      const dcy = dbuMm(
        typeof holeY === "number" ? holeY : cellNum(row, "abs_y_mm"),
      );
      // 槽孔：刀径=短边，沿长轴走 G85 槽（js-gerbv exportDrill 的 ON 线段）。
      // 此前一律按 max(slot) 圆孔钻，KiCad oval 2×1 被放大成 Ø2（钻孔-铜间距违规）。
      const dSlotW = typeof slotW === "number" && slotW > 0 ? mm(slotW) : 0;
      const dSlotH = typeof slotH === "number" && slotH > 0 ? mm(slotH) : 0;
      if (
        dSlotW > 1e-9 &&
        dSlotH > 1e-9 &&
        Math.abs(dSlotW - dSlotH) > 1e-6 &&
        !slotRect
      ) {
        const alongY = dSlotH > dSlotW;
        const tool = Math.min(dSlotW, dSlotH);
        const half = Math.abs(dSlotH - dSlotW) / 2;
        const majorRad =
          (((drillAngle || 0) + (alongY ? 90 : 0)) * Math.PI) / 180;
        const ex = half * Math.cos(majorRad);
        const ey = half * Math.sin(majorRad);
        drillImg.addLine(dcx - ex, dcy - ey, dcx + ex, dcy + ey, tool);
      } else {
        drillImg.addFlashCircle(dcx, dcy, dbuMm(hole));
      }
    }
  }

  // min_width 合并推迟到 area_figure 之后：F.Mask 上的 fp_rect/fp_poly
  //（如 SolderJumper 桥）须与焊盘开窗同一批 inflate/union/deflate（002）。

  tBench = benchMark("traces+pads", tBench);

  // —— vias ——
  const viaLayerPads = viaPadDiametersByLayer(proj);
  /** Allegro via padstack tech openings → Soldermask/Pastemask films. */
  const flashViaTechOpenings = (
    stackPads: Map<string, number> | undefined,
    xMm: number,
    yMm: number,
  ): void => {
    if (!stackPads) return;
    for (const techLid of [
      MASK_LAYER_TOP,
      MASK_LAYER_BOTTOM,
      PASTE_LAYER_TOP,
      PASTE_LAYER_BOTTOM,
    ]) {
      const dbu = stackPads.get(String(techLid));
      if (!(dbu != null && dbu > 0)) continue;
      ensure(techLid).addFlashCircle(xMm, yMm, mm(dbu));
    }
  };
  // KiCad remove_unused_layers：除端层/zone_layer_connections 外，走线端点落到过孔
  // 铜盘半径内的层仍保留铜环（固定 0.02mm 会漏掉端点略偏的连接）。
  for (const row of proj.rows("via")) {
    const x = mm(cellNum(row, "x_mm"));
    const y = mm(cellNum(row, "y_mm"));
    const viaNet = String(row.net_id ?? "");
    const minX = cellNum(row, "bbox_min_x");
    const minY = cellNum(row, "bbox_min_y");
    const maxX = cellNum(row, "bbox_max_x");
    const maxY = cellNum(row, "bbox_max_y");
    const dx = Math.abs(maxX - minX);
    const dy = Math.abs(maxY - minY);
    const outer = Math.max(
      0.2,
      mm(dx > 0 && dy > 0 ? Math.max(dx, dy) : 400000),
    );
    const hole =
      mm(pins.holes.get(row.padstackdef_id) || 0) ||
      Math.max(0.1, outer * 0.45);
    const viaPlated = pins.holePlated.get(row.padstackdef_id) ?? true;
    // 空 layer_from_id / layer_to_id = F.Cu（hqpcbx 省略整数 0）。
    // 单层跨度 from==to 保持本层，勿扩成通孔（08 SMD_TP_TOP 只在 TOP）。
    let fromStr = normalizeCopperLayerId(row.layer_from_id);
    let toStr = normalizeCopperLayerId(row.layer_to_id);
    if (copperOrder.length >= 2) {
      const fromOk = copperOrder.includes(fromStr);
      const toOk = copperOrder.includes(toStr);
      if (!fromOk || !toOk) {
        fromStr = copperOrder[0];
        toStr = copperOrder[copperOrder.length - 1];
      }
    }
    if (copperOrder.length >= 2) {
      const span = copperSpan(copperOrder, fromStr, toStr);
      const stackPads = viaLayerPads.get(row.padstackdef_id);
      // padstack 无该层铜环（KiCad remove_unused_layers）→ 不 flash，勿回退 bbox。
      // 但若该层有走线端点落在过孔上，KiCad 仍保留铜环，需补 flash。
      // Altium Internal Plane 负片：即使 padstack 该层铜环为 0（REMOVEDPADS /
      // mid=0），仍须开窗/热焊盘（金标 InP 对过孔发 THD/C；AD009/074）。
      // 正片信号层仍按 KiCad remove_unused：无铜环且无走线端点则跳过。
      const flashLayers =
        stackPads && stackPads.size > 0
          ? span.filter((layer) => {
              if (altiumNegPlaneIds.has(Number(layer))) return true;
              const d = stackPads.get(layer);
              if (d != null && d > 0) return true;
              // KiCad remove_unused_layers：只有同网走线接触才保留该层铜环。
              // 无网盘/孔（net 0/空）仍按任意走线接触算连通，与 suppressConnected
              // 同口径；有网过孔不得被异网/空网走线误保留（0999 In3-In6）。
              return netIdPresent(viaNet)
                ? layerHasTraceAt(layer, x, y, outer * 0.5, viaNet)
                : layerHasTraceAt(layer, x, y, outer * 0.5);
            })
          : span;
      // 走线补层用既有铜环直径（任一 padstack 层），否则 outer。
      let stackPadFallback = 0;
      if (stackPads) {
        for (const d of stackPads.values()) {
          if (d > stackPadFallback) stackPadFallback = d;
        }
      }
      for (const layer of flashLayers) {
        const lid = Number(layer);
        const layerPadDbu = stackPads?.get(layer);
        const layerOuter =
          layerPadDbu && layerPadDbu > 0
            ? mm(layerPadDbu)
            : stackPadFallback > 0
              ? mm(stackPadFallback)
              : outer;
        // Altium Internal Plane：开窗 = hole + 2×Via PlaneClearance；Direct 同网免开窗；
        // Relief 同网发 4-spoke 热焊盘；异网/NoConnect 整圆清铜。scoped 规则按对象求值。
        if (altiumNegPlaneIds.has(lid)) {
          const viaCtx: PlaneObjCtx = {
            kind: "via",
            netName: netNameById.get(String(viaNet || "")) || "",
            netClassNames: planeNetClasses(viaNet),
            holeMm: hole,
            padMm: layerOuter,
            // PadXSize_* 用真实分层盘径（Top/Mid1/Bottom），勿用平面层盘径近似
            //（AD013 PlaneClearance_Via 16mil 要求三面同径才命中）。
            padTopMm: stackPads?.get(copperOrder[0])
              ? mm(stackPads.get(copperOrder[0]))
              : undefined,
            padMid1Mm: stackPads?.get(copperOrder[1])
              ? mm(stackPads.get(copperOrder[1]))
              : undefined,
            padBotMm: stackPads?.get(copperOrder[copperOrder.length - 1])
              ? mm(stackPads.get(copperOrder[copperOrder.length - 1]))
              : undefined,
            plated: true,
            refdes: "",
            packageName: "",
          };
          const connSel = selectPlaneConnect(altiumPlaneRules, viaCtx);
          const viaCplRaw = /(?:^|[;,\s])altium_cpl=(\d+)/.exec(
            String(row.custom_attr_raw || ""),
          );
          const viaCpl = viaCplRaw ? Number(viaCplRaw[1]) : undefined;
          const vMode = planeConnectMode(
            lid,
            viaNet,
            "via",
            connSel?.style,
            x,
            y,
            viaCpl,
          );
          const clr = selectPlaneClearance(altiumPlaneRules, viaCtx) ?? planeClrForVia;
          if (vMode !== "skip" && clr > 1e-9 && hole > 0) {
            const reliefAir =
              connSel?.airgapMm && connSel.airgapMm > 1e-9
                ? connSel.airgapMm
                : altiumPlaneReliefViaAirgapMm;
            const reliefCond =
              connSel?.conductorMm && connSel.conductorMm > 1e-9
                ? connSel.conductorMm
                : altiumPlaneReliefViaConductorMm;
            const reliefEntries =
              connSel?.entries && connSel.entries >= 1
                ? Math.round(connSel.entries)
                : altiumPlaneReliefViaEntries;
            if (vMode === "thermal" && reliefCond > 1e-9 && reliefAir > 1e-9) {
              const reliefExp =
                connSel?.expansionMm && connSel.expansionMm > 1e-9
                  ? connSel.expansionMm
                  : altiumPlaneReliefViaExpansionMm;
              const outerDiam = hole + 2 * (reliefExp + reliefAir);
              emitPlaneThermal(
                ensure(lid),
                x,
                y,
                outerDiam,
                reliefAir,
                reliefCond,
                reliefEntries,
              );
            } else {
              ensure(lid).addFlashCircle(x, y, hole + 2 * clr);
            }
          }
          continue;
        }
        // Cadence "Suppress unconnected *internal* pads"：只抑 span 内层；
        // 起止层仍暗闪 Regular（30 L2 盲孔 0→1 / 1→2 异网 C0.457×433）。
        const viaEndpoint =
          normalizeCopperLayerId(layer) === fromStr ||
          normalizeCopperLayerId(layer) === toStr;
        // Plane: 同网 dark；异网正片内层跳过；起止层仍 Regular；负片暗闪开窗。
        if (planeLayerIds.has(lid)) {
          if (!planeAllowsDarkNet(lid, viaNet)) {
            if (planeNegLayerIds.has(lid)) {
              // PlotNeg：板级暗闪开窗（勿 pour 足迹门控；19 L6 goldOnly×121）。
              const clearDia = plotNegClearMm(
                String(row.padstackdef_id),
                layer,
                lid,
                viaNet,
                x,
                y,
                layerOuter,
              );
              if (clearDia > 0) ensure(lid).addFlashCircle(x, y, clearDia, false);
              continue;
            }
            // 正片异网：勿在此直接 continue。Cadence Suppress = 抑「未连通」盘；
            // 连通含同网走线（30 L6 V5_0D 有 ETCH 无 pour）。交下方 suppressConnected。
            // 起止层仍走 Regular（viaEndpoint 跳过 suppressConnected）。
          }
          // 正片 plane dark：VOID 开窗后仍 flash 盘（热焊盘盘心常落在 compact VOID 内）。
        } else if (skipViaInPourHole(lid, viaNet, x, y)) {
          // Antipad VOID 已挖空则不 dark 回填。
          continue;
        }
        // Suppress：Cadence「Suppress unconnected internal pads」只作用于内层。
        // 外层起止 via 金标仍闪（15 TOP 无网 VIA012_TENTED）。内层有 pour 才连通抑制。
        if (viaSuppressLayerIds.has(lid) && pourIslandsByLayer.has(lid)) {
          if (!outerCopper.has(lid) && !viaEndpoint) {
            const connected = viaSuppressConnected(
              lid,
              layer,
              x,
              y,
              viaNet,
              layerOuter * 0.5,
            );
            if (!connected) continue;
          }
        }
        if (
          fromAltiumVendor &&
          !planeLayerIds.has(lid) &&
          viaUnusedMidSkip(String(row.padstackdef_id), layer)
        ) {
          continue;
        }
        ensure(lid).addFlashCircle(
          x,
          y,
          layerOuter,
        );
      }
      // Allegro via soldermask/paste tech slots (padstack −1…−4 → 1000…1003).
      flashViaTechOpenings(stackPads, x, y);
      drillForSpan(viaPlated, span).addFlashCircle(x, y, hole);
    } else {
      const stackPads = viaLayerPads.get(row.padstackdef_id);
      for (const layer of copperSpan(copperOrder, fromStr, toStr)) {
        const lid = Number(layer);
        const layerPadDbu = stackPads?.get(layer);
        // 负片平面：无铜环也开窗（同 flashLayers 口径）。
        if (
          !altiumNegPlaneIds.has(lid) &&
          stackPads &&
          stackPads.size > 0 &&
          !(layerPadDbu && layerPadDbu > 0)
        ) {
          continue;
        }
        const layerOuter =
          layerPadDbu && layerPadDbu > 0 ? mm(layerPadDbu) : outer;
        if (altiumNegPlaneIds.has(lid)) {
          const viaCtx: PlaneObjCtx = {
            kind: "via",
            netName: netNameById.get(String(viaNet || "")) || "",
            netClassNames: planeNetClasses(viaNet),
            holeMm: hole,
            padMm: layerOuter,
            // PadXSize_* 用真实分层盘径（Top/Mid1/Bottom）。
            padTopMm: stackPads?.get(copperOrder[0])
              ? mm(stackPads.get(copperOrder[0]))
              : undefined,
            padMid1Mm: stackPads?.get(copperOrder[1])
              ? mm(stackPads.get(copperOrder[1]))
              : undefined,
            padBotMm: stackPads?.get(copperOrder[copperOrder.length - 1])
              ? mm(stackPads.get(copperOrder[copperOrder.length - 1]))
              : undefined,
            plated: true,
            refdes: "",
            packageName: "",
          };
          const connSel = selectPlaneConnect(altiumPlaneRules, viaCtx);
          const viaCplRaw = /(?:^|[;,\s])altium_cpl=(\d+)/.exec(
            String(row.custom_attr_raw || ""),
          );
          const viaCpl = viaCplRaw ? Number(viaCplRaw[1]) : undefined;
          const vMode = planeConnectMode(
            lid,
            viaNet,
            "via",
            connSel?.style,
            x,
            y,
            viaCpl,
          );
          const clr = selectPlaneClearance(altiumPlaneRules, viaCtx) ?? planeClrForVia;
          if (vMode !== "skip" && clr > 1e-9 && hole > 0) {
            const reliefAir =
              connSel?.airgapMm && connSel.airgapMm > 1e-9
                ? connSel.airgapMm
                : altiumPlaneReliefViaAirgapMm;
            const reliefCond =
              connSel?.conductorMm && connSel.conductorMm > 1e-9
                ? connSel.conductorMm
                : altiumPlaneReliefViaConductorMm;
            const reliefEntries =
              connSel?.entries && connSel.entries >= 1
                ? Math.round(connSel.entries)
                : altiumPlaneReliefViaEntries;
            if (vMode === "thermal" && reliefCond > 1e-9 && reliefAir > 1e-9) {
              const reliefExp =
                connSel?.expansionMm && connSel.expansionMm > 1e-9
                  ? connSel.expansionMm
                  : altiumPlaneReliefViaExpansionMm;
              const outerDiam = hole + 2 * (reliefExp + reliefAir);
              emitPlaneThermal(
                ensure(lid),
                x,
                y,
                outerDiam,
                reliefAir,
                reliefCond,
                reliefEntries,
              );
            } else {
              ensure(lid).addFlashCircle(x, y, hole + 2 * clr);
            }
          }
          continue;
        }
        const viaEndpoint =
          normalizeCopperLayerId(layer) === fromStr ||
          normalizeCopperLayerId(layer) === toStr;
        if (planeLayerIds.has(lid)) {
          if (!planeAllowsDarkNet(lid, viaNet)) {
            if (planeNegLayerIds.has(lid)) {
              // PlotNeg：板级暗闪开窗（勿 pour 足迹门控）。
              const clearDia = plotNegClearMm(
                String(row.padstackdef_id),
                layer,
                lid,
                viaNet,
                x,
                y,
                layerOuter,
              );
              if (clearDia > 0) ensure(lid).addFlashCircle(x, y, clearDia, false);
              continue;
            }
            // 正片异网：交 suppressConnected（走线/岛铜/AntiPad 热孔）；勿盲 continue。
          }
          // 正片 plane dark：勿因 compact VOID 跳过 flash。
        } else if (skipViaInPourHole(lid, viaNet, x, y)) {
          continue;
        }
        if (viaSuppressLayerIds.has(lid) && pourIslandsByLayer.has(lid)) {
          if (!outerCopper.has(lid) && !viaEndpoint) {
            const connected = viaSuppressConnected(
              lid,
              layer,
              x,
              y,
              viaNet,
              layerOuter * 0.5,
            );
            if (!connected) continue;
          }
        }
        if (
          fromAltiumVendor &&
          !planeLayerIds.has(lid) &&
          viaUnusedMidSkip(String(row.padstackdef_id), layer)
        ) {
          continue;
        }
        ensure(lid).addFlashCircle(
          x,
          y,
          layerOuter,
        );
      }
      flashViaTechOpenings(stackPads, x, y);
      drillForSpan(viaPlated).addFlashCircle(x, y, hole);
    }
    // KiCad 过孔阻焊开窗：导入写入 is_tented_*（板级 tenting / viasonmask + 单孔覆盖）。
    // 未盖油侧以 C=盘径+2×pad_to_mask_clearance 闪 F/B Mask（0601/0487）。
    if (fromKicad) {
      const rawTop = row.is_tented_top;
      const rawBot = row.is_tented_bottom;
      const explicitTent = (v: unknown): boolean | null => {
        if (v === undefined || v === null || String(v).trim() === "") return null;
        const n = Number(v);
        if (n === 0) return false;
        if (n === 1) return true;
        return null; // -1 等未指定 → 回落 viasOnMask
      };
      const et = explicitTent(rawTop);
      const eb = explicitTent(rawBot);
      const tentTop = et != null ? et : !kicadPlot.viasOnMask;
      const tentBot = eb != null ? eb : !kicadPlot.viasOnMask;
      if (!tentTop || !tentBot) {
        const clr = kicadPlot.hasPadToMaskClearance
          ? 2 * kicadPlot.padToMaskClearanceMm
          : 0;
        const viaStackPads = viaLayerPads.get(row.padstackdef_id);
        const topL = copperOrder[0];
        const botL = copperOrder[copperOrder.length - 1];
        if (!tentTop && fromStr === topL) {
          const d = viaStackPads?.get(topL);
          const diam = (d != null && d > 0 ? mm(d) : outer) + clr;
          if (maskAsPoly) {
            pushMaskStrokeCircle(
              MASK_LAYER_TOP,
              x * MM_TO_DBU,
              y * MM_TO_DBU,
              diam,
              diam,
            );
          } else {
            ensure(MASK_LAYER_TOP).addFlashCircle(x, y, diam);
          }
        }
        if (!tentBot && botL !== topL && toStr === botL) {
          const d = viaStackPads?.get(botL);
          const diam = (d != null && d > 0 ? mm(d) : outer) + clr;
          if (maskAsPoly) {
            pushMaskStrokeCircle(
              MASK_LAYER_BOTTOM,
              x * MM_TO_DBU,
              y * MM_TO_DBU,
              diam,
              diam,
            );
          } else {
            ensure(MASK_LAYER_BOTTOM).addFlashCircle(x, y, diam);
          }
        }
      }
    }
  }

  tBench = benchMark("vias", tBench);

  // Altium Internal Plane：板边 pullback 开窗（金标 NonConductor 笔宽 = 2×PULLBACKDISTANCE）。
  // 金标把板边写成 **plane 层 Track**（宽=2×pb）；上方 trace_segment 已描边。
  // 仅当该 plane 层没有任何 Track 时才用 board_outline 兜底，避免 AD057 等 1.016 双描（8 vs 金标 4）。
  if (altiumNegPlaneIds.size > 0 && altiumPlanePullbackMm > 1e-9) {
    const planesWithTracks = new Set<number>();
    for (const row of proj.rows("trace_segment")) {
      const lid = cellInt(row, "layer_id");
      if (altiumNegPlaneIds.has(lid)) planesWithTracks.add(lid);
    }
    const strokeW = 2 * altiumPlanePullbackMm;
    const outlineFigIds = new Set<string>();
    for (const row of proj.rows("area_figure")) {
      const id = String(row.id || "").trim();
      if (!id || id === "0") continue;
      // 表列 figure_name（非 name）
      if (String(row.figure_name || "") !== "board_outline") continue;
      outlineFigIds.add(id);
    }
    if (outlineFigIds.size > 0) {
      const contMeta = new Map<
        string,
        { type: number; segs: SegInput[] }
      >();
      for (const row of proj.rows("area_figure_contour")) {
        const figId = String(row.area_figure_id || "").trim();
        if (!outlineFigIds.has(figId)) continue;
        const cid = String(row.id || "").trim();
        if (!cid) continue;
        contMeta.set(cid, {
          type: cellInt(row, "contour_type"),
          segs: [],
        });
      }
      for (const row of proj.rows("area_figure_segment")) {
        const cid = String(row.contour_id || "").trim();
        const c = contMeta.get(cid);
        if (!c) continue;
        c.segs.push(
          segFromRow(row, "x1", "y1", "x2", "y2", "cx", "cy", "radius"),
        );
      }
      const outers: SegInput[][] = [];
      for (const c of contMeta.values()) {
        if (isHoleContour(c.type)) continue;
        if (c.segs.length < 1) continue;
        outers.push(c.segs);
      }
      for (const lid of altiumNegPlaneIds) {
        if (planesWithTracks.has(lid)) continue;
        const img = ensure(lid);
        for (const segs of outers) {
          strokeSegs(img, segs, strokeW, sampleOpts);
        }
      }
    }
  }

  // —— graphic_path：填充圆/多边形走 area_figure；此处一律描边（含闭合轮廓）——
  // source_shape_type=4 圆：按 diameter=min(w,h) parametric 两段半圆弧输出。
  // Altium（usage_raw 含 altium）：origin 是包围盒左下角，圆心 = origin + diam/2
  // （AD001 丝印圆 arc.cx/cy 与此一致；误用 origin 当圆心会整圈偏 -r，如 +5V 旁圆环）。
  // 勿把线宽抬到 ≥0.05：KiCad 填充 fp_poly 常带 width≈0.002 的“描边”，
  // 抬高后会在 area_figure 外包一圈假墨（jetson logo/OSHW F.Mask XOR）。
  const PATH_SHAPE_CIRCLE = 4;
    const pathMeta = new Map<
    string,
    {
      layer: number;
      width: number;
      shape: number;
      ox: number;
      oy: number;
      diam: number;
      closed: boolean;
      kicadProfile: boolean;
      usage: string;
    }
  >();
  for (const row of proj.rows("graphic_path")) {
    const id = String(row.id || "").trim();
    if (!id || id === "0") continue;
    const wStore = cellNum(row, "width_mm");
    const hStore = cellNum(row, "height_mm");
    const diamStore =
      wStore > 0 && hStore > 0
        ? Math.min(wStore, hStore)
        : Math.max(wStore, hStore);
    const layer = cellInt(row, "layer_id");
    const rawW = mm(cellNum(row, "line_width_mm", 100000));
    const shape = cellInt(row, "source_shape_type");
    const usage = String(row.usage_raw || "").toLowerCase();
    // Allegro ROUTE_KEEPOUT 常挂在导体 layer_id 上；ETCH 验收不能画成正铜。
    if (isCopperKeepoutPlot(layer, usage)) continue;
    // AD002：铜层 0.0254 整圆装饰弧金标不画（安装孔）。layer_id 空/0 都会落到顶铜。
    if (
      usage.includes("altium_arc") &&
      shape === PATH_SHAPE_CIRCLE &&
      diamStore > 0 &&
      rawW > 0 &&
      rawW <= 0.0254 + 1e-6 &&
      copperOrder.includes(String(layer))
    ) {
      continue;
    }
    let ox = cellNum(row, "origin_x_mm");
    let oy = cellNum(row, "origin_y_mm");
    // Altium Arc/Circle：Texts/Tracks 同源，origin=bbox 左下，非圆心。
    if (shape === PATH_SHAPE_CIRCLE && diamStore > 0 && usage.includes("altium")) {
      ox += diamStore / 2;
      oy += diamStore / 2;
    }
    pathMeta.set(id, {
      layer,
      width: defaultGraphicStrokeMm(layer, rawW),
      shape,
      ox,
      oy,
      diam: mm(diamStore),
      closed: cellInt(row, "is_closed") !== 0,
      kicadProfile: layer === 3000 && usage === "edge.cuts",
      usage,
    });
  }
  const pathSegs = new Map<string, (SegInput & { seq: number })[]>();
  for (const row of proj.rows("graphic_path_segment")) {
    const pid = String(row.graphic_path_id || "").trim();
    if (!pid || pid === "0") continue;
    if (!pathSegs.has(pid)) pathSegs.set(pid, []);
    const seg = segFromRow(
      row,
      "x1_mm",
      "y1_mm",
      "x2_mm",
      "y2_mm",
      "cx_mm",
      "cy_mm",
      "radius_mm"
    );
    pathSegs.get(pid)!.push({ ...seg, seq: cellInt(row, "seq_no") });
  }
  const strokeCirclePath = (
    img: GerbvImage,
    ox: number,
    oy: number,
    diamMm: number,
    widthMm: number,
    /** Altium 丝印点 r≪w：金标 C0.15 沿几何 R 描边；勿走 KiCad 自交收成 C0.085（AD005）。 */
    altiumStroke = false,
  ) => {
    if (!(diamMm > 0)) return;
    const wIn = Math.max(0.01, widthMm);
    // ox/oy 为 store DBU；diam/width 为 mm（与 pathMeta 一致）。
    const rGeomMm = diamMm * 0.5;
    // KiCad：当线宽 ≥ 直径（自交）时，按内径 0～外径 (R+W/2) 的中径圆环描边：
    //   rPath = outer/2，pen = outer；与 plot 的 G02+I 一致（jetson 丝印 0.05/0.15 → 0.0625/0.125）。
    // 否则中心线半径 = 几何 R，笔宽 = W。
    let rPathMm = rGeomMm;
    let wMm = wIn;
    if (wIn + 1e-9 >= 2 * rGeomMm && !altiumStroke) {
      const outerMm = rGeomMm + wIn * 0.5;
      rPathMm = outerMm * 0.5;
      wMm = outerMm;
    }
    const rDbu = rPathMm * MM_TO_DBU;
    // splitFullCircles（Gerber 参数）：两段 180°；否则单段 360°（Altium G03）。
    const addArc = (img as unknown as { addArc?: Function }).addArc;
    if (typeof addArc === "function" && rDbu > 1e-3) {
      const xR = ox + rDbu;
      const xL = ox - rDbu;
      if (splitFullCircles) {
        addArc.call(
          img,
          dbuMm(ox),
          dbuMm(oy),
          dbuMm(xR),
          dbuMm(oy),
          dbuMm(xL),
          dbuMm(oy),
          wMm,
          true,
        );
        addArc.call(
          img,
          dbuMm(ox),
          dbuMm(oy),
          dbuMm(xL),
          dbuMm(oy),
          dbuMm(xR),
          dbuMm(oy),
          wMm,
          true,
        );
      } else {
        addArc.call(
          img,
          dbuMm(ox),
          dbuMm(oy),
          dbuMm(xR),
          dbuMm(oy),
          dbuMm(xR),
          dbuMm(oy),
          wMm,
          false,
        );
      }
      return;
    }
    const poly = circlePoly(ox, oy, rDbu, sampleOpts.circleSegments);
    strokePoly(img, poly.xs, poly.ys, widthMm);
  };
  /** 金标 NCDRILL_FIGURE：MACRO11/10/12 = 环 + 工具号笔画，非空心 G03。 */
  const flashAllegroFabNc = (
    img: GerbvImage,
    ox: number,
    oy: number,
    diamMm: number,
    usage: string,
  ) => {
    const cx = dbuMm(ox);
    const cy = dbuMm(oy);
    // MH→MACRO10；工具 V→MACRO12；其余过孔→MACRO11。
    const prims: AllegroFabNcPrim[] = usage.includes("allegro_fab_ncdrill12")
      ? ALLEGRO_MACRO12_MM
      : diamMm >= 1.8
        ? ALLEGRO_MACRO10_MM
        : ALLEGRO_MACRO11_MM;
    for (const p of prims) {
      if (p.t === "C") {
        img.addFlashCircle(cx + p.x, cy + p.y, p.d);
      } else {
        img.addLine(cx + p.x1, cy + p.y1, cx + p.x2, cy + p.y2, p.w);
      }
    }
  };
  let hasProfileStrokes = false;
  for (const [pid, m] of pathMeta) {
    if (isUnplacedOwned(pins.owners, pid)) continue;
    // KiCad 填充 poly 仍描边（常见 width=0.01）；跳过会在 Mask logo 等处留下
    // 1px file1_only 细缝。仅跳过真正零宽占位。勿把缺省线宽抬到 ≥0.05。
    if (m.closed && !(m.width > 1e-9)) continue;
    if (m.shape === PATH_SHAPE_CIRCLE && m.diam > 0) {
      if (m.usage.includes("allegro_fab_ncdrill")) {
        flashAllegroFabNc(ensure(m.layer), m.ox, m.oy, m.diam, m.usage);
      } else if (
        maskAsPoly &&
        (m.layer === MASK_LAYER_TOP || m.layer === MASK_LAYER_BOTTOM)
      ) {
        // PlotSolderMaskLayer：未填充圆走 TransformShapeToPolygon 后并入 min_width。
        pushMaskStrokeCircle(m.layer, m.ox, m.oy, m.diam, m.width);
      } else {
        strokeCirclePath(
          ensure(m.layer),
          m.ox,
          m.oy,
          m.diam,
          m.width,
          // 仅 r≪w 丝印点跳过 KiCad 自交收笔；其它 Altium 整圆保持原口径（护 AD003）。
          m.usage.includes("altium") && m.width + 1e-9 >= 2 * m.diam,
        );
      }
      hasProfileStrokes ||= m.kicadProfile;
      continue;
    }
    const segs = pathSegs.get(pid);
    if (!segs || !segs.length) continue;
    segs.sort((a, b) => a.seq - b.seq);
    // Mask 填充 poly：KiCad 同轮廓 hairline 描边；在 2540DPI 下 width≈0.002 仍不够盖住
    // 与光栅器差 1px 的 file1_only 细缝，抬到 0.01（1px@2540）对齐边缘而不致假墨。
    let strokeW = m.width;
    if (m.closed && (m.layer === 1000 || m.layer === 1001) && strokeW > 0 && strokeW < 0.01) {
      strokeW = 0.01;
    }
    // 底阻焊闭合 AA 矩形描边：PlotRect 角序（V5；054）。顶阻焊勿改。
    const strokeSegList =
      m.closed && m.layer === 1001 ? plotRectOrderSegs(segs) : segs;
    if (
      maskAsPoly &&
      (m.layer === MASK_LAYER_TOP || m.layer === MASK_LAYER_BOTTOM)
    ) {
      // 填充矩形的描边由 area_figure 开窗承担；未填充闭合/开放笔画进合并。
      if (!(m.closed && strokeW > 0 && strokeW < 0.01)) {
        pushMaskStrokeSegs(m.layer, strokeSegList, strokeW, m.closed);
      }
    } else {
      strokeSegs(ensure(m.layer), strokeSegList, strokeW, sampleOpts);
    }
    hasProfileStrokes ||= m.kicadProfile;
  }

  // —— line_figure（同 graphic_path：描边）——
  const lineMeta = new Map<string, { layer: number; width: number }>();
  for (const row of proj.rows("line_figure")) {
    const id = String(row.id || "").trim();
    if (!id || id === "0") continue;
    const layer = cellInt(row, "layer_id");
    const rawW = mm(cellNum(row, "line_width_mm", 100000));
    lineMeta.set(id, {
      layer,
      width: defaultGraphicStrokeMm(layer, rawW),
    });
  }
  const lineSegs = new Map<string, (SegInput & { seq: number })[]>();
  for (const row of proj.rows("line_figure_segment")) {
    const fid = String(row.line_figure_id || "").trim();
    if (!fid || fid === "0") continue;
    if (!lineSegs.has(fid)) lineSegs.set(fid, []);
    const seg = segFromRow(
      row,
      "x1_mm",
      "y1_mm",
      "x2_mm",
      "y2_mm",
      "cx_mm",
      "cy_mm",
      "radius_mm"
    );
    lineSegs.get(fid)!.push({ ...seg, seq: cellInt(row, "seq_no") });
  }
  for (const [fid, segs] of lineSegs) {
    if (isUnplacedOwned(pins.owners, fid)) continue;
    const m = lineMeta.get(fid) || {
      layer: SILK_LAYER_TOP,
      width: 0.12,
    };
    if (!segs.length) continue;
    segs.sort((a, b) => a.seq - b.seq);
    if (
      maskAsPoly &&
      (m.layer === MASK_LAYER_TOP || m.layer === MASK_LAYER_BOTTOM)
    ) {
      pushMaskStrokeSegs(m.layer, segs, m.width, false);
    } else {
      strokeSegs(ensure(m.layer), segs, m.width, sampleOpts);
    }
  }

  tBench = benchMark("graphic_path+line", tBench);

  // —— area_figure：多轮廓（外环+孔），边=直线/弧/贝塞尔 ——
  type AreaFig = {
    figure_type: number;
    geometry_type: number;
    layer_id: number | null;
    ox: number;
    oy: number;
    width: number;
    height: number;
    diameter: number;
    corner_radius: number;
    sides: number;
    rotation: number;
    is_filled: boolean;
    name: string;
    usage: string;
    render_cache_font: string;
  };
  const areaFigs = new Map<string, AreaFig>();
  for (const row of proj.rows("area_figure")) {
    const fid = String(row.id || "").trim();
    if (!fid || fid === "0" || isUnplacedOwned(pins.owners, fid)) continue;
    const rawLid = String(row.layer_id ?? "").trim();
    const parsedLid = rawLid === "" ? null : Number(rawLid);
    let renderCacheFont = "";
    try {
      const meta = JSON.parse(String(row.raw_geom_json || "{}"));
      if (meta?.sourceRole === "text_render_cache") {
        renderCacheFont = String(meta.fontFace || "");
      }
    } catch {}
    areaFigs.set(fid, {
      figure_type: cellInt(row, "figure_type", -1),
      geometry_type: cellInt(row, "geometry_type"),
      layer_id:
        parsedLid !== null && Number.isFinite(parsedLid)
          ? Math.trunc(parsedLid)
          : null,
      ox: cellNum(row, "origin_x_mm"),
      oy: cellNum(row, "origin_y_mm"),
      width: cellNum(row, "width_mm"),
      height: cellNum(row, "height_mm"),
      diameter: cellNum(row, "diameter_mm"),
      corner_radius: cellNum(row, "corner_radius_mm"),
      sides: cellInt(row, "polygon_side_count"),
      rotation: Number(row.rotation_deg || 0) || 0,
      is_filled: cellInt(row, "is_filled") !== 0,
      name: String(row.figure_name || ""),
      usage: String(row.usage_raw || "").toLowerCase(),
      render_cache_font: renderCacheFont,
    });
  }

  type ContourMeta = {
    figId: string;
    type: number;
    seq: number;
    segs: (SegInput & { seq: number })[];
  };
  const contoursByFig = new Map<string, ContourMeta[]>();
  const contourIdToMeta = new Map<string, ContourMeta>();
  for (const row of proj.rows("area_figure_contour")) {
    const cid = String(row.id || "").trim();
    const figId = String(row.area_figure_id || "").trim();
    if (!cid || cid === "0" || !figId || figId === "0") continue;
    const metaC: ContourMeta = {
      figId,
      type: cellInt(row, "contour_type", 1),
      seq: cellInt(row, "seq_no"),
      segs: [],
    };
    contourIdToMeta.set(cid, metaC);
    if (!contoursByFig.has(figId)) contoursByFig.set(figId, []);
    contoursByFig.get(figId)!.push(metaC);
  }
  for (const row of proj.rows("area_figure_segment")) {
    const cid = String(row.contour_id || "").trim();
    if (!cid || cid === "0") continue;
    const metaC = contourIdToMeta.get(cid);
    if (!metaC) continue;
    const seg = segFromRow(row, "x1", "y1", "x2", "y2", "cx", "cy", "radius");
    metaC.segs.push({ ...seg, seq: cellInt(row, "seq_no") });
  }

  // graphic_path 圆（source_shape_type=4）在笔宽≥直径时已等价实心圆；同位置
  // area_figure 填充圆勿再画，否则几何直径与外径 XOR。
  // 笔宽<直径则为细环，须与内实心圆并存：
  // - 丝印/装配/放置（Allegro）
  // - Mask（0378 dome：stroke r=2.35 w=1.5 + fill Ø3.1；禁启发式猜尺寸）
  const RING_PLUS_DISK_LAYERS = new Set([
    MASK_LAYER_TOP,
    MASK_LAYER_BOTTOM,
    1004,
    1005,
    2002,
    2003,
    2004,
    2005,
    2006,
  ]);
  const circlePathKeys = new Set<string>();
  for (const [, m] of pathMeta) {
    if (!(m.shape === PATH_SHAPE_CIRCLE && m.diam > 0)) continue;
    if (RING_PLUS_DISK_LAYERS.has(m.layer) && m.width + 1e-9 < m.diam) continue;
    circlePathKeys.add(
      `${m.layer}:${Math.round(m.ox)}:${Math.round(m.oy)}`
    );
  }

  const emittedFigs = new Set<string>();
  // 带孔外环先画、再画岛：否则后画的 %LPC*% 孔会清掉已填充的丝印 Logo（AD001 region_13 孔 ⊃ region_11）。
  const areaFigOrder = [...areaFigs.entries()].sort(([idA, a], [idB, b]) => {
    const listA = contoursByFig.get(idA) || [];
    const listB = contoursByFig.get(idB) || [];
    const holesA = listA.some((c) => isHoleContour(c.type)) ? 1 : 0;
    const holesB = listB.some((c) => isHoleContour(c.type)) ? 1 : 0;
    if (holesA !== holesB) return holesB - holesA;
    const areaA = Math.abs(a.width / MM_TO_DBU) * Math.abs(a.height / MM_TO_DBU);
    const areaB = Math.abs(b.width / MM_TO_DBU) * Math.abs(b.height / MM_TO_DBU);
    return areaB - areaA;
  });
  // render_cache：face 仍可解析时画文件 cache。KiCad ResolveFont 后 GetRenderCache
  // 在缺字替换（Microdigital→Verdana）时重建字形，金标不含文件 cache 顶点（0586/0684）。
  for (const [figId, fig] of areaFigOrder) {
    // 缺字/替换的取舍在导入侧（appendTextRenderCache）完成：仍在库内的 cache 图形即金标真源。
    const lid =
      fig.layer_id === 3000 || fig.figure_type === 3
        ? 3000
        : fig.layer_id !== null
          ? fig.layer_id
          : 3000;
    // 负片平面：跳过正片 area_figure；但 Altium plane 层显式 Fill/Region
    //（altium_fill* / altium_plane_clear*）金标为 NonConductor G36/%ADD*R* 开窗
    //（AD012/074/079 Fill；AD013 Plane KIND=0/1 Region），须暗绘而非跳过。
    const planeClearanceFig =
      fig.name.startsWith("altium_fill") ||
      fig.name.startsWith("altium_plane_clear");
    const planeFillClearance =
      planeClearanceFig &&
      (altiumNegPlaneIds.has(lid) || planeNegLayerIds.has(lid));
    if (
      (altiumNegPlaneIds.has(lid) || planeNegLayerIds.has(lid)) &&
      !planeFillClearance
    ) {
      continue;
    }
    // figure_type=2 / usage keepout：禁铜障碍，不进入导体 Gerber 正片。
    if (isCopperKeepoutPlot(lid, fig.usage, fig.figure_type)) continue;
    // 历史 altium_silk_clear（r≈1 启发）已停写；残留图元仍按暗描边环处理，勿 LPC。
    if (
      (fig.name === "altium_silk_clear" || fig.usage === "altium_silk_clear") &&
      (lid === SILK_LAYER_TOP || lid === SILK_LAYER_BOTTOM) &&
      fig.diameter > 0
    ) {
      const imgClear = ensure(lid);
      const diamMm = fig.diameter / MM_TO_DBU;
      const strokeMm = fig.corner_radius > 0 ? fig.corner_radius / MM_TO_DBU : 0.1;
      strokeCirclePath(imgClear, fig.ox, fig.oy, diamMm, strokeMm);
      emittedFigs.add(figId);
      continue;
    }
    // 层 74 上的 altium_region_* 不是 Profile（AD002 矩形）。外框/挖槽另有名字。
    if (lid === 3000 && fig.name.startsWith("altium_region")) continue;
    const kicadProfile = lid === 3000 && fig.usage === "edge.cuts";
    // 有 Edge 源笔画时跳过拼装外框 BoardOutline；保留 fill yes 的 Edge 开槽（G36）。
    if (kicadProfile && hasProfileStrokes && !fig.is_filled) continue;
    const img = ensure(lid);
    let strokeOnly = !fig.is_filled || fig.figure_type === 3;
    let strokeMm = 0.1;
    // Altium Profile：外框细描边(0.0254) + 内部挖槽 G36 填充。V5/Lite 常把两者都标成
    // figure_type=3；按包围盒区分，避免整板填充 XOR 或挖槽只剩描边。
    if (kicadProfile) {
      // 拼装外框：有源笔画时已跳过；无源笔画时描边。开槽 fill → G36。
      strokeOnly = !fig.is_filled;
    } else if (lid === 3000) {
      if (fig.is_filled) {
        strokeOnly = false;
      } else {
        const areaMm =
          (Math.abs(fig.width) / MM_TO_DBU) * (Math.abs(fig.height) / MM_TO_DBU);
        // board_outline / figure_type=3 一律 0.0254 中心线。面积阈 5000 漏掉
        // AD002（68.6×53.3 mm²≈3658），整板被填成 G36。
        if (areaMm > 5000 || fig.figure_type === 3 || fig.name === "board_outline") {
          strokeOnly = true;
          strokeMm = 0.0254;
        } else {
          strokeOnly = false;
        }
      }
    }
    const list = (contoursByFig.get(figId) || []).slice().sort((a, b) => a.seq - b.seq);

    if (list.length) {
      const outers: SegInput[][] = [];
      const holes: SegInput[][] = [];
      for (const c of list) {
        const segs = c.segs.slice().sort((a, b) => a.seq - b.seq);
        if (!segs.length) continue;
        if (isHoleContour(c.type)) holes.push(segs);
        else outers.push(segs);
      }
      if (outers.length) {
        // A zone hole is only transparent within its zone. It must not clear
        // independent mask apertures or legends already plotted underneath.
        const kicadArtworkZone = /^kicad_(mask|silk)_zone$/.test(fig.name);
        // Altium 阻焊/丝印带孔 area_figure：金标用同轮廓挖空（非层全局 %LPC*%）。
        // LPC 会清掉先画的焊盘开窗（AD004 安装孔旁 Logo：中心 3.1 孔误清 4.1 flash → ~7.5）。
        // KiCad Mask zone 亦走 localHoles（cut-in/keyhole）；勿 LPC（0242 大假孔误清）。
        // 中等孔数 earcut 碎三角由 js-gerbv CUTIN_HOLE_LIMIT 抬高修复（0519）。
        // Altium 阻焊/丝印带孔 area_figure：金标用同轮廓挖空（非层全局 %LPC*%）。
        // LPC 会清掉先画的焊盘开窗（AD004 安装孔旁 Logo；pads 在 area_figure 之前）。
        // Mask/Silk 默认 cut-in（保先画焊盘 flash）。名含 `_lpc` 时走 %LPC*%
        //（AD071 无通孔盘 ShapeBased：cut-in 桥留左侧条带；金标清圆心无盘可 LPC）。
        const altiumArtworkLocalHole =
          holes.length > 0 &&
          !/_lpc(?:_|$)/.test(fig.name) &&
          (lid === SILK_LAYER_TOP ||
            lid === SILK_LAYER_BOTTOM ||
            lid === MASK_LAYER_TOP ||
            lid === MASK_LAYER_BOTTOM);
        // 外形挖槽 LPC：Altium Profile 切线弦；其余走 exportProfile 采样口径。
        const isMaskLayer =
          lid === MASK_LAYER_TOP || lid === MASK_LAYER_BOTTOM;
        const figLpc = {
          ...figureLpcOptsFromProfile(
            exportProfile,
            lid === 3000 && !kicadProfile && exportProfile.sample.lpcTangentChords,
          ),
          // Altium 图元：信 SA/EA·a1/a2 存盘 cw（可 >180°，AD070 铜内凹）。
          // 出口不再劣弧覆盖；圆角/扇区由导入正式扫角对齐（曾把优弧拧成外凸）。
          minorArcFix: false,
          // 阻焊键孔：金标 2.5°+5°k 半步弦；用负 chordMm 走 5° 角步（见 segsToLpcCmds）。
          ...(isMaskLayer ? { altiumArcChordMm: -1 } : {}),
          sample: sampleOpts,
        };
        // 无孔单环轴对齐矩形 → R 光圈 flash（AD003 丝印 Fill；AD004 铜/阻焊 Fill）。
        // 铜/Mask 仅限 altium_fill*：全层 flash 曾抬 AD001/AD002 XOR；J4 底层 Fill
        // 金标是 %ADD*R*（1.25×2.30 等），G36 外缘 1px → B.Cu/B Mask ~0.14/0.10。
        // Paste 层 Fill 亦 %ADD*R*（AD006 0.55×1.1 / 0.8×0.2）；旧「Paste 仍 G36」
        // 与金标 flash 差 1px 边条。
        // KiCad 丝印金标对 AA 矩形走 G36（非 R flash）；R 与 G36 1px 边带累加
        // 可超丝印阈值（085 B Silk 411 个 5 点 G36→R → sig≈1.21）。
        const silkAaRect =
          !fromKicad &&
          (lid === SILK_LAYER_TOP || lid === SILK_LAYER_BOTTOM);
        const altiumFillAaRect =
          fig.name.startsWith("altium_fill") &&
          ((lid >= 0 && lid < 1000) ||
            lid === MASK_LAYER_TOP ||
            lid === MASK_LAYER_BOTTOM ||
            lid === PASTE_LAYER_TOP ||
            lid === PASTE_LAYER_BOTTOM);
        if (
          !strokeOnly &&
          holes.length === 0 &&
          outers.length === 1 &&
          (silkAaRect || altiumFillAaRect) &&
          typeof (img as { addFlashRect?: Function }).addFlashRect === "function"
        ) {
          const rect = axisAlignedRectMmFromSegs(outers[0]);
          if (rect) {
            (img as { addFlashRect: Function }).addFlashRect(
              rect.cx,
              rect.cy,
              rect.w,
              rect.h,
              false,
            );
            emittedFigs.add(figId);
            continue;
          }
        }
        // min_width>0：无孔填充阻焊图元并入 maskOpenings（与焊盘同批合并）。
        // 有孔 zone 仍即时写出（Clipper1/Clipper2 整树并入均抬 XOR，见 NOTES）。
        // 无孔 Mask 图元（含 fp_rect/poly 与 zone）：Pcbnew GenerateLayerPoly 一律 Inflate。
        if (maskAsPoly && isMaskLayer && !strokeOnly && holes.length === 0) {
          const asArtwork = false;
          for (let i = 0; i < outers.length; i++) {
            const oi =
              lid === 1001 ? plotRectOrderSegs(outers[i]!) : outers[i]!;
            const poly = chainSegments(oi, sampleOpts);
            if (poly.xs.length < 3) continue;
            pushMaskOpening(
              lid,
              poly.xs.map((x, j) => ({
                X: Math.round(x),
                Y: Math.round(poly.ys[j]!),
              })),
              undefined,
              asArtwork,
            );
          }
          emittedFigs.add(figId);
          continue;
        }
        // 底阻焊填充 AA 矩形：PlotRect 角序（V5；054）。顶阻焊勿改。
        // AD005 board_outline：大圆角折线 → 单段 Arc（金标 G03）。
        const collapseOutline =
          strokeOnly &&
          lid === 3000 &&
          exportProfile.vendor === "altium" &&
          (fig.figure_type === 3 || fig.name === "board_outline");
        const outer0raw =
          !strokeOnly && lid === 1001
            ? plotRectOrderSegs(outers[0])
            : outers[0]!;
        const outer0 = collapseOutline
          ? collapseBoardOutlineFilletChords(outer0raw)
          : outer0raw;
        fillRegionWithHoleSegs(
          img,
          outer0,
          holes,
          strokeOnly,
          strokeMm,
          kicadArtworkZone || altiumArtworkLocalHole,
          figLpc,
        );
        for (let i = 1; i < outers.length; i++) {
          const oiRaw =
            !strokeOnly && lid === 1001
              ? plotRectOrderSegs(outers[i])
              : outers[i]!;
          const oi = collapseOutline
            ? collapseBoardOutlineFilletChords(oiRaw)
            : oiRaw;
          fillRegionWithHoleSegs(
            img,
            oi,
            [],
            strokeOnly,
            strokeMm,
            false,
            figLpc,
          );
        }
        // Internal Plane 负片：Edge 挖槽 G36 须同步清铜（金标 Plane≡Profile 挖槽）。
        // 挖槽外廓再按板级 PULLBACKDISTANCE 外扩：金标 bbox≈几何+2×pullback
        //（AD009 6.019→~7.05 / 4.084→~5.11）；与板边 NonConductor 笔宽 2×pullback 同源。
        // board_outline 外框仍只走 pullback 描边（勿填整板）。
        if (
          lid === 3000 &&
          !strokeOnly &&
          fig.name !== "board_outline" &&
          altiumNegPlaneIds.size > 0 &&
          fromAltiumVendor
        ) {
          const planeLpc = {
            ...figLpc,
            altiumProfile: true,
            lpcTangentChords: !!exportProfile.sample.lpcTangentChords,
          };
          // 金标 Plane 挖槽是 G36 开窗本身（AD076/AD009）；再按 2×pullback
          // 描 G36 外廓会把开窗向外扩一圈（AD076 InP 0.5mm 边条 ~7.1）。
          for (const planeLid of altiumNegPlaneIds) {
            const pimg = ensure(planeLid);
            fillRegionWithHoleSegs(
              pimg,
              outer0,
              holes,
              false,
              strokeMm,
              false,
              planeLpc,
            );
            for (let i = 1; i < outers.length; i++) {
              const oiRaw = outers[i]!;
              const oi = collapseOutline
                ? collapseBoardOutlineFilletChords(oiRaw)
                : oiRaw;
              fillRegionWithHoleSegs(
                pimg,
                oi,
                [],
                false,
                strokeMm,
                false,
                planeLpc,
              );
            }
          }
        }
        emittedFigs.add(figId);
        continue;
      }
    }

    // 无段：按 geometry_type 生成
    const gt = fig.geometry_type;
    let poly: Polyline | null = null;
    if (gt === 2 && fig.diameter > 0) {
      const key = `${lid}:${Math.round(fig.ox)}:${Math.round(fig.oy)}`;
      if (circlePathKeys.has(key)) {
        emittedFigs.add(figId);
        continue;
      }
      // 填充圆：KiCad 用中径圆弧（非 G36 多边形）；diameter 为外径。
      // Allegro F7 极性点与金标一致走 G36 实心圆（addCircle+endArea）。
      const diamMm = fig.diameter / MM_TO_DBU;
      if (diamMm > 0 && !strokeOnly) {
        // AD005 丝印实心点（altium_silk_dot）：金标 %ADD*C0.15*%D03；勿走 ring/弦化。
        if (fig.usage.includes("altium_silk_dot") && typeof img.addFlashCircle === "function") {
          img.addFlashCircle(dbuMm(fig.ox), dbuMm(fig.oy), diamMm, false);
          emittedFigs.add(figId);
          continue;
        }
        if (fig.usage.includes("allegro")) {
          // 金标 AST 角标 Ø3.3：G36 + 单段整圆 G03（`G03I…J…`，起终点同）；
          // 两段半圆弧在 2540DPI 边界多 file2（样板 03 NE ~0.63）。小 F7 点同路径。
          // 拒：折线圆；整跳角标圆（曾 AST→7.8 file1）。须搭配含 Cadence 行宽的 js-gerbv。
          const cx = dbuMm(fig.ox);
          const cy = dbuMm(fig.oy);
          const r = diamMm / 2;
          const createPolygon = (img as unknown as { createPolygon?: Function })
            .createPolygon;
          if (typeof createPolygon === "function" && r > 0) {
            const area = createPolygon.call(img, cx + r, cy);
            if (area && typeof area.addPolygonArc === "function") {
              area.addPolygonArc(cx, cy, cx + r, cy, false);
              if (typeof area.endArea === "function") area.endArea();
              emittedFigs.add(figId);
              continue;
            }
          }
        }
        // KiCad 金标填充圆：两段 180° G02，路径半径=外径/4、孔径=外径/2。
        // addCircleRing 固定 G03，半圆弧栅格与同目录 Gerber 不一致（0432 F Mask）。
        if (fromKicad) {
          const plotW = diamMm / 2;
          const rPath = plotW / 2;
          const rDbu = rPath * MM_TO_DBU;
          const addArc = (img as unknown as { addArc?: Function }).addArc;
          if (typeof addArc === "function" && rDbu > 1e-3) {
            const xR = fig.ox + rDbu;
            const xL = fig.ox - rDbu;
            addArc.call(
              img,
              dbuMm(fig.ox),
              dbuMm(fig.oy),
              dbuMm(xR),
              dbuMm(fig.oy),
              dbuMm(xL),
              dbuMm(fig.oy),
              plotW,
              true,
            );
            addArc.call(
              img,
              dbuMm(fig.ox),
              dbuMm(fig.oy),
              dbuMm(xL),
              dbuMm(fig.oy),
              dbuMm(xR),
              dbuMm(fig.oy),
              plotW,
              true,
            );
            emittedFigs.add(figId);
            continue;
          }
        }
        const ring = (img as unknown as { addCircleRing?: Function })
          .addCircleRing;
        if (typeof ring === "function") {
          ring.call(img, dbuMm(fig.ox), dbuMm(fig.oy), diamMm, diamMm);
          emittedFigs.add(figId);
          continue;
        }
        const plotW = diamMm / 2;
        const rPath = plotW / 2;
        const rDbu = rPath * MM_TO_DBU;
        const addArc = (img as unknown as { addArc?: Function }).addArc;
        if (typeof addArc === "function" && rDbu > 1e-3) {
          const xR = fig.ox + rDbu;
          addArc.call(
            img,
            dbuMm(fig.ox),
            dbuMm(fig.oy),
            dbuMm(xR),
            dbuMm(fig.oy),
            dbuMm(xR),
            dbuMm(fig.oy),
            plotW,
            false,
          );
          emittedFigs.add(figId);
          continue;
        }
      }
      poly = circlePoly(
        fig.ox,
        fig.oy,
        fig.diameter * 0.5,
        sampleOpts.circleSegments,
      );
    } else if (gt === 3 && fig.width && fig.height) {
      poly = roundRectPoly(
        fig.ox,
        fig.oy,
        fig.width,
        fig.height,
        fig.corner_radius,
        sampleOpts.roundRectArcSteps,
      );
    } else if ((gt === 4 || gt === 0) && fig.width && fig.height && !fig.sides) {
      // 椭圆（geometry_type=4 在部分字典）或矩形兜底
      if (fig.name.toLowerCase().includes("ellipse") || fig.diameter > 0) {
        poly = ellipsePoly(
          fig.ox + fig.width / 2,
          fig.oy + fig.height / 2,
          fig.width / 2,
          fig.height / 2,
          sampleOpts.circleSegments,
        );
      } else if (
        !strokeOnly &&
        (lid === SILK_LAYER_TOP || lid === SILK_LAYER_BOTTOM) &&
        typeof (img as { addFlashRect?: Function }).addFlashRect === "function"
      ) {
        // 与带段矩形同一口径：R flash，避免 G36 外缘（仅丝印 Fill）。
        (img as { addFlashRect: Function }).addFlashRect(
          dbuMm(fig.ox + fig.width / 2),
          dbuMm(fig.oy + fig.height / 2),
          dbuMm(fig.width),
          dbuMm(fig.height),
          false,
        );
        emittedFigs.add(figId);
        continue;
      } else {
        poly = rectPoly(fig.ox, fig.oy, fig.width, fig.height);
      }
    } else if ((gt === 5 || gt === 6 || fig.sides >= 3) && (fig.diameter > 0 || fig.width > 0)) {
      const r = fig.diameter > 0 ? fig.diameter * 0.5 : Math.max(fig.width, fig.height) * 0.5;
      poly = regularPolygon(
        fig.ox + (fig.width || 0) / 2,
        fig.oy + (fig.height || 0) / 2,
        r,
        fig.sides || 6,
        fig.rotation
      );
    } else if (fig.width && fig.height) {
      poly = rectPoly(fig.ox, fig.oy, fig.width, fig.height);
    }
    if (poly) {
      const isMaskLid =
        lid === MASK_LAYER_TOP || lid === MASK_LAYER_BOTTOM;
      if (maskAsPoly && isMaskLid && !strokeOnly && poly.xs.length >= 3) {
        pushMaskOpening(
          lid,
          poly.xs.map((x, j) => ({
            X: Math.round(x),
            Y: Math.round(poly.ys[j]!),
          })),
          undefined,
          false,
        );
      } else {
        fillRegionWithHoles(img, poly, [], strokeOnly);
      }
      emittedFigs.add(figId);
    }
  }

  // KiCad PlotSolderMaskLayer：焊盘 + Mask 图元开窗统一膨胀-合并-收缩后写出。
  // 保留环孔与孔内岛（fillRegionWithHoles）；勿只填外环（0830 QFN 中心 EP）。
  if (maskAsPoly && maskOpenings.size) {
    for (const [maskLid, openings] of maskOpenings) {
      const merged = mergeMaskOpenings(openings);
      const img = ensure(maskLid);
      for (const poly of merged) {
        if (poly.outer.length < 3) continue;
        fillRegionWithHoles(
          img,
          {
            xs: poly.outer.map((pt) => pt.X),
            ys: poly.outer.map((pt) => pt.Y),
          },
          poly.holes.map((h) => ({
            xs: h.map((pt) => pt.X),
            ys: h.map((pt) => pt.Y),
          })),
          false,
        );
      }
    }
  }

  tBench = benchMark("area_figure", tBench);

  // 禁止 graphic_object.geom_json / raw_geom_json 几何兜底（等于用金标旁路数据）。
  // 图形一律走 area_figure / graphic_path / line_figure 段表。

  // —— graphic_label → js-gerbv addText（ASCII=Hershey；中文等=TTF）——
  for (const row of proj.rows("graphic_label")) {
    const text = String(row.text || "");
    if (!text || isUnplacedOwned(pins.owners, String(row.id || "").trim())) continue;
    // Altium 工程参数特殊串：金标常按字面绘制（AD004 `.project_title`/`\n`.revision`）；
    // 转换期已把多枚空白分隔特殊串折成多行，此处不再跳过。
    let props: Record<string, unknown> | null = null;
    try {
      props = JSON.parse(String(row.properties_json || "{}"));
    } catch {}
    // 源有可用 render_cache：只画 cache。缺字被 KiCad 替换时 cache 作废，改走 addText。
    // 导入侧只在 cache 有效时置位（缺字替换 → false，金标机有字 → 保留 cache）。
    if (props?.kicadRenderCache === true) continue;
    const lid = cellInt(row, "layer_id", 1004);
    // Internal Plane TTF：金标暗绘 G36 NonConductor（AD013）；负片层上暗=开窗，勿 LPC 跳过。
    const img = ensure(lid);
    if (typeof img.addText !== "function") {
      throw new Error(
        "js-gerbv addText unavailable — upgrade @huaqiu/js-gerbv for silk text"
      );
    }
    const xMm = mm(cellNum(row, "origin_x_mm"));
    const yMm = mm(cellNum(row, "origin_y_mm"));
    // 缺省 0.4 仅兜底「字高未写入」；不可 Math.max(..., 0.4) 抬高真实小字
    // （004 B.Cu `UA-MK-II Δ` size 0.3 被抬到 0.4 → 竖向 XOR ~0.11）。
    const rawHeightMm = Math.max(
      mm(cellNum(row, "font_size_mm")),
      mm(cellNum(row, "text_height_mm")),
    );
    const heightMm = rawHeightMm > 0 ? rawHeightMm : 0.4;
    let strokeMm = mm(cellNum(row, "stroke_width_mm"));
    let charWidthMm = 0;
    /** KiCad justify mirror：导入常把镜像收成 +180° 且 is_mirrored=0，需还原真镜像 */
    let kicadMirror = false;
    try {
      if (props && Number(props.thicknessMm) > 0) {
        strokeMm = strokeMm > 0 ? strokeMm : Number(props.thicknessMm);
      }
      if (props && Number(props.charWidthMm) > 0) {
        charWidthMm = Number(props.charWidthMm);
      }
      if (props && props.kicadMirror === true) kicadMirror = true;
    } catch (_) {}
    // KiCad labels always carry thicknessMm+charWidthMm (or kicad* flags).
    // Altium: properties.source==="altium" or font_type set without KiCad props.
    // 勿把 font_family=StrokeSans 判成 KiCad（Altium Sans Serif 正式族名）→ AD001 Silk 崩。
    const isKicadLabel =
      !!props &&
      (props.kicadMirror === true ||
        props.kicadMultiline === true ||
        (Number(props.thicknessMm) > 0 && Number(props.charWidthMm) > 0));
    const fontTypeRaw = String(row.font_type || "").toLowerCase();
    const strokeFontRaw = String(row.stroke_font || "").toLowerCase();
    const profileStroke = String(exportProfile.font.defaultStrokeFont || "")
      .toLowerCase()
      .replace(/[\s_-]+/g, "");
    const labelStroke = strokeFontRaw.replace(/[\s_-]+/g, "");
    const stickName = (n: string) =>
      n === "allegro" || n === "allegrostick" || n === "stick" || n === "ansifont";
    // 标签 stroke_font 优先；空则用导出参数 defaultStrokeFont（Allegro 套=ansifont）。
    const isAllegroStick =
      stickName(labelStroke) || (!labelStroke && stickName(profileStroke));
    const isAltiumLabel =
      !isKicadLabel &&
      !isAllegroStick &&
      (props?.source === "altium" ||
        fontTypeRaw === "stroke" ||
        fontTypeRaw.includes("true") ||
        fontTypeRaw === "truetype");

    if (!(strokeMm > 0)) {
      strokeMm =
        heightMm *
        (exportProfile.font.strokeWidthOverHeight > 0
          ? exportProfile.font.strokeWidthOverHeight
          : isAltiumLabel
            ? 0.15
            : 0.12);
    }
    if (!(charWidthMm > 0)) charWidthMm = heightMm;
    // KiCad EDA_TEXT::GetEffectiveTextPenWidth → ClampTextPenSize(..., strict=false)：
    // maxPen = 0.25 * min(|size.x|, |size.y|)。字粗 pen 超过字号 1/4 时 Gerber 会夹紧
    // （如 size 1.524×1.016、thickness 0.3048 → 0.254），导出需同口径。
    // Altium 不夹：用 Texts6 笔宽原样，避免字重被压扁。
    if (!isAltiumLabel && !isAllegroStick) {
      const minGlyph = Math.min(Math.abs(heightMm), Math.abs(charWidthMm));
      if (minGlyph > 0) {
        const maxPen = 0.25 * minGlyph;
        if (strokeMm > maxPen) strokeMm = maxPen;
      }
    }

    const alignRaw = String(row.text_align || "left").toLowerCase();
    let align: "center" | "left" | "right" =
      alignRaw === "center" || alignRaw === "middle"
        ? "center"
        : alignRaw === "right"
          ? "right"
          : "left";
    // Altium justCode 中心：applyAltiumTextAnchor 已按框/字高平移锚点。
    // boxW=0 时再按字形居中会沿字向（旋转 90° 时的板 Y）偏半宽（AD002「14」）。
    const boxWForAlign = mm(cellNum(row, "box_width_mm"));
    if (
      isAltiumLabel &&
      align === "center" &&
      !(boxWForAlign > 1e-6)
    ) {
      align = "left";
    }

    const baseline = String(row.text_baseline || row.origin_type || "")
      .toLowerCase()
      .replace(/_/g, "");
    let valign: "baseline" | "bottom" | "center" | "top" = "baseline";
    if (baseline.includes("top")) valign = "top";
    else if (baseline.includes("bottom")) valign = "bottom";
    else if (baseline.includes("center") || baseline.includes("middle"))
      valign = "center";
    // KiCad 标签走 Newstroke+'?'；仅 Altium 因非 ASCII 自动 TTF。
    const wantTtf = textNeedsTtf(text, {
      isUseTtfonts: cellInt(row, "is_use_ttfonts", 0) !== 0,
      fontType: String(row.font_type || ""),
      fontFamily: String(row.font_family || ""),
      preferStroke: !isAltiumLabel,
    });
    // Altium Stroke 单行无框 bottom→baseline（避 Hershey descent 抬高）。
    // 有文本框时保持 bottom：金标路径相对锚点内缩 sw（AD003 CURRENT）。
    // 小框脚位（boxW≤2×H，AD004「1」/「4」）：金标贴存储点，勿当 CURRENT 大框内缩。
    // 串宽框（AD005 KC_*/MO：H≤1.2、boxH≲1.8H 且 boxW>2H）：金标 baseline；
    // AD006 Acty boxH/H≈1.88 → 放宽到 2.0H；误用 bottom 会短一截 sw。
    // 勿抬到大字号（AD003 CURRENT H=3 须 bottom+sw 内缩）。
    // TrueType 保持 bottom（opentype altium：单行=baseline；多行=末行单元格底）。
    const multiline = /\r?\n/.test(text);
    const boxWMmEarly = mm(cellNum(row, "box_width_mm"));
    const boxHMmEarly = mm(cellNum(row, "box_height_mm"));
    const hasTextBox = boxWMmEarly > 0 || boxHMmEarly > 0;
    const smallStrokePinBox =
      isAltiumLabel &&
      !wantTtf &&
      hasTextBox &&
      heightMm > 0 &&
      boxWMmEarly <= 2 * heightMm + 1e-6;
    const strokeStringExtentBox =
      isAltiumLabel &&
      !wantTtf &&
      hasTextBox &&
      heightMm > 0 &&
      heightMm <= 1.2 + 1e-6 &&
      boxHMmEarly > 0 &&
      boxHMmEarly <= 2.0 * heightMm + 1e-6 &&
      boxWMmEarly > 2 * heightMm + 1e-6;
    if (
      isAltiumLabel &&
      !wantTtf &&
      valign === "bottom" &&
      !multiline &&
      (!hasTextBox || smallStrokePinBox || strokeStringExtentBox)
    ) {
      valign = "baseline";
    }

    const gapMm = mm(cellNum(row, "line_gap"));
    // 行距缺省来自 exportProfile.font（Altium Stroke 1.68 / TTF 1.0 / KiCad 1.2）。
    // TTF 在 lineGap≈1 时 js-gerbv 再按 valign 分流 pitch。详见 Altium-PcbDoc §6。
    const lineGap =
      heightMm > 0 && gapMm > 0
        ? Math.max(0.8, gapMm / heightMm)
        : isAltiumLabel
          ? wantTtf
            ? exportProfile.font.ttfLineGap
            : exportProfile.font.strokeLineGap
          : exportProfile.font.ttfLineGap;
    const rawAngle = Number(row.rotation_deg) || 0;
    let angle = Number.isFinite(rawAngle)
      ? ((rawAngle % 360) + 360) % 360
      : 0;
    const flagMirrored = cellInt(row, "is_mirrored") !== 0;
    // 仅 properties 标记、未写 is_mirrored：角度里已含 +180，绘制前减掉并用 addMirroredText
    const mirrored = flagMirrored || kicadMirror;
    if (kicadMirror && !flagMirrored) {
      angle = ((angle - 180) % 360 + 360) % 360;
    }

    const boxHeightMm = mm(cellNum(row, "box_height_mm"));
    const boxWidthMm = mm(cellNum(row, "box_width_mm"));
    const textOpts: {
      height: number;
      charWidth: number;
      strokeWidth: number;
      align: "left" | "center" | "right";
      valign: "baseline" | "bottom" | "center" | "top";
      angle: number;
      lineGap: number;
      fontFile?: string;
      /** 字体族名（embedded 落盘路径无族名时供 Open Sans 门控） */
      fontFamily?: string;
      /** TTF is_bold：无 Bold 字重时 js-gerbv FreeType 合成粗体 */
      bold?: boolean;
      /** KiCad Newstroke 斜体（ITALIC_TILT）；Altium/TTF 不用 */
      italic?: boolean;
      /** project_font.weight；≥600 时勿再 Embolden（sha.ttf 无 Bold 文件名） */
      fontWeight?: number;
      /** 真粗体面（Arial Bold 等） */
      faceAlreadyBold?: boolean;
      inverted?: boolean;
      invertedRect?: boolean;
      mirrorX?: boolean;
      /** 镜像 Newstroke：字形 X 用 KiROUND（见 js-gerbv add-text） */
      roundGlyphXKi?: boolean;
      strokeFont?: string;
      /** Altium Stroke 等宽字盒（mm/字）；KiCad 不设 */
      fixedAdvance?: number;
      /** kicad=Newstroke fudge；altium=.Fnt；allegro=ansifont stick、无 fudge */
      layout?: "altium" | "kicad" | "allegro";
      /** Texts6 文本框高（mm）；Stroke 2 行过大框时行距改 2×H */
      boxHeight?: number;
      /** Texts6 文本框宽（mm）；TTF 阴文矩形用 */
      boxWidth?: number;
      /** 来自 GerberExportProfile.font → js-gerbv Altium TTF */
      altiumDeviceEm?: number;
      ttfMaxChordMm?: number;
      ttfMaxChordDeviceUnits?: number;
      ttfMaxFlatnessDeviceUnits?: number;
      ttfSnapDeviceGrid?: boolean;
      ttfUnhintedUseEmCell?: boolean;
      ttfUnhintedOutlineScale?: number;
      ttfUnhintedOutlineScaleX?: number;
      ttfUnhintedOutlineScaleY?: number;
      ttfHintedOutlineScale?: number;
      ttfHintedOutlineScaleX?: number;
      ttfHintedOutlineScaleY?: number;
      ttfUnhintedMaxChordDeviceUnits?: number;
      ttfOutlineEngine?: "auto" | "freetype" | "coretext" | "bitmap" | "opentype";
      useFreeTypeHinting?: boolean;
      ttfHoleFill?: "lpc" | "nolpc" | "evenodd";
      /**
       * Altium Stroke 大框注释内缩/填行距（AD003 CURRENT/Spy）。
       * 位号框勿开（AD001 误开→丝印/铜字整板 XOR）。
       */
      strokeBoxPad?: boolean;
    } = {
      height: heightMm,
      charWidth: charWidthMm,
      strokeWidth: strokeMm,
      align,
      valign,
      angle,
      lineGap,
      inverted:
        cellInt(row, "is_inverted") !== 0 ||
        cellInt(row, "is_inverted_rect") !== 0,
      invertedRect: cellInt(row, "is_inverted_rect") !== 0,
    };
    if (boxHeightMm > 0) textOpts.boxHeight = boxHeightMm;
    if (boxWidthMm > 0) textOpts.boxWidth = boxWidthMm;
    // Altium：全套 GDI/FT 参数。KiCad TTF：至少 holeFill=nolpc（金标无 LPC）+ 弦长。
    if (isAltiumLabel || wantTtf) {
      textOpts.ttfMaxChordMm = exportProfile.font.ttfMaxChordMm;
      textOpts.ttfOutlineEngine = exportProfile.font.ttfOutlineEngine;
      textOpts.ttfHoleFill = exportProfile.font.ttfHoleFill;
    }
    if (isAltiumLabel) {
      textOpts.altiumDeviceEm = exportProfile.font.altiumDeviceEm;
      textOpts.ttfMaxChordDeviceUnits =
        exportProfile.font.ttfMaxChordDeviceUnits;
      textOpts.ttfMaxFlatnessDeviceUnits =
        exportProfile.font.ttfMaxFlatnessDeviceUnits;
      textOpts.ttfSnapDeviceGrid = exportProfile.font.ttfSnapDeviceGrid;
      textOpts.ttfUnhintedUseEmCell = exportProfile.font.ttfUnhintedUseEmCell;
      textOpts.ttfUnhintedOutlineScale =
        exportProfile.font.ttfUnhintedOutlineScale;
      textOpts.ttfUnhintedOutlineScaleX =
        exportProfile.font.ttfUnhintedOutlineScaleX;
      textOpts.ttfUnhintedOutlineScaleY =
        exportProfile.font.ttfUnhintedOutlineScaleY;
      textOpts.ttfHintedOutlineScale =
        exportProfile.font.ttfHintedOutlineScale;
      textOpts.ttfHintedOutlineScaleX =
        exportProfile.font.ttfHintedOutlineScaleX;
      textOpts.ttfHintedOutlineScaleY =
        exportProfile.font.ttfHintedOutlineScaleY;
      textOpts.ttfUnhintedMaxChordDeviceUnits =
        exportProfile.font.ttfUnhintedMaxChordDeviceUnits;
      textOpts.useFreeTypeHinting = exportProfile.font.useFreeTypeHinting;
    }

    if (wantTtf) {
      const family = String(row.font_family || "");
      const bold = cellInt(row, "is_bold") !== 0;
      const italic = cellInt(row, "is_italic") !== 0;
      // 1) project_font.data_blob（Altium EmbeddedFonts / 工程导入）
      // 2) 精确族名/路径（禁止 MiSTer 等回退到 Arial Unicode）
      // 3) 导出参数 defaultTtfPath / defaultTtfFamily
      // 4) 默认 CJK（仅非 Altium）
      // project_font 优先（已按 weight/italic 精确匹配，不会返回误挂的 Regular）；
      // 缺失时再查磁盘/系统精确样式面（AD008 ascii/V5 Consolas Bold Italic）。
      let fontFile =
        resolveProjectFontFile(proj, {
          fontId: cellInt(row, "font_id"),
          family,
          bold,
          italic,
        }) ||
        null;
      // KiCad FindFont：fontconfig 文件优先于文件名 stem（缺族跟替换面，含 Black→Bold）。
      if (!fontFile && !isAltiumLabel) {
        const plot = resolveKicadPlotFont(family, { bold, italic });
        fontFile = plot.file;
      }
      if (!fontFile && family && (bold || italic)) {
        fontFile = resolveExactFontFile(family, { bold, italic });
      }
      // EmbeddedFonts 常只嵌 Regular（weight=400），Texts6 另标 is_bold。
      // 若系统/字体目录有真 Bold 面则优先（AD004 Arial Bold 标题）；否则仍走
      // Regular+FreeType Embolden（AD003 Open Sans）。
      if (fontFile && bold && family) {
        const fid = cellInt(row, "font_id");
        const pf =
          fid > 0
            ? proj
                .rows("project_font")
                .find((r) => Math.trunc(Number(r.id) || 0) === fid)
            : undefined;
        const weight = pf ? Number(pf.weight) || 400 : 400;
        const disp = pf
          ? String(pf.display_name || pf.family_name || "").toLowerCase()
          : "";
        const embeddedBold =
          weight >= 600 ||
          /bold|black|heavy|extrabold|demibold|semibold/.test(disp);
        // Open Sans 即使有 Bold.ttf 也必须走 Regular+FT Embolden（AD003
        // ÷54×0.980 nudge 锁定）；误用 Bold 面 → F Silk ~31。
        // Arial：HQPCB_FONT_DIR / 系统真 Bold 优于 embedded sha（AD004 标题；
        // AD006 B Silk「ONLY SET ONE!」sha 轮廓 1px 边）。
        if (!/^open\s*sans$/i.test(family.trim())) {
          if (!embeddedBold || /^arial$/i.test(family.trim())) {
            const exactBold = resolveExactFontFile(family, {
              bold: true,
              italic,
            });
            if (exactBold) fontFile = exactBold;
          }
        }
      }
      if (!fontFile) {
        fontFile = resolveExactFontFile(family, { bold, italic });
      }
      // 无样式面时再退 Regular（FT Embolden / italic tilt）。
      if (!fontFile && (bold || italic)) {
        fontFile = resolveExactFontFile(family) || resolveProjectFontFile(proj, {
          fontId: cellInt(row, "font_id"),
          family,
          bold: false,
          italic: false,
        });
      }
      if (!fontFile && exportProfile.font.defaultTtfPath) {
        fontFile = exportProfile.font.defaultTtfPath;
      }
      if (!fontFile && exportProfile.font.defaultTtfFamily) {
        fontFile = resolveFontFile(exportProfile.font.defaultTtfFamily, {
          bold,
          italic,
        });
      }
      if (!fontFile && !isAltiumLabel) {
        fontFile = resolveFontFile(family, { bold, italic });
      }
      if (!fontFile) {
        throw new Error(
          "png/gerber: Chinese/TTF text needs a TTF/OTF font. " +
            "Embed via project_font / EmbeddedFonts, set overrides.font.defaultTtfPath, " +
            `or HQPCB_FONT (family=${family || "?"}).`
        );
      }
      textOpts.fontFile = fontFile;
      if (family) textOpts.fontFamily = family;
      if (bold) textOpts.bold = true;
      if (italic) textOpts.italic = true;
      // embedded 落盘 sha.ttf：把 project_font.weight 传给 js-gerbv，避免真 Bold 再 Embolden。
      // 若实际选用的是磁盘样式面（路径含 Bold），亦标 faceAlreadyBold。
      {
        const fid = cellInt(row, "font_id");
        const pf =
          fid > 0
            ? proj
                .rows("project_font")
                .find((r) => Math.trunc(Number(r.id) || 0) === fid)
            : undefined;
        const weight = pf ? Number(pf.weight) || 0 : 0;
        const disp = pf ? String(pf.display_name || '').toLowerCase() : '';
        const fileBase = String(fontFile || "")
          .toLowerCase()
          .split(/[/\\]/)
          .pop() || "";
        if (weight > 0) textOpts.fontWeight = weight;
        if (
          weight >= 600 ||
          /bold|black|heavy|extrabold|demibold|semibold/.test(disp) ||
          /bold|black|heavy/.test(fileBase)
        ) {
          textOpts.faceAlreadyBold = true;
        }
      }
      if (isAltiumLabel) textOpts.layout = "altium";
    } else if (isAllegroStick) {
      // Cadence ansifont：字形 X = FontDef CharWidth；光标 = CharWidth + CharacterSpace
      //（KiCad FontDef_X08；样板 03 块1=25+4、块45≈字高；旧 28/25 是对字距的近似）。
      textOpts.strokeFont = "allegro";
      textOpts.layout = "allegro";
      textOpts.charWidth = charWidthMm > 0 ? charWidthMm : heightMm;
      const fixedAdv =
        props && Number(props.fixedAdvanceMm) > 0
          ? Number(props.fixedAdvanceMm)
          : charWidthMm > 0
            ? charWidthMm
            : heightMm;
      textOpts.fixedAdvance = fixedAdv;
      if (valign === "bottom") valign = "baseline";
      textOpts.valign = valign;
    } else if (isAltiumLabel) {
      // Altium Stroke* → 内置 .Fnt 字形/比例字距（js-gerbv altium-stroke-fonts.json）；
      // 禁止扫参 fixedAdvance。KiCad 仍走 Newstroke。
      const altiumDefault =
        profileStroke === "default" ||
        profileStroke === "sans" ||
        profileStroke === "serif"
          ? exportProfile.font.defaultStrokeFont
          : "";
      const sf = String(
        row.stroke_font || altiumDefault || row.font_family || "",
      ).toLowerCase();
      textOpts.strokeFont =
        sf.includes("serif") && !sf.includes("sans")
          ? "serif"
          : sf.includes("sans")
            ? "sans"
            : "default";
      textOpts.layout = "altium";
      textOpts.charWidth = heightMm;
    }

    if (isKicadLabel && cellInt(row, "is_italic") !== 0 && !wantTtf) {
      textOpts.italic = true;
    }

    // Altium Stroke 多行填距（Spy/FPGA）。单行框字 (sw,sw) 已在导入侧按
    // isFrame/MULTILINE 写入 origin（AD003 CURRENT / AD058 BaseMod）；此处再
    // strokeBoxPad 会叠缩一笔宽。多行排除 oversized（AD001 Digital Audio）。
    if (
      isAltiumLabel &&
      !wantTtf &&
      hasTextBox &&
      cellInt(row, "is_designator") === 0
    ) {
      const lineParts = text.split(/\r?\n/);
      while (lineParts.length > 1 && lineParts[lineParts.length - 1] === "") {
        lineParts.pop();
      }
      const nLines = Math.max(1, lineParts.length);
      const oversized =
        multiline && boxHeightMm >= 2 * nLines * heightMm - 1e-6;
      const thickMulti =
        multiline &&
        !oversized &&
        strokeMm >= 0.25 - 1e-6 &&
        boxHeightMm >= 2.5 * heightMm - 1e-6;
      if (thickMulti) textOpts.strokeBoxPad = true;
    }

    if (mirrored && textOpts.inverted) {
      // 阴文须先 mirrorX 再算 knockout AABB（mirror(AABB)≠AABB(mirror)）；
      // addMirroredText 后镜像会让镂空与 KiCad 错位（jetson B Silk 显著差）。
      img.addText(xMm, yMm, text, { ...textOpts, mirrorX: true });
    } else if (mirrored) {
      // valign=center 已按 KiCad 1.17/stroke fudge 对齐；镜像旋转后无需再做 0.2*H 锚点平移。
      addMirroredText(img, xMm, yMm, text, textOpts);
    } else {
      img.addText(xMm, yMm, text, textOpts);
    }
  }

  // subtractmaskfromsilk 的完整丝印∩阻焊裁剪仍待对齐 KiCad。金标在焊盘
  // layers 声明丝印时仍闪光该盘（42 块板核对，D03 数=声明丝印的焊盘数），
  // 所以丝印焊盘不再因同侧 Mask 被跳过；勿对全部阻焊盘做丝印 %LPC*%（024）。
  void subtractMaskFromSilk(kicadPlot);

  // Allegro TOP_SOLDERPAD：Dark 场 + Clear PIN（Cadence 负片胶片；≠ Pastemask）。
  // 金标样板 02 场为板框 ±2.54 mm（-2.54…162.56）。
  const SOLDERPAD_LAYER = 9100;
  {
    type SpHit = {
      copper: PinPadGeom;
      round: PinPadGeom | undefined;
    };
    const hits: SpHit[] = [];
    for (const row of proj.rows("component_pin")) {
      const { pads, owner, def } = pins.projectPin(row);
      if (owner && Number(owner.placed_flag) === 0) continue;
      let flag = false;
      try {
        const raw = JSON.parse(String(def?.raw_pin_obj || "{}"));
        flag = !!raw.allegroSolderPad;
      } catch {
        flag = false;
      }
      if (!flag) continue;
      const copper = pads.find((c) =>
        copperOrder.includes(normalizeCopperLayerId(c.layer)),
      );
      if (!copper || !(Number(copper.w) > 0) || !(Number(copper.h) > 0)) continue;
      const round = pads.find(
        (c) =>
          (c.shape === "roundrect" || c.shape === "rounded_rectangle") &&
          copperOrder.includes(normalizeCopperLayerId(c.layer)) &&
          Number(c.radius) >= 0,
      );
      hits.push({ copper, round });
    }
    if (hits.length) {
      const margin = 2.54 * MM_TO_DBU;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      const expandXY = (x: number, y: number) => {
        minX = Math.min(minX, x);
        minY = Math.min(minY, y);
        maxX = Math.max(maxX, x);
        maxY = Math.max(maxY, y);
      };
      // Cadence 场 ≈ 板框 ±2.54 mm；用铺铜段估板框（Lite Allegro 常无 outline 表）。
      for (const row of proj.rows("copper_pour_segment")) {
        expandXY(cellNum(row, "x1"), cellNum(row, "y1"));
        expandXY(cellNum(row, "x2"), cellNum(row, "y2"));
      }
      if (!(maxX > minX) || !(maxY > minY)) {
        for (const hit of hits) {
          const hx = Math.max(Number(hit.copper.w), Number(hit.copper.h)) / 2;
          expandXY(Number(hit.copper.x) - hx, Number(hit.copper.y) - hx);
          expandXY(Number(hit.copper.x) + hx, Number(hit.copper.y) + hx);
        }
      }
      const img = ensure(SOLDERPAD_LAYER);
      fillPolyPoints(
        img,
        [minX - margin, maxX + margin, maxX + margin, minX - margin],
        [minY - margin, minY - margin, maxY + margin, maxY + margin],
      );
      for (const hit of hits) {
        flashPadOntoImage(img, hit.copper, true, hit.round, maskAsPoly);
      }
      meta.set(SOLDERPAD_LAYER, {
        conductor: false,
        group: "solderpad",
        name: "SolderPad_Top",
        alias: "SolderPad_Top",
      });
    }
  }

  const layers: GerbvBuiltLayer[] = [];
  for (const [lid, img] of images) {
    const m = meta.get(lid) || {
      conductor: false,
      group: "",
      name: "L" + lid,
      alias: "L" + lid,
    };
    layers.push({
      layerId: lid,
      name: m.name,
      alias: m.alias || m.name,
      kind: classifyLayer(lid, meta),
      image: img,
    });
  }

  const drillsList = [...drillGroups.values()].sort(
    (a, b) =>
      a.sortA - b.sortA ||
      a.sortB - b.sortB ||
      (a.plated === b.plated ? 0 : a.plated ? -1 : 1),
  );
  const drills: GerbvDrillLayer[] = drillsList.map(
    ({ sortA: _a, sortB: _b, ...d }) => d,
  );
  const throughDrill =
    drills.find((d) => d.through && d.plated)?.image ??
    drills.find((d) => d.through)?.image ??
    drills[0]?.image ??
    null;

  benchMark("labels+pack layers", tBench);
  return {
    layers,
    drill: throughDrill,
    drills,
  };
}

/**
 * Altium 画线端点的 5 位金标值在比较器 `.4f` 取整时是平局（第 5 位=5）。
 * 金标文本 FS 4.5 且已减 sheet 原点：`19990845/1e5=199.90845`（二进制偏下 → 199.9084）；
 * 导出为绝对坐标 FS 4.6，比较器再 `+(-sheet)`，浮点累加偏上 → 199.9085，
 * 整条 0.127 线宽走线 1px 竖条差（AD065 In3 3.54×0.01）。
 * 对这类平局端点让 6 位坐标 ±1e-6，使 `+(-sheet)` 后的 `.4f` 与金标 5 位值的 `.4f` 一致；
 * 几何偏移 1e-6 mm，非平局端点不动。仅 D01/D02 行、非 G36 区内。
 */
function alignAltiumDrawTies(
  buf: Buffer,
  sheetXMm: number,
  sheetYMm: number,
): Buffer {
  const text = Buffer.from(buf).toString("utf8");
  const m = /%FSLAX(\d)6Y(\d)6\*%/.exec(text);
  if (!m) return buf;
  const sx6 = Math.round(sheetXMm * 1e6);
  const sy6 = Math.round(sheetYMm * 1e6);
  const fix = (tok: string, sheet6: number, sheetMm: number): string => {
    const neg = tok.startsWith("-");
    const digits = neg ? tok.slice(1) : tok;
    const u = (neg ? -1 : 1) * Number.parseInt(digits, 10);
    if (!Number.isFinite(u)) return tok;
    const rel6 = u - sheet6;
    if (rel6 % 10 !== 0) return tok;
    const d5 = (((rel6 / 10) % 10) + 10) % 10;
    if (d5 !== 5) return tok;
    const want = (rel6 / 10 / 1e5).toFixed(4);
    const got = (u / 1e6 + -sheetMm).toFixed(4);
    if (want === got) return tok;
    for (const k of [-1, 1]) {
      const u2 = u + k;
      if ((u2 / 1e6 + -sheetMm).toFixed(4) === want) {
        const body = String(Math.abs(u2)).padStart(digits.length, "0");
        return (u2 < 0 ? "-" : "") + body;
      }
    }
    return tok;
  };
  let inRegion = false;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const out = text.split(/\r?\n/).map((ln) => {
    if (ln.includes("G36")) inRegion = true;
    if (ln.includes("G37")) inRegion = false;
    if (inRegion || !/D0[12]\*$/.test(ln)) return ln;
    return ln
      .replace(/X(-?\d+)/, (_a, t: string) => `X${fix(t, sx6, sheetXMm)}`)
      .replace(/Y(-?\d+)/, (_a, t: string) => `Y${fix(t, sy6, sheetYMm)}`);
  });
  return Buffer.from(out.join(eol), "utf8");
}

/**
 * @param proj HQPCBX 工程表
 * @param opts 导出参数（有工程时 vendor 缺省 auto；可显式 kicad/altium/allegro）
 */
function projectToGerberFiles(
  proj: ProjectTables,
  opts?: GerberExportOptions,
): GerberFromProject {
  let tBench = process.hrtime.bigint();
  const built = projectToGerbvLayers(proj, opts);
  tBench = benchMark("projectToGerbvLayers", tBench);
  const copperOrder = conductorLayers(proj);
  // KiCad：物理序 CopperConductor；Altium：InP→CopperPlaneN.GPN；
  // Allegro 胶片映射依赖物理序 CopperConductor，勿拆 Plane 名。
  const { profile: nameProfile } = resolveExportWithKicadPlot(proj, opts);
  const copperFileByLid =
    nameProfile.vendor === "kicad" || nameProfile.vendor === "altium"
      ? buildCopperFileNameMap(proj, copperOrder, nameProfile.vendor)
      : undefined;
  const files: GerberLayerFile[] = [];
  let tieSheet: { x: number; y: number } | null = null;
  if (nameProfile.vendor === "altium") {
    let tx: number | null = null;
    let ty: number | null = null;
    for (const row of proj.rows("project_meta")) {
      if (row.key === "altium_sheet_x_mm") tx = Number(row.value);
      if (row.key === "altium_sheet_y_mm") ty = Number(row.value);
    }
    if (tx != null && ty != null && Number.isFinite(tx) && Number.isFinite(ty)) {
      tieSheet = { x: tx, y: ty };
    }
  }
  for (const L of built.layers) {
    const raw = L.image.exportRs274x();
    if (!raw || !raw.length) continue;
    let buf: Buffer = Buffer.from(raw);
    if (tieSheet) buf = alignAltiumDrawTies(buf, tieSheet.x, tieSheet.y);
    files.push({
      name: layerFileName(
        L.kind,
        L.layerId,
        L.name,
        copperOrder,
        copperFileByLid,
      ),
      data: Buffer.from(buf),
    });
  }
  for (const D of built.drills) {
    const buf = D.image.exportDrill();
    if (buf && buf.length) {
      const text = Buffer.from(buf).toString("utf8");
      const eol = text.includes("\r\n") ? "\r\n" : "\n";
      const comment = [
        `;DRILL_SPAN: L${D.fromLayer}-L${D.toLayer}`,
        `;DRILL_PLATING: ${D.plated ? "PTH" : "NPTH"}`,
      ].join(eol);
      const annotated = /^M48\r?$/m.test(text)
        ? text.replace(/^(M48\r?$)/m, `$1${eol}${comment}`)
        : `${comment}${eol}${text}`;
      files.push({ name: D.name, data: Buffer.from(annotated, "utf8") });
    }
  }
  benchMark("exportRs274x+drill", tBench);
  if (!files.length) {
    throw new Error("gerbv: no geometry exported from project");
  }
  return { files };
}

export {
  projectToGerberFiles,
  projectToGerbvLayers,
  classifyLayer,
  mm,
  dbuMm,
};
export type { GerberExportOptions, GerberExportProfile };
