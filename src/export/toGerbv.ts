/**
 * hqpcb ProjectTables → libgerbv 几何 → RS-274X / Drill。
 * 坐标：ORM 为 mm/DBU；libgerbv create_* 为 inch。
 *
 * 覆盖：走线/丝印/线型图元（直线·弧·椭圆弧·Bezier2/3）；
 * graphic_label → addText（Hershey；中文等走 TTF/OTF fontFile）；
 * area_figure / copper_pour 带孔填充多边形（外环 DARK + 孔 CLEAR/%LPC*%），
 * 边支持直线/弧/贝塞尔采样；圆/椭圆/矩形/圆角矩形/正多边形。
 */
import { cellInt, cellNum } from "../../orm";
import type { ProjectTables } from "../../orm";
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

const MM_TO_INCH = 1 / 25.4;
const MM_TO_DBU = 1e6;
const BENCH = process.env.GERBER_BENCH === "1";

function benchMark(label: string, t0: bigint): bigint {
  if (!BENCH) return t0;
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.error(`[gerber-bench] ${label} ${ms.toFixed(0)}ms`);
  return process.hrtime.bigint();
}

function mm(v: number): number {
  return v / MM_TO_DBU;
}

function inch(mmVal: number): number {
  return mmVal * MM_TO_INCH;
}

