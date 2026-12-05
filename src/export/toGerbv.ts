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
import { isUnplacedOwned, viaPadDiametersByLayer } from "../board/objectViews";
import { footprintViaId } from "../board/footprintVias";
import { pinGeometry } from "../board/pinGeometry";
import {
  loadGerbvNative,
  type GerbvHole,
  type GerbvImage,
  type GerbvPolygon,
  type GerbvPolyline,
} from "./gerbvNative";
import { resolveFontFile, textNeedsTtf } from "./cjkFont";
import {
  chainSegments,
  circlePoly,
  ellipsePoly,
  parseControl2,
  rectPoly,
  regularPolygon,
  roundRectPoly,
  segsFromGeomJsonRing,
  type Polyline,
  type SegInput,
} from "./geomSample";
import { mergeCustomPadOutline } from "../kicad/customPadUnion";
import fs from "node:fs";
import path from "node:path";

const MM_TO_DBU = 1e6;
const BENCH = process.env.GERBER_BENCH === "1";
const SILK_LAYER_TOP = 1004;
const SILK_LAYER_BOTTOM = 1005;
const MASK_LAYER_TOP = 1000;
const MASK_LAYER_BOTTOM = 1001;
const PASTE_LAYER_TOP = 1002;
const PASTE_LAYER_BOTTOM = 1003;

/**
 * KiCad useauxorigin + aux_axis_origin → Image 绘图原点。
 * HQ 板坐标 X 与 KiCad 同向；Y 已相对 KiCad 取负，故 originY = −aux_y
 * （导出：X'=X−aux_x，Y'=Y+aux_y，与 KiCad Gerber 一致）。
 */
function resolveSiblingKicadPcb(hqpcbxPath: string): string | null {
  if (!hqpcbxPath) return null;
  const candidates = [
    hqpcbxPath.replace(/\.hqpcbx$/i, ".kicad_pcb"),
    // complex_hierarchy.lite.hqpcbx → complex_hierarchy.kicad_pcb
    hqpcbxPath.replace(/(\.lite)?\.hqpcbx$/i, ".kicad_pcb"),
  ];
  // also search alongside original demo name in same dir / parent samples
  const base = path.basename(hqpcbxPath).replace(/(\.lite)?\.hqpcbx$/i, "");
  const dir = path.dirname(hqpcbxPath);
  candidates.push(path.join(dir, base + ".kicad_pcb"));
  candidates.push(
    path.join(dir, "..", "..", "temp-samples", "kicad", base, base + ".kicad_pcb"),
  );
  // lite/samples/out_bench → PCB_V5/temp-samples/kicad/<board>/
  candidates.push(
    path.join(dir, "..", "..", "..", "temp-samples", "kicad", base, base + ".kicad_pcb"),
  );
  for (const p of candidates) {
    if (p !== hqpcbxPath && fs.existsSync(p)) return p;
  }
  return null;
}

function plotOriginFromKicad(proj: ProjectTables): { originX: number; originY: number } {
  const src = String((proj as { path?: string }).path || "");
  const pcb = resolveSiblingKicadPcb(src);
  if (!pcb) return { originX: 0, originY: 0 };
  try {
    const text = fs.readFileSync(pcb, "utf8");
    const use = text.match(/\(useauxorigin\s+(yes|no)\)/i);
    if (!use || use[1].toLowerCase() !== "yes") return { originX: 0, originY: 0 };
    const aux = text.match(
      /\(aux_axis_origin\s+([+-]?\d*\.?\d+)\s+([+-]?\d*\.?\d+)\)/,
    );
    if (!aux) return { originX: 0, originY: 0 };
    const ax = Number(aux[1]);
    const ay = Number(aux[2]);
    if (!Number.isFinite(ax) || !Number.isFinite(ay)) return { originX: 0, originY: 0 };
    return { originX: ax, originY: -ay };
  } catch {
    return { originX: 0, originY: 0 };
  }
}