function dbuToInch(v: number): number {
  return inch(mm(v));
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

export interface GerbvFromProject {
  layers: GerbvBuiltLayer[];
  drill: GerbvImage | null;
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

function layerFileName(kind: LayerKind, lid: number, name: string): string {
  const safe = String(name || "L" + lid).replace(/[^\w.-]+/g, "_");
  if (kind === "outline") return "BoardOutline.GKO";
  if (kind === "silk") return lid === 1005 ? "SilkBottom.GBO" : "SilkTop.GTO";
  if (kind === "copper") {
    if (lid === 0) return "CopperTop.GTL";
    if (lid === 1) return "CopperBottom.GBL";
    return `Copper${safe}.G${lid}`;
  }
  return `${safe}.GBR`;
}

function strokePoly(img: GerbvImage, xsDbu: number[], ysDbu: number[], widthMm: number) {
  if (xsDbu.length < 2) return;
  const w = inch(Math.max(0.01, widthMm));
  if (typeof img.createPolyline === "function") {
    const pl = img.createPolyline(dbuToInch(xsDbu[0]), dbuToInch(ysDbu[0]), w);
    for (let i = 1; i < xsDbu.length; i++) {
      pl.addPolylineLine(dbuToInch(xsDbu[i]), dbuToInch(ysDbu[i]));
    }
    pl.endPolyline();
    return;
  }
  for (let i = 0; i < xsDbu.length - 1; i++) {
    img.addLine(
      dbuToInch(xsDbu[i]),
      dbuToInch(ysDbu[i]),
      dbuToInch(xsDbu[i + 1]),
      dbuToInch(ysDbu[i + 1]),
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
        dbuToInch(cx),
        dbuToInch(cy),
        dbuToInch(s.x2),
        dbuToInch(s.y2),
        !!s.cw
      );
    } else if (st === 4) {
      pl.addPolylineBezier2(
        dbuToInch(cx),
        dbuToInch(cy),
        dbuToInch(s.x2),
        dbuToInch(s.y2)
      );
    } else if (st === 5) {
      const c2x = s.c2x ?? cx;
      const c2y = s.c2y ?? cy;
      pl.addPolylineBezier3(
        dbuToInch(cx),
        dbuToInch(cy),
        dbuToInch(c2x),
        dbuToInch(c2y),
        dbuToInch(s.x2),
        dbuToInch(s.y2)
      );
    } else if (st === 3) {
      const sampled = chainSegments([s]);
      for (let i = 1; i < sampled.xs.length; i++) {
        pl.addPolylineLine(dbuToInch(sampled.xs[i]), dbuToInch(sampled.ys[i]));
      }
    } else {
      pl.addPolylineLine(dbuToInch(s.x2), dbuToInch(s.y2));
    }
  }
}

/**
 * 描边多段线：createPolyline(起点) + add* 终点。
 */
function strokeSegs(img: GerbvImage, segs: SegInput[], widthMm: number) {
  if (!segs.length) return;
  const wInch = inch(Math.max(0.01, widthMm));
  if (typeof img.createPolyline === "function") {
    const first = segs[0];
    const pl = img.createPolyline(
      dbuToInch(first.x1),
      dbuToInch(first.y1),
      wInch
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
        dbuToInch(cx),
        dbuToInch(cy),
        dbuToInch(s.x1),
        dbuToInch(s.y1),
        dbuToInch(s.x2),
        dbuToInch(s.y2),
        wInch,
        !!s.cw
      );
      continue;
    }
    if (st === 4 && typeof img.addBezier2 === "function") {
      img.addBezier2(
        dbuToInch(s.x1),
        dbuToInch(s.y1),
        dbuToInch(cx),
        dbuToInch(cy),
        dbuToInch(s.x2),
        dbuToInch(s.y2),
        wInch
      );
      continue;
    }
    if (st === 5 && typeof img.addBezier3 === "function") {
      const c2x = s.c2x ?? cx;
      const c2y = s.c2y ?? cy;
      img.addBezier3(
        dbuToInch(s.x1),
        dbuToInch(s.y1),
        dbuToInch(cx),
        dbuToInch(cy),
        dbuToInch(c2x),
        dbuToInch(c2y),
        dbuToInch(s.x2),
        dbuToInch(s.y2),
        wInch
      );
      continue;
    }
    if (st === 2 || st === 3 || st === 4 || st === 5) {
      const densified = chainSegments([s]);
      strokePoly(img, densified.xs, densified.ys, widthMm);
      continue;
    }
    img.addLine(
      dbuToInch(s.x1),
      dbuToInch(s.y1),
      dbuToInch(s.x2),
      dbuToInch(s.y2),
      wInch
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
    target.addPolygonLine(dbuToInch(xsDbu[i]), dbuToInch(ysDbu[i]));
  }
}

/** 折线点列 → 单 region（无孔） */
function fillPolyPoints(img: GerbvImage, xsDbu: number[], ysDbu: number[]) {
  if (xsDbu.length < 3) return;
  if (typeof img.createPolygon !== "function") {
    strokePoly(img, xsDbu, ysDbu, 0.1);
    return;
  }
  const poly = img.createPolygon(dbuToInch(xsDbu[0]), dbuToInch(ysDbu[0]));
  appendPolyPointsFrom(poly, xsDbu, ysDbu, 1);
  poly.endArea();
}

/** 起点已在 create*；只追加各段终点 */
function appendContourEdges(target: ContourTarget, segs: SegInput[]) {
  for (const s of segs) {
    const st = s.st | 0;
    const cx = s.cx ?? 0;
    const cy = s.cy ?? 0;
    if (st === 2) {
      target.addPolygonArc(
        dbuToInch(cx),
        dbuToInch(cy),
        dbuToInch(s.x2),
        dbuToInch(s.y2),
        !!s.cw
      );
    } else if (st === 4) {
      target.addPolygonBezier2(
        dbuToInch(cx),
        dbuToInch(cy),
        dbuToInch(s.x2),
        dbuToInch(s.y2)
      );
    } else if (st === 5) {
      const c2x = s.c2x ?? cx;
      const c2y = s.c2y ?? cy;
      target.addPolygonBezier3(
        dbuToInch(cx),
        dbuToInch(cy),
        dbuToInch(c2x),
        dbuToInch(c2y),
        dbuToInch(s.x2),
        dbuToInch(s.y2)
      );
    } else if (st === 3) {
      const sampled = chainSegments([s]);
      for (let i = 1; i < sampled.xs.length; i++) {
        target.addPolygonLine(
          dbuToInch(sampled.xs[i]),
          dbuToInch(sampled.ys[i])
        );
      }
    } else {
      target.addPolygonLine(dbuToInch(s.x2), dbuToInch(s.y2));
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
  const poly = img.createPolygon(dbuToInch(first.x1), dbuToInch(first.y1));
  appendContourEdges(poly, segs);
  poly.endArea();
}

/** 外环 + 孔（点列） */
function fillRegionWithHoles(
  img: GerbvImage,
  outer: Polyline | null,
  holes: Polyline[],
  strokeOnly: boolean
) {
  if (!outer || outer.xs.length < 2) return;
  if (strokeOnly) {
    strokePoly(img, outer.xs, outer.ys, 0.1);
    for (const h of holes) strokePoly(img, h.xs, h.ys, 0.1);
    return;
  }
  if (typeof img.createPolygon !== "function") {
    strokePoly(img, outer.xs, outer.ys, 0.1);
    return;
  }
  const poly = img.createPolygon(dbuToInch(outer.xs[0]), dbuToInch(outer.ys[0]));
  appendPolyPointsFrom(poly, outer.xs, outer.ys, 1);
  for (const h of holes) {
    if (h.xs.length < 3) continue;
    const hole = poly.createHole(dbuToInch(h.xs[0]), dbuToInch(h.ys[0]));
    appendPolyPointsFrom(hole, h.xs, h.ys, 1);
    hole.endHole();
  }
  poly.endArea();
}

/** SegInput[] → appendRegionLpc 命令（inch；弧保留，其它落直线） */
function segsToLpcCmds(segs: SegInput[]): object[] {
  if (!segs.length) return [];
  const cmds: object[] = [
    { t: "L", x: dbuToInch(segs[0].x1), y: dbuToInch(segs[0].y1) },
  ];
  for (const s of segs) {
    const st = s.st | 0;
    if (st === 2) {
      cmds.push({
        t: "A",
        cx: dbuToInch(s.cx ?? 0),
        cy: dbuToInch(s.cy ?? 0),
        x: dbuToInch(s.x2),
        y: dbuToInch(s.y2),
        cw: !!s.cw,
      });
    } else if (st === 3 || st === 4 || st === 5) {
      const sampled = chainSegments([s]);
      for (let i = 1; i < sampled.xs.length; i++) {
        cmds.push({
          t: "L",
          x: dbuToInch(sampled.xs[i]),
          y: dbuToInch(sampled.ys[i]),
        });
      }
    } else {
      cmds.push({ t: "L", x: dbuToInch(s.x2), y: dbuToInch(s.y2) });
    }
  }
  return cmds;
}

/** 外环 + 孔（段列表） */
function fillRegionWithHoleSegs(
  img: GerbvImage,
  outerSegs: SegInput[],
  holeSegLists: SegInput[][],
  strokeOnly: boolean
) {
  if (!outerSegs.length) return;
  if (strokeOnly) {
    strokeSegs(img, outerSegs, 0.1);
    for (const hs of holeSegLists) strokeSegs(img, hs, 0.1);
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
    strokeSegs(img, outerSegs, 0.1);
    return;
  }
  const first = outerSegs[0];
  const poly = img.createPolygon(dbuToInch(first.x1), dbuToInch(first.y1));
  appendContourEdges(poly, outerSegs);
  for (const hs of holeSegLists) {
    if (!hs.length) continue;
    const hf = hs[0];
    const hole = poly.createHole(dbuToInch(hf.x1), dbuToInch(hf.y1));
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

function isHoleContour(contourType: number): boolean {
  // 1=外环；2=孔；其它非 0/1 也按孔处理
  return contourType === 2 || contourType > 2;
}

/**
 * 工程表 → 各层 gerbv image（坐标已换算为 inch）。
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

  const images = new Map<number, GerbvImage>();
  const ensure = (lid: number): GerbvImage => {
    let img = images.get(lid);
    if (!img) {
      img = gerbv.createImage({ unit: "inch", precision: 6 });
      images.set(lid, img);
    }
    return img!;
  };

  tBench = benchMark("meta/layers", tBench);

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
  const pinDefs = new Map<number, { w: number; h: number; shape?: string }>();
  for (const row of proj.rows("symbol_pin_def")) {
    const pid = cellInt(row, "id");
    if (!pid) continue;
    let wMm = 0.5;
    let hMm = 0.5;
    let shape = "rect";
    try {
      const raw = row.raw_pin_obj || "";
      if (raw) {
        const obj = JSON.parse(String(raw));
        if (obj && Number(obj.widthMm) > 0) wMm = Number(obj.widthMm);
        if (obj && Number(obj.heightMm) > 0) hMm = Number(obj.heightMm);
        if (obj && obj.shape) shape = String(obj.shape);
      }
    } catch (_) {}
    pinDefs.set(pid, { w: wMm, h: hMm, shape });
  }
  for (const row of proj.rows("component_pin")) {
    const def = pinDefs.get(cellInt(row, "symbol_pin_def_id")) || { w: 0.5, h: 0.5 };
    const lid = cellInt(row, "layer_from_id");
    const cx = mm(cellNum(row, "abs_x_mm"));
    const cy = mm(cellNum(row, "abs_y_mm"));
    const sh = (def.shape || "rect").toLowerCase();
    if (sh.includes("circle") || sh.includes("round") || sh === "oval") {
      if (Math.abs(def.w - def.h) < 1e-6) {
        const layer = ensure(lid);
        if (typeof layer.addCircle === "function") {
          layer.addCircle(inch(cx), inch(cy), inch(def.w)).endArea();
        } else {
          layer.addFlashCircle(inch(cx), inch(cy), inch(def.w));
        }
      } else {
        const poly = ellipsePoly(cx * MM_TO_DBU, cy * MM_TO_DBU, (def.w / 2) * MM_TO_DBU, (def.h / 2) * MM_TO_DBU);
        fillPolyPoints(ensure(lid), poly.xs, poly.ys);
      }
    } else {
      ensure(lid)
        .addRect(
          inch(cx - def.w / 2),
          inch(cy - def.h / 2),
          inch(def.w),
          inch(def.h)
        )
        .endArea();
    }
  }

  tBench = benchMark("traces+pads", tBench);

  // —— vias ——
  const drillImg = gerbv.createImage({ unit: "inch", precision: 6 });
  let hasDrill = false;
  for (const row of proj.rows("via")) {
    const x = mm(cellNum(row, "x_mm"));
    const y = mm(cellNum(row, "y_mm"));
    const minX = cellNum(row, "bbox_min_x");
    const minY = cellNum(row, "bbox_min_y");
    const maxX = cellNum(row, "bbox_max_x");
    const maxY = cellNum(row, "bbox_max_y");
    const dx = Math.abs(maxX - minX);
    const dy = Math.abs(maxY - minY);
    const outer = Math.max(0.2, mm(dx > 0 && dy > 0 ? Math.max(dx, dy) : 400000));
    const hole = Math.max(0.1, outer * 0.45);
    const from = cellInt(row, "layer_from_id");
    const to = cellInt(row, "layer_to_id", 1);
    for (const lid of new Set([from, to, 0, 1])) {
      if (!meta.has(lid) && lid !== from && lid !== to) continue;
      ensure(lid).addFlashCircle(inch(x), inch(y), inch(outer));
    }
    drillImg.addFlashCircle(inch(x), inch(y), inch(hole));
    hasDrill = true;
  }

  tBench = benchMark("vias", tBench);

  // —— graphic_path（闭合则填充，否则描边；边含弧/贝塞尔）——
  const pathMeta = new Map<
    number,
    { layer: number; width: number; closed: boolean }
  >();
  for (const row of proj.rows("graphic_path")) {
    pathMeta.set(cellInt(row, "id"), {
      layer: cellInt(row, "layer_id"),
      width: Math.max(0.05, mm(cellNum(row, "line_width_mm", 100000)) || 0.15),
      closed: cellInt(row, "is_closed") !== 0,
    });
  }
  const pathSegs = new Map<number, (SegInput & { seq: number })[]>();
  for (const row of proj.rows("graphic_path_segment")) {
    const pid = cellInt(row, "graphic_path_id");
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
  for (const [pid, segs] of pathSegs) {
    const m = pathMeta.get(pid) || { layer: 1004, width: 0.15, closed: false };
    if (!segs.length) continue;
    segs.sort((a, b) => a.seq - b.seq);
    if (m.closed) fillContourSegs(ensure(m.layer), segs);
    else strokeSegs(ensure(m.layer), segs, m.width);
  }

  // —— line_figure ——
  const lineMeta = new Map<number, { layer: number; width: number; closed: boolean }>();
  for (const row of proj.rows("line_figure")) {
    lineMeta.set(cellInt(row, "id"), {
      layer: cellInt(row, "layer_id"),
      width: Math.max(0.05, mm(cellNum(row, "line_width_mm", 100000)) || 0.15),
      closed: cellInt(row, "is_closed") !== 0,
    });
  }
  const lineSegs = new Map<number, (SegInput & { seq: number })[]>();
  for (const row of proj.rows("line_figure_segment")) {
    const fid = cellInt(row, "line_figure_id");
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
    const m = lineMeta.get(fid) || { layer: 1004, width: 0.15, closed: false };
    if (!segs.length) continue;
    segs.sort((a, b) => a.seq - b.seq);
    if (m.closed) fillContourSegs(ensure(m.layer), segs);
    else strokeSegs(ensure(m.layer), segs, m.width);
  }

  tBench = benchMark("graphic_path+line", tBench);

  // —— area_figure：多轮廓（外环+孔），边=直线/弧/贝塞尔 ——
  type AreaFig = {
    figure_type: number;
    geometry_type: number;
    layer_id: number;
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
  const areaFigs = new Map<number, AreaFig>();
  for (const row of proj.rows("area_figure")) {
    const fid = cellInt(row, "id");
    if (!fid) continue;
    areaFigs.set(fid, {
      figure_type: cellInt(row, "figure_type", -1),
      geometry_type: cellInt(row, "geometry_type"),
      layer_id: cellInt(row, "layer_id"),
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
    figId: number;
    type: number;
    seq: number;
    segs: (SegInput & { seq: number })[];
  };
  const contoursByFig = new Map<number, ContourMeta[]>();
  const contourIdToMeta = new Map<number, ContourMeta>();
  for (const row of proj.rows("area_figure_contour")) {
    const cid = cellInt(row, "id");
    const figId = cellInt(row, "area_figure_id");
    if (!cid || !figId) continue;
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
    const cid = cellInt(row, "contour_id");
    const metaC = contourIdToMeta.get(cid);
    if (!metaC) continue;
    const seg = segFromRow(row, "x1", "y1", "x2", "y2", "cx", "cy", "radius");
    metaC.segs.push({ ...seg, seq: cellInt(row, "seq_no") });
  }

  const emittedFigs = new Set<number>();
  for (const [figId, fig] of areaFigs) {
    const lid =
      fig.layer_id === 3000 || fig.figure_type === 3 ? 3000 : fig.layer_id || 3000;
    const img = ensure(lid);
    const strokeOnly = !fig.is_filled || fig.figure_type === 3;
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
        fillRegionWithHoleSegs(img, outers[0], holes, strokeOnly);
        for (let i = 1; i < outers.length; i++) {
          fillRegionWithHoleSegs(img, outers[i], [], strokeOnly);
        }
        emittedFigs.add(figId);
        continue;
      }
    }

    // 无段：按 geometry_type 生成
    const gt = fig.geometry_type;
    let poly: Polyline | null = null;
    if (gt === 2 && fig.diameter > 0) {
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

  // —— copper_pour：外环 DARK + 孔 CLEAR；边含弧/贝塞尔 ——
  const pourLayer = new Map<number, number>();
  const pourRaw = new Map<number, string>();
  for (const row of proj.rows("copper_pour")) {
    pourLayer.set(cellInt(row, "id"), cellInt(row, "layer_id"));
    pourRaw.set(cellInt(row, "id"), String(row.raw_geom_json || ""));
  }
  const geomLayer = new Map<number, number>();
  const geomPour = new Map<number, number>();
  const actualGeom = new Set<number>();
  const baseGeom = new Set<number>();
  for (const row of proj.rows("copper_pour_geometry")) {
    const gid = cellInt(row, "id");
    const pourId = cellInt(row, "pour_id");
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

  const regionGeom = new Map<number, number>();
  for (const row of proj.rows("copper_pour_region")) {
    regionGeom.set(cellInt(row, "id"), cellInt(row, "geometry_id"));
  }

  type PourContour = {
    regionId: number;
    type: number;
    seq: number;
    segs: (SegInput & { seq: number })[];
  };
  const pourContours: PourContour[] = [];
  const pourContourById = new Map<number, PourContour>();
  for (const row of proj.rows("copper_pour_contour")) {
    const cid = cellInt(row, "id");
    const rid = cellInt(row, "region_id");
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
    const cid = cellInt(row, "contour_id");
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
  const byRegion = new Map<number, PourContour[]>();
  for (const pc of pourContours) {
    if (!byRegion.has(pc.regionId)) byRegion.set(pc.regionId, []);
    byRegion.get(pc.regionId)!.push(pc);
  }

  const emittedRegions = new Set<number>();
  let pourFillN = 0;
  const pourFillT0 = process.hrtime.bigint();
  for (const [rid, list] of byRegion) {
    const gid = regionGeom.get(rid);
    if (gid == null || !useGeom.has(gid)) continue;
    const lid = geomLayer.get(gid) ?? 0;
    const img = ensure(lid);
    list.sort((a, b) => a.seq - b.seq);
    const outers: SegInput[][] = [];
    const holes: SegInput[][] = [];
    for (const c of list) {
      c.segs.sort((a, b) => a.seq - b.seq);
      if (c.segs.length < 1) continue;
      if (isHoleContour(c.type)) holes.push(c.segs);
      else outers.push(c.segs);
    }
    if (outers.length) {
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

  // —— graphic_object.geom_json（通用几何兜底）——
  for (const row of proj.rows("graphic_object")) {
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
    if (!text) continue;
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
    if (!(strokeMm > 0)) {
      try {
        const props = JSON.parse(String(row.properties_json || "{}"));
        if (props && Number(props.thicknessMm) > 0) {
          strokeMm = Number(props.thicknessMm);
        }
      } catch (_) {}
    }
    if (!(strokeMm > 0)) strokeMm = heightMm * 0.12;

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

    const gapMm = mm(cellNum(row, "line_gap"));
    const lineGap =
      heightMm > 0 && gapMm > 0 ? Math.max(0.8, gapMm / heightMm) : 1.2;
    const angle = Number(row.rotation_deg) || 0;
    // mirrored：js-gerbv 暂无镜像字；底面丝印常见 180° 已由 rotation 表达

    const textOpts: {
      height: number;
      strokeWidth: number;
      align: "left" | "center" | "right";
      valign: "baseline" | "bottom" | "center" | "top";
      angle: number;
      lineGap: number;
      fontFile?: string;
    } = {
      height: inch(heightMm),
      strokeWidth: inch(strokeMm),
      align,
      valign,
      angle,
      lineGap,
    };

    const wantTtf = textNeedsTtf(text, {
      isUseTtfonts: cellInt(row, "is_use_ttfonts", 0) !== 0,
      fontType: String(row.font_type || ""),
      fontFamily: String(row.font_family || ""),
    });
    if (wantTtf) {
      const fontFile = resolveFontFile(String(row.font_family || ""));
      if (!fontFile) {
        throw new Error(
          "png/gerber: Chinese/TTF text needs a TTF/OTF font. " +
            "Set HQPCB_FONT to a .ttf path (TTC not supported), e.g. Arial Unicode.ttf"
        );
      }
      textOpts.fontFile = fontFile;
    }

    img.addText(inch(xMm), inch(yMm), text, textOpts);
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

  benchMark("labels+pack layers", tBench);
  return {
    layers,
    drill: hasDrill ? drillImg : null,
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
  const files: GerberLayerFile[] = [];
  for (const L of built.layers) {
    const buf = L.image.exportRs274x();
    if (!buf || !buf.length) continue;
    files.push({
      name: layerFileName(L.kind, L.layerId, L.name),
      data: Buffer.from(buf),
    });
  }
  if (built.drill) {
    const buf = built.drill.exportDrill();
    if (buf && buf.length) {
      files.push({ name: "Drill.TXT", data: Buffer.from(buf) });
    }
  }
  benchMark("exportRs274x+drill", tBench);
  if (!files.length) {
    throw new Error("gerbv: no geometry exported from project");
  }
  return { files };
}

export { projectToGerberFiles, projectToGerbvLayers, classifyLayer, inch, mm };