/** KiCad pcbplotparams.subtractmaskfromsilk → 丝印按阻焊开窗 %LPC*% 挖空 */
function subtractMaskFromSilk(proj: ProjectTables): boolean {
  try {
    for (const row of proj.rows("global")) {
      const k = String(row.key || "").toLowerCase();
      if (
        k === "plot.subtractmaskfromsilk" ||
        k === "subtractmaskfromsilk"
      ) {
        const v = String(row.value || "").trim().toLowerCase();
        return v === "1" || v === "yes" || v === "true";
      }
    }
  } catch {
    /* no global table */
  }
  const src = String((proj as { path?: string }).path || "");
  if (!src) return false;
  const pcb = src.replace(/\.hqpcbx$/i, ".kicad_pcb");
  if (pcb === src || !fs.existsSync(pcb)) return false;
  try {
    const text = fs.readFileSync(pcb, "utf8");
    const m = text.match(/\(subtractmaskfromsilk\s+(yes|no)\)/i);
    return !!m && m[1].toLowerCase() === "yes";
  } catch {
    return false;
  }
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

function layerFileName(
  kind: LayerKind,
  lid: number,
  name: string,
  copperOrder: string[] = []
): string {
  const safe = String(name || "L" + lid).replace(/[^\w.-]+/g, "_");
  if (kind === "outline") return "BoardOutline.GKO";
  if (kind === "silk") return lid === 1005 ? "SilkBottom.GBO" : "SilkTop.GTO";
  if (kind === "copper") {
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

function appendPolylineEdges(pl: GerbvPolyline, segs: SegInput[]) {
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
      const sampled = chainSegments([s]);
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
function strokeSegs(img: GerbvImage, segs: SegInput[], widthMm: number) {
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
    appendPolylineEdges(pl, segs);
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
      const densified = chainSegments([s]);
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
function appendContourEdges(target: ContourTarget, segs: SegInput[]) {
  for (const s of segs) {
    const st = s.st | 0;
    const cx = s.cx ?? 0;
    const cy = s.cy ?? 0;
    if (st === 2) {
      target.addPolygonArc(
        dbuMm(cx),
        dbuMm(cy),
        dbuMm(s.x2),
        dbuMm(s.y2),
        !!s.cw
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
      const sampled = chainSegments([s]);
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
function fillContourSegs(img: GerbvImage, segs: SegInput[]) {
  if (!segs.length) return;
  if (typeof img.createPolygon !== "function") {
    const densified = chainSegments(segs);
    strokePoly(img, densified.xs, densified.ys, 0.1);
    return;
  }
  const first = segs[0];
  const poly = img.createPolygon(dbuMm(first.x1), dbuMm(first.y1));
  appendContourEdges(poly, segs);
  poly.endArea();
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
function segsToLpcCmds(segs: SegInput[]): object[] {
  if (!segs.length) return [];
  const cmds: object[] = [
    { t: "L", x: dbuMm(segs[0].x1), y: dbuMm(segs[0].y1) },
  ];
  for (const s of segs) {
    const st = s.st | 0;
    if (st === 2) {
      cmds.push({
        t: "A",
        cx: dbuMm(s.cx ?? 0),
        cy: dbuMm(s.cy ?? 0),
        x: dbuMm(s.x2),
        y: dbuMm(s.y2),
        cw: !!s.cw,
      });
    } else if (st === 3 || st === 4 || st === 5) {
      const sampled = chainSegments([s]);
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

/** 外环 + 孔（段列表） */
function fillRegionWithHoleSegs(
  img: GerbvImage,
  outerSegs: SegInput[],
  holeSegLists: SegInput[][],
  strokeOnly: boolean,
  strokeMm = 0.1
) {
  if (!outerSegs.length) return;
  if (strokeOnly) {
    strokeSegs(img, outerSegs, strokeMm);
    for (const hs of holeSegLists) strokeSegs(img, hs, strokeMm);
    return;
  }
  // 铜皮快路径：直接 RS-274X，避免 nets / createHole
  if (typeof img.appendRegionLpc === "function") {
    const outer = segsToLpcCmds(outerSegs);
    const holes = holeSegLists
      .filter((h) => h.length >= 1)
      .map((h) => segsToLpcCmds(h));
    if (outer.length >= 2) img.appendRegionLpc(outer, holes);
    return;
  }
  if (typeof img.createPolygon !== "function") {
    strokeSegs(img, outerSegs, strokeMm);
    return;
  }
  const first = outerSegs[0];
  const poly = img.createPolygon(dbuMm(first.x1), dbuMm(first.y1));
  appendContourEdges(poly, outerSegs);
  for (const hs of holeSegLists) {
    if (!hs.length) continue;
    const hf = hs[0];
    const hole = poly.createHole(dbuMm(hf.x1), dbuMm(hf.y1));
    appendContourEdges(hole, hs);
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

function addMirroredText(
  img: GerbvImage,
  ox: number,
  oy: number,
  text: string,
  textOpts: Parameters<NonNullable<GerbvImage["addText"]>>[3]
) {
  if (typeof img.addText !== "function") return;
  const rawAngle = Number(textOpts?.angle) || 0;
  const normAngle = Number.isFinite(rawAngle)
    ? ((rawAngle % 360) + 360) % 360
    : 0;
  const rad = (normAngle * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const mapPoint = (lx: number, ly: number): [number, number] => {
    const mx = -lx;
    return [ox + mx * cos - ly * sin, oy + mx * sin + ly * cos];
  };
  type ContourCmd = Record<string, unknown>;
  const mapCmds = (cmds: ContourCmd[]) =>
    (cmds || []).map((c) => {
      const next: ContourCmd = { ...c };
      if (typeof c.x === "number" && typeof c.y === "number") {
        const [x, y] = mapPoint(c.x, c.y);
        next.x = x;
        next.y = y;
      }
      if (typeof c.c1x === "number" && typeof c.c1y === "number") {
        const [c1x, c1y] = mapPoint(c.c1x, c.c1y);
        next.c1x = c1x;
        next.c1y = c1y;
      }
      if (typeof c.c2x === "number" && typeof c.c2y === "number") {
        const [c2x, c2y] = mapPoint(c.c2x, c.c2y);
        next.c2x = c2x;
        next.c2y = c2y;
      }
      return next;
    });

  const target = img as GerbvImage & {
    __drawContour?: (cmds: ContourCmd[], clear?: boolean) => unknown;
    __fillWithHoles?: (outerCmds: ContourCmd[], holeCmdsList: ContourCmd[][]) => unknown;
    addRect?: (x: number, y: number, width: number, height: number) => {
      addPolygonLine?(x: number, y: number): unknown;
      endArea?(): void;
    };
    createPolygon?: (
      x: number,
      y: number
    ) => {
      addPolygonLine?(x: number, y: number): unknown;
      endArea?(): void;
    };
  };
  const origAddLine = target.addLine;
  const origAddBezier2 = target.addBezier2;
  const origAddBezier3 = target.addBezier3;
  const origDrawContour = target.__drawContour;
  const origFillWithHoles = target.__fillWithHoles;
  const origAddRect = target.addRect;

  target.addLine = ((x1: number, y1: number, x2: number, y2: number, w: number, clear?: boolean) => {
    const [wx1, wy1] = mapPoint(x1, y1);
    const [wx2, wy2] = mapPoint(x2, y2);
    return (origAddLine as Function).call(target, wx1, wy1, wx2, wy2, w, clear);
  }) as typeof target.addLine;
  if (origAddBezier2) {
    target.addBezier2 = (x1, y1, c1x, c1y, x2, y2, w) => {
      const [wx1, wy1] = mapPoint(x1, y1);
      const [wc1x, wc1y] = mapPoint(c1x, c1y);
      const [wx2, wy2] = mapPoint(x2, y2);
      return origAddBezier2.call(target, wx1, wy1, wc1x, wc1y, wx2, wy2, w);
    };
  }
  if (origAddBezier3) {
    target.addBezier3 = (x1, y1, c1x, c1y, c2x, c2y, x2, y2, w) => {
      const [wx1, wy1] = mapPoint(x1, y1);
      const [wc1x, wc1y] = mapPoint(c1x, c1y);
      const [wc2x, wc2y] = mapPoint(c2x, c2y);
      const [wx2, wy2] = mapPoint(x2, y2);
      return origAddBezier3.call(
        target,
        wx1,
        wy1,
        wc1x,
        wc1y,
        wc2x,
        wc2y,
        wx2,
        wy2,
        w
      );
    };
  }
  if (origDrawContour) {
    target.__drawContour = (cmds, clear) =>
      origDrawContour.call(target, mapCmds(cmds), clear);
  }
  if (origFillWithHoles) {
    target.__fillWithHoles = (outerCmds, holeCmdsList) =>
      origFillWithHoles.call(
        target,
        mapCmds(outerCmds),
        (holeCmdsList || []).map(mapCmds)
      );
  }
  // 阴文包围盒：把轴对齐矩形四角映射后再铺多边形（旋转/镜像后仍正确）。
  if (origAddRect && target.createPolygon) {
    target.addRect = (x, y, width, height) => {
      const [x0, y0] = mapPoint(x, y);
      const [x1, y1] = mapPoint(x + width, y);
      const [x2, y2] = mapPoint(x + width, y + height);
      const [x3, y3] = mapPoint(x, y + height);
      const poly = target.createPolygon!(x0, y0);
      poly.addPolygonLine?.(x1, y1);
      poly.addPolygonLine?.(x2, y2);
      poly.addPolygonLine?.(x3, y3);
      return poly;
    };
  }
  try {
    target.addText!(0, 0, text, { ...textOpts, angle: 0 });
  } finally {
    target.addLine = origAddLine;
    if (origAddBezier2) target.addBezier2 = origAddBezier2;
    if (origAddBezier3) target.addBezier3 = origAddBezier3;
    if (origDrawContour) target.__drawContour = origDrawContour;
    if (origFillWithHoles) target.__fillWithHoles = origFillWithHoles;
    if (origAddRect) target.addRect = origAddRect;
  }
}

function isHoleContour(contourType: number): boolean {
  // 1=外环；2=孔；其它非 0/1 也按孔处理
  return contourType === 2 || contourType > 2;
}

/**
 * 从 sibling .kicad_pcb 读取 zone filled_polygon（切线挖空单环）。
 * 坐标转 HQ：Y 取负，单位 mm。用于 Gerber 与 KiCad plot 像素级对齐。
 */
/** 从 start（指向 '('）起做括号配对，返回完整 s-expr（含首尾括号）。 */
function extractSExpr(text: string, start: number): string | null {
  if (start < 0 || start >= text.length || text[start] !== "(") return null;
  let depth = 0;
  for (let j = start; j < text.length; j++) {
    const ch = text[j];
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return text.slice(start, j + 1);
    }
  }
  return null;
}

function loadKicadFilledPolygonsMm(
  hqpcbxPath: string,
): Map<string, { x: number; y: number }[][]> {
  const out = new Map<string, { x: number; y: number }[][]>();
  const pcb = resolveSiblingKicadPcb(hqpcbxPath);
  if (!pcb) return out;
  let text: string;
  try {
    text = fs.readFileSync(pcb, "utf8");
  } catch {
    return out;
  }
  // 勿用非贪婪正则截 pts：最后一个 (xy …) 的 ')' 会被 \) 误吃导致丢点。
  let from = 0;
  while (from < text.length) {
    const start = text.indexOf("(filled_polygon", from);
    if (start < 0) break;
    const block = extractSExpr(text, start);
    if (!block) break;
    from = start + block.length;
    const layerM = block.match(/\(layer\s+"([^"]+)"\)/);
    if (!layerM) continue;
    const layer = layerM[1];
    const pts: { x: number; y: number }[] = [];
    const pre = /\(xy\s+([+-]?\d*\.?\d+)\s+([+-]?\d*\.?\d+)\)/g;
    let pm: RegExpExecArray | null;
    while ((pm = pre.exec(block))) {
      const x = Number(pm[1]);
      const y = Number(pm[2]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      // KiCad Y-up → HQ Y 取负（与 flipKicadBoardYToHq 一致）
      pts.push({ x, y: -y });
    }
    if (pts.length < 3) continue;
    if (!out.has(layer)) out.set(layer, []);
    out.get(layer)!.push(pts);
  }
  return out;
}

/** filled_polygon 点列 → 闭合直线 SegInput[]（DBU） */
function ptsToClosedSegs(pts: { x: number; y: number }[]): SegInput[] {
  const segs: SegInput[] = [];
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    segs.push({
      x1: a.x * MM_TO_DBU,
      y1: a.y * MM_TO_DBU,
      x2: b.x * MM_TO_DBU,
      y2: b.y * MM_TO_DBU,
      st: 1,
    });
  }
  return segs;
}

/**
 * 工程表 → 各层 gerbv image（坐标 mm）。
 */
function projectToGerbvLayers(proj: ProjectTables): GerbvFromProject {
  let tBench = process.hrtime.bigint();
  const gerbv = loadGerbvNative();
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

  const plotOrigin = plotOriginFromKicad(proj);
  const imageOpts = {
    unit: "mm" as const,
    precision: 6,
    originX: plotOrigin.originX,
    originY: plotOrigin.originY,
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
  const pourRaw = new Map<string, string>();
  for (const row of proj.rows("copper_pour")) {
    const id = String(row.id || "").trim();
    if (!id || id === "0") continue;
    const lid = cellInt(row, "layer_id");
    pourLayer.set(id, lid);
    const rawStr = String(row.raw_geom_json || "");
    pourRaw.set(id, rawStr);
  }
  const geomLayer = new Map<string, number>();
  const geomPour = new Map<string, string>();
  const actualGeom = new Set<string>();
  const baseGeom = new Set<string>();
  for (const row of proj.rows("copper_pour_geometry")) {
    const gid = String(row.id || "").trim();
    const pourId = String(row.pour_id || "").trim();
    if (!gid || gid === "0") continue;
    const role = String(row.geom_role || "").toUpperCase();
    geomLayer.set(gid, pourLayer.get(pourId) ?? 0);
    geomPour.set(gid, pourId);
    if (role === "ACTUAL") actualGeom.add(gid);
    else if (role === "BASE") baseGeom.add(gid);
  }
  const useGeom =
    actualGeom.size > 0
      ? actualGeom
      : baseGeom.size > 0
        ? baseGeom
        : new Set([...geomLayer.keys()]);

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
    outers: SegInput[][];
    holes: SegInput[][];
  };
  const prepared: PreparedPour[] = [];
  for (const [rid, list] of byRegion) {
    const gid = regionGeom.get(rid);
    if (gid == null || !useGeom.has(gid)) continue;
    const lid = geomLayer.get(gid) ?? 0;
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
    prepared.push({ rid, lid, outers, holes });
  }

  // KiCad filled_polygon 覆盖：与 plot 使用同一切线挖空单环，消除 LPC 热焊盘 1px 环带。
  const kicadFills = loadKicadFilledPolygonsMm(
    String((proj as { path?: string }).path || ""),
  );
  /** 被 filled_polygon 替换过的导体层；raw_geom_json 兜底必须跳过。 */
  const replaceLids = new Set<number>();
  if (kicadFills.size) {
    const nameToLid = new Map<string, number>();
    for (const [lid, m] of meta) {
      if (!m.conductor) continue;
      nameToLid.set(m.name, lid);
      nameToLid.set(m.alias, lid);
      // KiCad F.Cu / B.Cu ↔ Conductor1 / Top 等
      const compact = m.name.replace(/\s+/g, "");
      nameToLid.set(compact, lid);
    }
    for (const row of proj.rows("layer_stack")) {
      const alias = String(row.layer_name || "").trim();
      const sys = String(row.system_id || "").trim();
      let lid = -1;
      for (const [id, m] of meta) {
        if (!m.conductor) continue;
        if (m.name === sys || m.alias === alias || m.name === alias) {
          lid = id;
          break;
        }
      }
      if (lid < 0) continue;
      if (alias) nameToLid.set(alias, lid);
      if (sys) nameToLid.set(sys, lid);
    }
    // 常见 KiCad 名
    const cuOrder = [...meta.entries()]
      .filter(([, m]) => m.conductor)
      .sort((a, b) => a[0] - b[0]);
    if (cuOrder.length >= 1) {
      nameToLid.set("F.Cu", cuOrder[0][0]);
      nameToLid.set("Top", cuOrder[0][0]);
    }
    if (cuOrder.length >= 2) {
      nameToLid.set("B.Cu", cuOrder[cuOrder.length - 1][0]);
      nameToLid.set("Bottom", cuOrder[cuOrder.length - 1][0]);
    }
    // 内层：In1.Cu → 第 2 个导体层 … InN.Cu → cuOrder[N]
    for (let i = 1; i < cuOrder.length - 1; i++) {
      nameToLid.set(`In${i}.Cu`, cuOrder[i][0]);
      nameToLid.set(`Inner${i}`, cuOrder[i][0]);
      nameToLid.set(`Conductor${i + 1}`, cuOrder[i][0]);
    }

    const injected: PreparedPour[] = [];
    let inj = 0;
    for (const [kLayer, rings] of kicadFills) {
      const lid = nameToLid.get(kLayer);
      if (lid == null) continue;
      replaceLids.add(lid);
      for (const ring of rings) {
        injected.push({
          rid: `kicad_fp_${inj++}`,
          lid,
          outers: [ptsToClosedSegs(ring)],
          holes: [],
        });
      }
    }
    if (injected.length) {
      const kept = prepared.filter((p) => !replaceLids.has(p.lid));
      prepared.length = 0;
      prepared.push(...kept, ...injected);
      // 标记被替换层上的原 region，避免后面 raw_geom_json 再画 BASE 矩形淹没切线挖空
      for (const [rid, gid] of regionGeom) {
        const lid = geomLayer.get(gid);
        if (lid != null && replaceLids.has(lid)) emittedRegions.add(rid);
      }
      console.error(
        `[gerber] copper pour ← kicad filled_polygon ×${injected.length} (layers ${[...replaceLids].join(",")})`,
      );
    }
  }

  prepared.sort((a, b) => {
    // 带孔主铺铜先画；其后同层其它带孔岛再 LPD 盖上（避免大铺铜 %LPC*% 清掉先画的邻网铜）。
    // 无孔碎岛最后画。
    const ah = a.holes.length > 0 ? 0 : 1;
    const bh = b.holes.length > 0 ? 0 : 1;
    if (ah !== bh) return ah - bh;
    const areaApprox = (p: PreparedPour) => {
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
      if (!Number.isFinite(minX)) return 0;
      return (maxX - minX) * (maxY - minY);
    };
    return areaApprox(b) - areaApprox(a);
  });
  for (const { rid, lid, outers, holes } of prepared) {
    const img = ensure(lid);
    fillRegionWithHoleSegs(img, outers[0], holes, false);
    for (let i = 1; i < outers.length; i++) {
      fillRegionWithHoleSegs(img, outers[i], [], false);
    }
    emittedRegions.add(rid);
    pourFillN++;
    if (BENCH && (pourFillN % 50 === 0 || holes.length > 500)) {
      const ms = Number(process.hrtime.bigint() - pourFillT0) / 1e6;
      console.error(
        `[gerber-bench] copper_pour fill ${pourFillN} regions (+${holes.length} holes) ${ms.toFixed(0)}ms`
      );
    }
  }

  tBench = benchMark("copper_pour fill regions", tBench);

  // raw_geom_json 兜底（表段缺失时）
  for (const [pourId, raw] of pourRaw) {
    if (!raw) continue;
    let obj: {
      base?: { outline?: unknown; holes?: unknown[] };
      actual?: { outline?: unknown; holes?: unknown[] };
    };
    try {
      obj = JSON.parse(raw);
    } catch {
      continue;
    }
    const pack = obj.actual?.outline ? obj.actual : obj.base;
    if (!pack?.outline) continue;
    const lid = pourLayer.get(pourId) ?? 0;
    // filled_polygon 已替换该层时禁止再画 BASE 外框（否则热焊盘/清铜孔被实心盖回）。
    // 仅查 useGeom∩emitted 不够：无 ACTUAL region 的 pour（仅 BASE）会漏标而仍走 raw。
    if (replaceLids.has(lid)) continue;
    // 若该 pour 已有 ACTUAL/BASE region 导出则跳过
    let already = false;
    for (const [gid, pid] of geomPour) {
      if (pid !== pourId || !useGeom.has(gid)) continue;
      for (const [rid, g] of regionGeom) {
        if (g === gid && emittedRegions.has(rid)) already = true;
      }
    }
    if (already) continue;
    const outerSegs = segsFromGeomJsonRing(pack.outline);
    const holeLists: SegInput[][] = [];
    for (const h of pack.holes || []) {
      const hs = segsFromGeomJsonRing(h);
      if (hs.length) holeLists.push(hs);
    }
    if (outerSegs.length) {
      fillRegionWithHoleSegs(ensure(lid), outerSegs, holeLists, false);
    }
  }

  tBench = benchMark("copper_pour raw_geom_json", tBench);

  // —— traces（直线 / 弧 / 贝塞尔）——
  for (const row of proj.rows("trace_segment")) {
    const lid = cellInt(row, "layer_id");
    const w = Math.max(0.05, mm(cellNum(row, "width_mm")) || 0.2);
    const seg = segFromRow(
      row,
      "x1_mm",
      "y1_mm",
      "x2_mm",
      "y2_mm",
      "cx_mm",
      "cy_mm",
      "radius_mm",
      "raw_geom_json"
    );
    strokeSegs(ensure(lid), [seg], w);
  }

  // —— pads ——
  const copperOrder = conductorLayers(proj);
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

  const pins = pinGeometry(proj);
  const orthogFlash = (angleDeg: number): { flash: boolean; swap: boolean } => {
    const a = ((angleDeg % 180) + 180) % 180;
    if (a < 0.05 || a > 179.95) return { flash: true, swap: false };
    if (Math.abs(a - 90) < 0.05) return { flash: true, swap: true };
    return { flash: false, swap: false };
  };
  type PinPadGeom = ReturnType<typeof pins.projectPin>["pads"][number];
  const flashPadOntoImage = (
    img: GerbvImage,
    p: PinPadGeom,
    clear: boolean,
    copperRoundRect: PinPadGeom | undefined,
  ) => {
    if (p.outline) {
      if (!clear) {
        const closed = [...p.outline, p.outline[0]];
        fillPolyPoints(img, closed.map((pt) => pt.x), closed.map((pt) => pt.y));
      }
      return;
    }
    const normAngle = Number.isFinite(p.angle)
      ? ((p.angle % 360) + 360) % 360
      : 0;
    const rad = (normAngle * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const customPts = (
      p as { customPts?: { x: number; y: number }[] }
    ).customPts;
    const customAnchor = (
      p as { customAnchor?: "rect" | "circle"; customMerged?: boolean }
    ).customAnchor;
    const customMerged = Boolean(
      (p as { customMerged?: boolean }).customMerged,
    );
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
        const flashFreePoly = (
          img as unknown as { addFlashFreePoly?: Function }
        ).addFlashFreePoly;
        const ptsMm = mergedPts.map((q) => ({
          x: q.x / MM_TO_DBU,
          y: q.y / MM_TO_DBU,
        }));
        // Gerber Y 翻转后旋转取反；±180° 与 KiCad 统一为 +180。
        let rotDeg = -normAngle;
        if (Math.abs(Math.abs(rotDeg) - 180) < 1e-9) rotDeg = 180;
        if (typeof flashFreePoly === "function" && ptsMm.length >= 3) {
          flashFreePoly.call(img, dbuMm(p.x), dbuMm(p.y), ptsMm, rotDeg, clear);
          return;
        }
        if (!clear) {
          const xs = mergedPts.map((q) => p.x + q.x * cos + q.y * sin);
          const ys = mergedPts.map((q) => p.y - q.x * sin + q.y * cos);
          fillPolyPoints(img, xs, ys);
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
    if (p.shape === "circle" || p.shape === "round") {
      if (Math.abs(p.w - p.h) < 1e-6) {
        img.addFlashCircle(dbuMm(p.x), dbuMm(p.y), dbuMm(p.w), clear);
      } else if (!clear) {
        const poly = ellipsePoly(0, 0, p.w / 2, p.h / 2);
        fillRotatedPolyCcw(img, p.x, p.y, poly, cos, sin);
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
    // Mask：KiCad 对 obround / r≈min/2 roundrect 一律走 AMRoundRect（hy≈0），
    // 不用 Gerber O，否则与官方阻焊 XOR 出大块差。
    // Copper：仍可把满圆角 roundrect 收成 O，避免 hy=0 退化。
    if (
      !isMaskLayer &&
      !isOval &&
      isRoundRect &&
      Number(p.radius) > 0 &&
      Number(p.radius) >= Math.min(p.w, p.h) / 2 - 1
    ) {
      isOval = true;
    }
    const { flash, swap } = orthogFlash(normAngle);
    const flashRect = (img as unknown as { addFlashRect?: Function })
      .addFlashRect;
    const flashObround = (img as unknown as { addFlashObround?: Function })
      .addFlashObround;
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
      const maskObroundAsRoundRect =
        isMaskLayer &&
        typeof flashRoundRect === "function" &&
        (isOval ||
          (isRoundRect &&
            Number(p.radius) > 0 &&
            Number(p.radius) >= Math.min(p.w, p.h) / 2 - 1));
      if (maskObroundAsRoundRect) {
        let rr = isOval
          ? Math.min(fw, fh) / 2
          : Number(p.radius);
        if (
          !clear &&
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
          { kicadMask: true },
          clear,
        );
      } else if (isOval && typeof flashObround === "function") {
        flashObround.call(img, dbuMm(p.x), dbuMm(p.y), dbuMm(fw), dbuMm(fh), clear);
      } else if (
        isRoundRect &&
        typeof flashRoundRect === "function" &&
        Number(p.radius) > 0
      ) {
        let rr = Number(p.radius);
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
          isMaskLayer ? { kicadMask: true } : undefined,
          clear,
        );
      } else if (isRect || isRoundRect) {
        flashRect.call(img, dbuMm(p.x), dbuMm(p.y), dbuMm(fw), dbuMm(fh), clear);
      } else if (!clear) {
        const radius = Math.min(p.w, p.h) / 2;
        const poly = roundRectPoly(-p.w / 2, -p.h / 2, p.w, p.h, radius);
        fillRotatedPolyCcw(img, p.x, p.y, poly, cos, sin);
      }
      return;
    }
    // 非正交：矩形→AMRotRect；圆角矩形→AMRoundRect（角点预旋转）
    const rotGerber = -normAngle;
    if (
      isRoundRect &&
      typeof flashRoundRect === "function" &&
      Number(p.radius) > 0
    ) {
      flashRoundRect.call(
        img,
        dbuMm(p.x),
        dbuMm(p.y),
        dbuMm(p.w),
        dbuMm(p.h),
        dbuMm(Number(p.radius)),
        { rotationDeg: rotGerber },
        clear,
      );
      return;
    }
    if (isRect && typeof flashRotRect === "function") {
      flashRotRect.call(
        img,
        dbuMm(p.x),
        dbuMm(p.y),
        dbuMm(p.w),
        dbuMm(p.h),
        rotGerber,
        clear,
      );
      return;
    }
    if (!clear) {
      const radius = isOval ? Math.min(p.w, p.h) / 2 : p.radius;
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
  for (const row of proj.rows("component_pin")) {
    const { pads, hole, holeX, holeY, plated, def, owner } = pins.projectPin(row);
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
    for (const p of pads) {
      // 焊盘外径≤钻孔：无环形铜（KiCad 不画铜）；阻焊/锡膏开窗仍保留。
      const layerKey = normalizeCopperLayerId(p.layer);
      if (
        !fromAltium &&
        hole > 0 &&
        copperOrder.includes(layerKey) &&
        Math.max(p.w, p.h) <= hole + 1000
      ) {
        continue;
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
      let flash = p;
      // Altium 旧 hqpcbx 阻焊常与铜同尺寸；Gerber 需板级 SolderMaskExpansion（常见 0.065mm）。
      // 已外扩的 pad_geometry（mask>copper）不再叠加。KiCad 路径不动。
      if (
        fromAltium &&
        (lid === MASK_LAYER_TOP || lid === MASK_LAYER_BOTTOM) &&
        copperPad &&
        Math.abs(p.w - copperPad.w) < 500 &&
        Math.abs(p.h - copperPad.h) < 500
      ) {
        const expDbu = 0.065 * MM_TO_DBU;
        flash = {
          ...p,
          w: p.w + 2 * expDbu,
          h: p.h + 2 * expDbu,
          radius: p.radius > 0 ? p.radius + expDbu : p.radius,
        };
      }
      flashPadOntoImage(
        ensure(lid),
        flash,
        false,
        copperRoundRect,
      );
    }
    if (hole > 0) {
      const span =
        def && footprintViaId(def)
          ? copperSpan(copperOrder, row.layer_from_id, row.layer_to_id)
          : copperOrder;
      drillForSpan(plated, span).addFlashCircle(
        dbuMm(typeof holeX === "number" ? holeX : cellNum(row, "abs_x_mm")),
        dbuMm(typeof holeY === "number" ? holeY : cellNum(row, "abs_y_mm")),
        dbuMm(hole),
      );
    }
  }

  tBench = benchMark("traces+pads", tBench);

  // —— vias ——
  const viaLayerPads = viaPadDiametersByLayer(proj);
  // KiCad remove_unused_layers：除端层/zone_layer_connections 外，走线端点落到过孔
  // 铜盘半径内的层仍保留铜环（固定 0.02mm 会漏掉端点略偏的连接）。
  const traceEndsByLayer = new Map<string, Array<{ x: number; y: number }>>();
  for (const row of proj.rows("trace_segment")) {
    const layer = normalizeCopperLayerId(row.layer_id);
    let list = traceEndsByLayer.get(layer);
    if (!list) {
      list = [];
      traceEndsByLayer.set(layer, list);
    }
    list.push({
      x: mm(cellNum(row, "x1_mm")),
      y: mm(cellNum(row, "y1_mm")),
    });
    list.push({
      x: mm(cellNum(row, "x2_mm")),
      y: mm(cellNum(row, "y2_mm")),
    });
  }
  const layerHasTraceAt = (
    layer: string,
    x: number,
    y: number,
    padRadiusMm: number,
  ): boolean => {
    const list = traceEndsByLayer.get(layer);
    if (!list) return false;
    const lim2 = Math.max(padRadiusMm, 0.01) ** 2;
    for (const p of list) {
      const dx = p.x - x;
      const dy = p.y - y;
      if (dx * dx + dy * dy <= lim2) return true;
    }
    return false;
  };
  for (const row of proj.rows("via")) {
    const x = mm(cellNum(row, "x_mm"));
    const y = mm(cellNum(row, "y_mm"));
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
    // 空 layer_from_id = F.Cu；勿用 cellInt 再 String，否则 ""→0→"0" 与铜层序脱节前已规范化，
    // 但 Number("")===0 回写后再 indexOf("0") 在未规范化序上会失败。
    let fromStr = normalizeCopperLayerId(row.layer_from_id);
    let toStr = normalizeCopperLayerId(
      row.layer_to_id === "" || row.layer_to_id == null
        ? copperOrder[copperOrder.length - 1] ?? "1"
        : row.layer_to_id
    );
    if (copperOrder.length >= 2) {
      const fromOk = copperOrder.includes(fromStr);
      const toOk = copperOrder.includes(toStr);
      if (!fromOk || !toOk || fromStr === toStr) {
        fromStr = copperOrder[0];
        toStr = copperOrder[copperOrder.length - 1];
      }
    }
    if (copperOrder.length >= 2) {
      const span = copperSpan(copperOrder, fromStr, toStr);
      const stackPads = viaLayerPads.get(row.padstackdef_id);
      // padstack 无该层铜环（KiCad remove_unused_layers）→ 不 flash，勿回退 bbox。
      // 但若该层有走线端点落在过孔上，KiCad 仍保留铜环，需补 flash。
      const flashLayers =
        stackPads && stackPads.size > 0
          ? span.filter((layer) => {
              const d = stackPads.get(layer);
              if (d != null && d > 0) return true;
              return layerHasTraceAt(layer, x, y, outer * 0.5);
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
        const layerPadDbu = stackPads?.get(layer);
        const layerOuter =
          layerPadDbu && layerPadDbu > 0
            ? mm(layerPadDbu)
            : stackPadFallback > 0
              ? mm(stackPadFallback)
              : outer;
        ensure(Number(layer)).addFlashCircle(
          x,
          y,
          layerOuter,
        );
      }
      drillForSpan(viaPlated, span).addFlashCircle(x, y, hole);
    } else {
      const stackPads = viaLayerPads.get(row.padstackdef_id);
      for (const layer of copperSpan(copperOrder, fromStr, toStr)) {
        const layerPadDbu = stackPads?.get(layer);
        if (stackPads && stackPads.size > 0 && !(layerPadDbu && layerPadDbu > 0)) {
          continue;
        }
        const layerOuter =
          layerPadDbu && layerPadDbu > 0 ? mm(layerPadDbu) : outer;
        ensure(Number(layer)).addFlashCircle(
          x,
          y,
          layerOuter,
        );
      }
      drillForSpan(viaPlated).addFlashCircle(x, y, hole);
    }
  }

  tBench = benchMark("vias", tBench);

  // —— graphic_path：填充圆/多边形走 area_figure；此处一律描边（含闭合轮廓）——
  // source_shape_type=4 圆常无 segment，按 origin + width/height 直径 parametric 输出。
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
    pathMeta.set(id, {
      layer,
      width: defaultGraphicStrokeMm(layer, rawW),
      shape: cellInt(row, "source_shape_type"),
      ox: cellNum(row, "origin_x_mm"),
      oy: cellNum(row, "origin_y_mm"),
      diam: mm(diamStore),
      closed: cellInt(row, "is_closed") !== 0,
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
    widthMm: number
  ) => {
    if (!(diamMm > 0)) return;
    const wMm = Math.max(0.01, widthMm);
    // ox/oy 为 store DBU；diam/width 为 mm（与 pathMeta 一致）。
    const rDbu = diamMm * MM_TO_DBU * 0.5;
    // KiCad：两段 G02 半圆弧 + 线宽光圈（勿 64 边形描边，丝印会积出细缝 XOR）。
    const addArc = (img as unknown as { addArc?: Function }).addArc;
    if (typeof addArc === "function" && rDbu > 1e-3) {
      const xR = ox + rDbu;
      const xL = ox - rDbu;
      // width 与 strokeSegs/addArc 其它调用一致：已是 mm，勿再 dbuMm。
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
      return;
    }
    const poly = circlePoly(ox, oy, rDbu, 64);
    strokePoly(img, poly.xs, poly.ys, widthMm);
  };
  for (const [pid, m] of pathMeta) {
    if (isUnplacedOwned(pins.owners, pid)) continue;
    // KiCad 填充 poly 仍描边（常见 width=0.01）；跳过会在 Mask logo 等处留下
    // 1px file1_only 细缝。仅跳过真正零宽占位。勿把缺省线宽抬到 ≥0.05。
    if (m.closed && !(m.width > 1e-9)) continue;
    if (m.shape === PATH_SHAPE_CIRCLE && m.diam > 0) {
      strokeCirclePath(ensure(m.layer), m.ox, m.oy, m.diam, m.width);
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
    strokeSegs(ensure(m.layer), segs, strokeW);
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
    strokeSegs(ensure(m.layer), segs, m.width);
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
  };
  const areaFigs = new Map<string, AreaFig>();
  for (const row of proj.rows("area_figure")) {
    const fid = String(row.id || "").trim();
    if (!fid || fid === "0" || isUnplacedOwned(pins.owners, fid)) continue;
    const rawLid = String(row.layer_id ?? "").trim();
    const parsedLid = rawLid === "" ? null : Number(rawLid);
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

  // graphic_path 圆（source_shape_type=4）已按 KiCad 弧线实心圆描边；同位置的
  // area_figure 填充圆勿再 G36，否则几何直径与外径 XOR。
  const circlePathKeys = new Set<string>();
  for (const [, m] of pathMeta) {
    if (m.shape === PATH_SHAPE_CIRCLE && m.diam > 0) {
      circlePathKeys.add(
        `${m.layer}:${Math.round(m.ox)}:${Math.round(m.oy)}`
      );
    }
  }

  const emittedFigs = new Set<string>();
  for (const [figId, fig] of areaFigs) {
    const lid =
      fig.layer_id === 3000 || fig.figure_type === 3
        ? 3000
        : fig.layer_id !== null
          ? fig.layer_id
          : 3000;
    const img = ensure(lid);
    let strokeOnly = !fig.is_filled || fig.figure_type === 3;
    let strokeMm = 0.1;
    // Altium Profile：外框细描边(0.0254) + 内部挖槽 G36 填充。V5/Lite 常把两者都标成
    // figure_type=3；按包围盒区分，避免整板填充 XOR 或挖槽只剩描边。
    if (lid === 3000) {
      const areaMm =
        (Math.abs(fig.width) / MM_TO_DBU) * (Math.abs(fig.height) / MM_TO_DBU);
      if (areaMm > 5000) {
        strokeOnly = true;
        strokeMm = 0.0254;
      } else {
        strokeOnly = false;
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
        fillRegionWithHoleSegs(img, outers[0], holes, strokeOnly, strokeMm);
        for (let i = 1; i < outers.length; i++) {
          fillRegionWithHoleSegs(img, outers[i], [], strokeOnly, strokeMm);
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
      poly = circlePoly(fig.ox, fig.oy, fig.diameter * 0.5);
    } else if (gt === 3 && fig.width && fig.height) {
      poly = roundRectPoly(fig.ox, fig.oy, fig.width, fig.height, fig.corner_radius);
    } else if ((gt === 4 || gt === 0) && fig.width && fig.height && !fig.sides) {
      // 椭圆（geometry_type=4 在部分字典）或矩形兜底
      if (fig.name.toLowerCase().includes("ellipse") || fig.diameter > 0) {
        poly = ellipsePoly(
          fig.ox + fig.width / 2,
          fig.oy + fig.height / 2,
          fig.width / 2,
          fig.height / 2
        );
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
      fillRegionWithHoles(img, poly, [], strokeOnly);
      emittedFigs.add(figId);
    }
  }

  tBench = benchMark("area_figure", tBench);

  // —— graphic_object.geom_json（通用几何兜底）——
  for (const row of proj.rows("graphic_object")) {
    const oid = String(row.id || "").trim();
    if (oid && isUnplacedOwned(pins.owners, oid)) continue;
    const lid = cellInt(row, "layer_id");
    const raw = String(row.geom_json || "");
    if (!raw) continue;
    try {
      const obj = JSON.parse(raw);
      const outline = obj.outline || obj.contour || obj;
      const outerSegs = segsFromGeomJsonRing(outline);
      const holeLists: SegInput[][] = [];
      for (const h of obj.holes || []) {
        const hs = segsFromGeomJsonRing(h);
        if (hs.length) holeLists.push(hs);
      }
      if (outerSegs.length) {
        const filled = obj.filled !== false && obj.is_filled !== 0;
        fillRegionWithHoleSegs(ensure(lid), outerSegs, holeLists, !filled);
      }
    } catch (_) {}
  }

  // —— graphic_label → js-gerbv addText（ASCII=Hershey；中文等=TTF）——
  for (const row of proj.rows("graphic_label")) {
    const text = String(row.text || "");
    if (!text || isUnplacedOwned(pins.owners, String(row.id || "").trim())) continue;
    const lid = cellInt(row, "layer_id", 1004);
    const img = ensure(lid);
    if (typeof img.addText !== "function") {
      throw new Error(
        "js-gerbv addText unavailable — upgrade @huaqiu/js-gerbv for silk text"
      );
    }
    const xMm = mm(cellNum(row, "origin_x_mm"));
    const yMm = mm(cellNum(row, "origin_y_mm"));
    const heightMm = Math.max(
      mm(cellNum(row, "font_size_mm")),
      mm(cellNum(row, "text_height_mm")),
      0.4
    );
    let strokeMm = mm(cellNum(row, "stroke_width_mm"));
    let charWidthMm = 0;
    /** KiCad justify mirror：导入常把镜像收成 +180° 且 is_mirrored=0，需还原真镜像 */
    let kicadMirror = false;
    let props: Record<string, unknown> | null = null;
    try {
      props = JSON.parse(String(row.properties_json || "{}"));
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
    const isKicadLabel =
      !!props &&
      (props.kicadMirror === true ||
        props.kicadMultiline === true ||
        (Number(props.thicknessMm) > 0 && Number(props.charWidthMm) > 0));
    const fontTypeRaw = String(row.font_type || "").toLowerCase();
    const isAltiumLabel =
      !isKicadLabel &&
      (props?.source === "altium" ||
        fontTypeRaw === "stroke" ||
        fontTypeRaw.includes("true") ||
        fontTypeRaw === "truetype");

    if (!(strokeMm > 0)) {
      // Altium stroke default ≈ 0.15–0.2 of height; KiCad keeps prior 0.12.
      strokeMm = heightMm * (isAltiumLabel ? 0.15 : 0.12);
    }
    if (!(charWidthMm > 0)) charWidthMm = heightMm;
    // KiCad EDA_TEXT::GetEffectiveTextPenWidth → ClampTextPenSize(..., strict=false)：
    // maxPen = 0.25 * min(|size.x|, |size.y|)。字粗 pen 超过字号 1/4 时 Gerber 会夹紧
    // （如 size 1.524×1.016、thickness 0.3048 → 0.254），导出需同口径。
    // Altium 不夹：用 Texts6 笔宽原样，避免字重被压扁。
    if (!isAltiumLabel) {
      const minGlyph = Math.min(Math.abs(heightMm), Math.abs(charWidthMm));
      if (minGlyph > 0) {
        const maxPen = 0.25 * minGlyph;
        if (strokeMm > maxPen) strokeMm = maxPen;
      }
    }

    const alignRaw = String(row.text_align || "left").toLowerCase();
    const align =
      alignRaw === "center" || alignRaw === "middle"
        ? "center"
        : alignRaw === "right"
          ? "right"
          : "left";

    const baseline = String(row.text_baseline || row.origin_type || "")
      .toLowerCase()
      .replace(/_/g, "");
    let valign: "baseline" | "bottom" | "center" | "top" = "baseline";
    if (baseline.includes("top")) valign = "top";
    else if (baseline.includes("bottom")) valign = "bottom";
    else if (baseline.includes("center") || baseline.includes("middle"))
      valign = "center";
    const wantTtf = textNeedsTtf(text, {
      isUseTtfonts: cellInt(row, "is_use_ttfonts", 0) !== 0,
      fontType: String(row.font_type || ""),
      fontFamily: String(row.font_family || ""),
    });
    // Altium Stroke：bottom→baseline，避免 Hershey descent 抬高；TTF 保留 bottom（opentype 字盒底）。
    if (isAltiumLabel && !wantTtf && valign === "bottom") valign = "baseline";

    const gapMm = mm(cellNum(row, "line_gap"));
    const lineGap =
      heightMm > 0 && gapMm > 0 ? Math.max(0.8, gapMm / heightMm) : 1.2;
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

    const textOpts: {
      height: number;
      charWidth: number;
      strokeWidth: number;
      align: "left" | "center" | "right";
      valign: "baseline" | "bottom" | "center" | "top";
      angle: number;
      lineGap: number;
      fontFile?: string;
      inverted?: boolean;
      mirrorX?: boolean;
      strokeFont?: string;
      /** Altium Stroke 等宽字盒（mm/字）；KiCad 不设 */
      fixedAdvance?: number;
      /** 关闭 KiCad stroke fudge；仅 Altium */
      layout?: "altium" | "kicad";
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
    };

    if (wantTtf) {
      const fontFile = resolveFontFile(String(row.font_family || ""));
      if (!fontFile) {
        throw new Error(
          "png/gerber: Chinese/TTF text needs a TTF/OTF font. " +
            "Set HQPCB_FONT to a .ttf path (TTC not supported), e.g. Arial Unicode.ttf"
        );
      }
      textOpts.fontFile = fontFile;
    } else if (isAltiumLabel) {
      // Altium Stroke* → Hershey Futural 字形 + 等宽字距；
      // KiCad 仍走默认 Newstroke + 字形 advance，互不影响。
      const sf = String(row.stroke_font || row.font_family || "").toLowerCase();
      textOpts.strokeFont =
        sf.includes("serif") && !sf.includes("sans") ? "newstroke" : "futural";
      textOpts.layout = "altium";
      // AD001 StrokeSans：字盒宽扫参最优 ≈ 0.84×height（F Silk XOR 最低）。
      const cell = heightMm * 0.84;
      textOpts.fixedAdvance = cell;
      // Futural 平均 advance≈0.44×H；横轴拉满字盒，减轻「字距对、笔画偏瘦」的 XOR。
      textOpts.charWidth = cell / 0.44;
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

  // KiCad subtractmaskfromsilk：用阻焊开窗在丝印上 %LPC*%（complex=yes；jetson/video=no）。
  if (subtractMaskFromSilk(proj)) {
    for (const row of proj.rows("component_pin")) {
      const { pads, owner } = pins.projectPin(row);
      if (owner && Number(owner.placed_flag) === 0) continue;
      const copperRoundRect = pads.find(
        (c) =>
          (c.shape === "roundrect" || c.shape === "rounded_rectangle") &&
          copperOrder.includes(normalizeCopperLayerId(c.layer)) &&
          Number(c.radius) >= 0,
      );
      const cleared = new Set<number>();
      for (const p of pads) {
        const lid = Number(p.layer);
        let silkLid = -1;
        if (lid === MASK_LAYER_TOP) silkLid = SILK_LAYER_TOP;
        else if (lid === MASK_LAYER_BOTTOM) silkLid = SILK_LAYER_BOTTOM;
        else continue;
        if (cleared.has(silkLid) || !images.has(silkLid)) continue;
        cleared.add(silkLid);
        flashPadOntoImage(ensure(silkLid), p, true, copperRoundRect);
      }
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
 * @param {ProjectTables} proj
 * @returns {GerberFromProject}
 */
function projectToGerberFiles(proj: ProjectTables): GerberFromProject {
  let tBench = process.hrtime.bigint();
  const built = projectToGerbvLayers(proj);
  tBench = benchMark("projectToGerbvLayers", tBench);
  const copperOrder = conductorLayers(proj);
  const files: GerberLayerFile[] = [];
  for (const L of built.layers) {
    const buf = L.image.exportRs274x();
    if (!buf || !buf.length) continue;
    files.push({
      name: layerFileName(L.kind, L.layerId, L.name, copperOrder),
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

export { projectToGerberFiles, projectToGerbvLayers, classifyLayer, mm, dbuMm };
