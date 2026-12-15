import type { AltiumBoard, AltiumLine, AltiumPt } from "../types.js";
import { AltiumFontType, AltiumStrokeFont } from "../types.js";
import {
  isAltiumCopperLayer,
  LayerType,
  mapAltiumLayerId,
  mmToStore,
} from "../layers.js";
import { TableId, WriteCtx } from "./context.js";
import { resolveFontId } from "./fonts.js";
import { boardSolderExpandMm, ruleExpandMm } from "./pads.js";
import Clipper from "../../kicadToVenus/vendor/clipper.cjs";

const SOURCE_LINE = 2;
const SOURCE_PATH = 3;
const SOURCE_CIRCLE = 4;

function writeLine(
  ctx: WriteCtx,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  widthMm: number,
  layerId: number,
  parent?: string,
): void {
  const minX = Math.min(x1, x2);
  const minY = Math.min(y1, y2);
  const maxX = Math.max(x1, x2);
  const maxY = Math.max(y1, y2);
  const pathId = ctx.board.nextId("graphic_path", TableId.GraphicPath);
  ctx.board.table("graphic_path").add({
    id: pathId,
    layer_id: String(layerId),
    source_shape_type: String(SOURCE_LINE),
    usage_raw: "altium",
    origin_x_mm: String(mmToStore(minX)),
    origin_y_mm: String(mmToStore(minY)),
    width_mm: String(mmToStore(maxX - minX)),
    height_mm: String(mmToStore(maxY - minY)),
    line_width_mm: String(mmToStore(widthMm > 0 ? widthMm : 0.15)),
    is_closed: "",
  });
  const segId = ctx.board.nextId("graphic_path_segment", TableId.GraphicPathSegment);
  ctx.board.table("graphic_path_segment").add({
    id: segId,
    graphic_path_id: pathId,
    seq_no: "0",
    segment_type: "1",
    x1_mm: String(mmToStore(x1)),
    y1_mm: String(mmToStore(y1)),
    x2_mm: String(mmToStore(x2)),
    y2_mm: String(mmToStore(y2)),
  });
  ctx.board.addNode(pathId, parent ?? "0");
  ctx.stats.lineWritten++;
}

export function writeGraphics(ctx: WriteCtx, src: AltiumBoard): void {
  const copper = ctx.copper;
  const stackCu = src.stack.copper;
  for (const line of src.lines) {
    // ASCII 铺铜轮廓笔：KEEPOUT=TRUE 仍带 MID 层号；落到 graphic_path 铜层
    // 会被 toGerbv 描成 1.27mm 线（AD024 lite_ascii In* ~176）。与弧 keepout 一致跳过。
    if (line.keepout && isAltiumCopperLayer(line.altiumLayer)) continue;
    const layerId = mapAltiumLayerId(line.altiumLayer, copper, stackCu);
    if (layerId == null) continue;
    writeLine(ctx, line.x1Mm, line.y1Mm, line.x2Mm, line.y2Mm, line.widthMm, layerId);
  }

  for (const arc of src.arcs) {
    const layerId = mapAltiumLayerId(arc.altiumLayer, copper, stackCu);
    if (layerId == null || !(arc.radiusMm > 0)) continue;
    // AD002/AD003：铜层装饰整圆（安装孔/MIRE 环）金标铜 Gerber 不画，只留焊盘闪点
    // + 铺铜孔。AD002 宽 0.0254；AD003 MIRE r=0.5 宽 0.1 → 每角 ~0.32 mm²。
    if (
      arc.fullCircle &&
      isAltiumCopperLayer(arc.altiumLayer) &&
      arc.widthMm > 0 &&
      arc.widthMm <= 0.1 + 1e-6
    ) {
      continue;
    }
    // 铜层禁布线弧（body[2]==2；AD002–AD004 均有），金标铜 Gerber 不含。
    if (isAltiumCopperLayer(arc.altiumLayer) && arc.keepout) {
      continue;
    }
    // AD004：丝印 r≈1 整圆 = 金标 %LPC*% 挖空 + 暗描边环（宽≈0.1）。
    // AD005 r≪w 丝印点：仍走 graphic_path；toGerbv strokeCirclePath 对 Altium 不自交收笔宽。
    // 仅暗描会填回 Region；仅 CLEAR 会丢环（~0.63 mm²）。corner_radius 存笔宽。
    // r=3.15/4 整圆金标仅暗描边，走下方 graphic_path。
    if (
      arc.fullCircle &&
      (arc.altiumLayer === 33 || arc.altiumLayer === 34) &&
      Math.abs(arc.radiusMm - 1) < 0.05
    ) {
      const dia = mmToStore(arc.radiusMm * 2);
      const stroke = mmToStore(arc.widthMm > 0 ? arc.widthMm : 0.1);
      const figId = ctx.board.nextId("area_figure", TableId.AreaFigure);
      ctx.board.table("area_figure").add({
        id: figId,
        layer_id: String(layerId),
        figure_name: "altium_silk_clear",
        figure_type: "0",
        geometry_type: "2",
        usage_raw: "altium_silk_clear",
        origin_x_mm: String(mmToStore(arc.cxMm)),
        origin_y_mm: String(mmToStore(arc.cyMm)),
        width_mm: String(dia),
        height_mm: String(dia),
        diameter_mm: String(dia),
        corner_radius_mm: String(stroke),
        is_filled: "1",
      });
      ctx.board.addNode(figId);
      ctx.stats.arcWritten++;
      continue;
    }
    let x1 = arc.cxMm;
    let y1 = arc.cyMm;
    let x2 = arc.cxMm;
    let y2 = arc.cyMm;
    const rad = (deg: number) => (deg * Math.PI) / 180;
    if (arc.fullCircle) {
      x1 = arc.cxMm + arc.radiusMm;
      y1 = arc.cyMm;
      x2 = arc.cxMm - arc.radiusMm;
      y2 = arc.cyMm;
    } else {
      x1 = arc.cxMm + arc.radiusMm * Math.cos(rad(arc.startDeg));
      y1 = arc.cyMm + arc.radiusMm * Math.sin(rad(arc.startDeg));
      x2 = arc.cxMm + arc.radiusMm * Math.cos(rad(arc.endDeg));
      y2 = arc.cyMm + arc.radiusMm * Math.sin(rad(arc.endDeg));
    }
    const minX = Math.min(x1, x2, arc.cxMm - arc.radiusMm);
    const minY = Math.min(y1, y2, arc.cyMm - arc.radiusMm);
    const maxX = Math.max(x1, x2, arc.cxMm + arc.radiusMm);
    const maxY = Math.max(y1, y2, arc.cyMm + arc.radiusMm);
    const pathId = ctx.board.nextId("graphic_path", TableId.GraphicPath);
    ctx.board.table("graphic_path").add({
      id: pathId,
      layer_id: String(layerId),
      source_shape_type: arc.fullCircle ? String(SOURCE_CIRCLE) : String(SOURCE_PATH),
      usage_raw: "altium_arc",
      origin_x_mm: String(mmToStore(minX)),
      origin_y_mm: String(mmToStore(minY)),
      width_mm: String(mmToStore(maxX - minX)),
      height_mm: String(mmToStore(maxY - minY)),
      line_width_mm: String(mmToStore(arc.widthMm > 0 ? arc.widthMm : 0.15)),
    });
    const segId = ctx.board.nextId("graphic_path_segment", TableId.GraphicPathSegment);
    ctx.board.table("graphic_path_segment").add({
      id: segId,
      graphic_path_id: pathId,
      seq_no: "0",
      segment_type: "2",
      x1_mm: String(mmToStore(x1)),
      y1_mm: String(mmToStore(y1)),
      x2_mm: String(mmToStore(x2)),
      y2_mm: String(mmToStore(y2)),
      cx_mm: String(mmToStore(arc.cxMm)),
      cy_mm: String(mmToStore(arc.cyMm)),
      radius_mm: String(mmToStore(arc.radiusMm)),
      clockwise: "0",
    });
    ctx.board.addNode(pathId);
    ctx.stats.arcWritten++;
  }

  for (const text of src.texts) {
    // Comment/Designator follow NAMEON/COMMENTON (Comment off by default), same as V5.
    if (text.isComment || text.isDesignator) {
      let nameOn = true;
      let commentOn = false;
      if (text.compIndex >= 0 && text.compIndex < src.comps.length) {
        nameOn = src.comps[text.compIndex]!.nameOn;
        commentOn = src.comps[text.compIndex]!.commentOn;
      }
      if (text.isComment && !commentOn) continue;
      if (text.isDesignator && !nameOn) continue;
    }
    if (text.fmt.fontType === AltiumFontType.Barcode) continue;
    // Internal Plane：屏蔽 TTF（导出 G36/%LPC*% 污染负片）；Stroke 层名标注保留。
    const onPlane =
      (text.altiumLayer >= 39 && text.altiumLayer <= 54) ||
      stackCu.some((c) => c.altiumIndex === text.altiumLayer && c.isPlane);
    if (onPlane && text.fmt.fontType === AltiumFontType.TrueType) continue;
    const layerId = mapAltiumLayerId(text.altiumLayer, copper, stackCu);
    if (layerId == null) continue;
    const labelId = ctx.board.nextId("graphic_label", TableId.GraphicLabel);
    const fsz = mmToStore(text.heightMm > 0 ? text.heightMm : 1);
    const isTtf = text.fmt.fontType === AltiumFontType.TrueType;
    let strokeFont = "";
    if (text.fmt.fontType === AltiumFontType.Stroke) {
      switch (text.fmt.strokeFont as AltiumStrokeFont) {
        case AltiumStrokeFont.SansSerif:
          strokeFont = "sansserif";
          break;
        case AltiumStrokeFont.Serif:
          strokeFont = "serif";
          break;
        default:
          strokeFont = "default";
          break;
      }
    }
    const fontTypeName = isTtf
      ? "truetype"
      : text.fmt.fontType === AltiumFontType.Stroke
        ? "stroke"
        : "";
    const align = text.textAlign || "left";
    const baseline = text.textBaseline || "bottom";
    const originType =
      text.originType ||
      `${baseline === "middle" ? "middle" : baseline}_${
        align === "center" ? "center" : align === "right" ? "right" : "left"
      }`;
    const family = text.fontFamily || (isTtf ? "Arial" : "");
    const fontId = isTtf
      ? resolveFontId(ctx, family, !!text.fmt.bold, !!text.fmt.italic)
      : 0;
    ctx.board.table("graphic_label").add({
      id: labelId,
      layer_id: String(layerId),
      text: text.text,
      origin_x_mm: String(mmToStore(text.xMm)),
      origin_y_mm: String(mmToStore(text.yMm)),
      font_size_mm: String(fsz),
      text_height_mm: String(fsz),
      rotation_deg: String(text.angleDeg),
      is_mirrored: text.mirrored ? "1" : "0",
      font_family: family,
      font_type: fontTypeName,
      stroke_font: strokeFont,
      font_id: fontId > 0 ? String(fontId) : "-1",
      stroke_width_mm: String(mmToStore(Math.max(0, text.fmt.strokeWidthMm))),
      is_use_ttfonts: isTtf ? "1" : "",
      text_align: align,
      text_baseline: baseline,
      origin_type: originType,
      is_designator: text.isDesignator ? "1" : "0",
      is_comment: text.isComment ? "1" : "0",
      is_bold: text.fmt.bold ? "1" : "",
      is_italic: text.fmt.italic ? "1" : "",
      is_inverted: text.inverted || text.invertedRect ? "1" : "",
      is_inverted_rect: text.invertedRect ? "1" : "",
      box_width_mm: String(mmToStore(Math.max(0, text.boxWidthMm || 0))),
      box_height_mm: String(mmToStore(Math.max(0, text.boxHeightMm || 0))),
      // Mark Altium so Gerber export can avoid KiCad Newstroke/pen clamp.
      properties_json: JSON.stringify({ source: "altium" }),
    });
    const parent =
      text.compIndex >= 0 && text.compIndex < src.comps.length
        ? ctx.parentByRef.get(src.comps[text.compIndex]!.refdes)
        : undefined;
    ctx.board.addNode(labelId, parent ?? "0");
    ctx.stats.labelWritten++;
  }
}

function sheetOutlineLines(board: AltiumBoard): AltiumLine[] {
  if (!board.sheet.valid) return [];
  const { xMm, yMm, widthMm, heightMm } = board.sheet;
  const w = widthMm;
  const h = heightMm;
  const mk = (x1: number, y1: number, x2: number, y2: number): AltiumLine => ({
    x1Mm: x1,
    y1Mm: y1,
    x2Mm: x2,
    y2Mm: y2,
    // Altium Profile 金标笔宽 1mil（0.0254）；勿用 0.15（AD023/020 Edge 百级 XOR）。
    widthMm: 0.0254,
    altiumLayer: 74,
    keepout: false,
  });
  return [
    mk(xMm, yMm, xMm + w, yMm),
    mk(xMm + w, yMm, xMm + w, yMm + h),
    mk(xMm + w, yMm + h, xMm, yMm + h),
    mk(xMm, yMm + h, xMm, yMm),
  ];
}

/** Mechanical 1：金标 Profile G02 与此层 Arcs6 对齐（AD003/AD004）。 */
const kAltiumMechanical1 = 57;

/**
 * BoardRegions 折线缺口 → 嵌入 Mech1 真弧（clockwise，对齐金标 G02）。
 * 全量 Mech 线曾引入 30mm 装饰框（Edge→5.28）；只改弧弦，保留 Regions 直线。
 * 线宽：AD003≈0.12，AD004 圆角≈0.10；勿写死单一值。
 * 顶点数：AD004 外框仅 40 点（旧门控 ≥100 会跳过 → 弦化圆角 Edge 0.34）。
 */
function injectMechProfileArcs(pts: AltiumPt[], src: AltiumBoard): AltiumPt[] {
  if (pts.length < 4) return pts;
  if (pts.some((p) => p.isArc && p.radiusMm > 1e-6)) return pts;
  const mechArcs = src.arcs.filter(
    (a) =>
      a.altiumLayer === kAltiumMechanical1 &&
      a.widthMm > 0.05 &&
      a.widthMm < 0.16 &&
      a.radiusMm > 0 &&
      !a.fullCircle,
  );
  if (mechArcs.length < 4 || pts.length < 8) return pts;

  const rad = (deg: number) => (deg * Math.PI) / 180;
  const nearest = (x: number, y: number, ring: AltiumPt[]): number => {
    let bi = -1;
    let best = Infinity;
    for (let i = 0; i < ring.length; i++) {
      const d = Math.hypot(ring[i]!.xMm - x, ring[i]!.yMm - y);
      if (d < best) {
        best = d;
        bi = i;
      }
    }
    return best < 0.35 ? bi : -1;
  };
  const chordOk = (
    ring: AltiumPt[],
    from: number,
    to: number,
    cx: number,
    cy: number,
    r: number,
  ): boolean => {
    const n = ring.length;
    let i = (from + 1) % n;
    let steps = 0;
    while (i !== to && steps < n) {
      if (Math.abs(Math.hypot(ring[i]!.xMm - cx, ring[i]!.yMm - cy) - r) > 0.12) {
        return false;
      }
      i = (i + 1) % n;
      steps++;
    }
    return steps >= 1 && steps < n / 2;
  };

  const ring = pts.map((p) => ({ ...p }));
  // 先在原环上收集全部可替换弧，再一次重建——逐个替换会改索引，AD004 右上角常漏嵌。
  // 金标 G02：endDeg→startDeg（CW）；弧属性落在终点（writeContourSegments 读 b.isArc）。
  type Rep = { iA: number; iB: number; arc: (typeof mechArcs)[number] };
  const reps: Rep[] = [];
  const used = new Set<number>();
  for (const arc of mechArcs) {
    const xA = arc.cxMm + arc.radiusMm * Math.cos(rad(arc.endDeg));
    const yA = arc.cyMm + arc.radiusMm * Math.sin(rad(arc.endDeg));
    const xB = arc.cxMm + arc.radiusMm * Math.cos(rad(arc.startDeg));
    const yB = arc.cyMm + arc.radiusMm * Math.sin(rad(arc.startDeg));
    const iA = nearest(xA, yA, ring);
    const iB = nearest(xB, yB, ring);
    if (iA < 0 || iB < 0 || iA === iB) continue;
    if (!chordOk(ring, iA, iB, arc.cxMm, arc.cyMm, arc.radiusMm)) continue;
    if (used.has(iA) || used.has(iB)) continue;
    used.add(iA);
    used.add(iB);
    reps.push({ iA, iB, arc });
  }
  if (!reps.length) return pts;
  const byStart = new Map(reps.map((r) => [r.iA, r]));
  const n = ring.length;
  const out: AltiumPt[] = [];
  const seen = new Set<number>();
  let i = 0;
  while (seen.size < n) {
    if (seen.has(i)) break;
    const rep = byStart.get(i);
    if (rep) {
      let j = i;
      while (j !== rep.iB) {
        seen.add(j);
        j = (j + 1) % n;
      }
      seen.add(rep.iB);
      out.push({
        xMm: ring[rep.iA]!.xMm,
        yMm: ring[rep.iA]!.yMm,
        isArc: false,
        cxMm: 0,
        cyMm: 0,
        radiusMm: 0,
        clockwise: false,
      });
      out.push({
        xMm: ring[rep.iB]!.xMm,
        yMm: ring[rep.iB]!.yMm,
        isArc: true,
        cxMm: rep.arc.cxMm,
        cyMm: rep.arc.cyMm,
        radiusMm: rep.arc.radiusMm,
        clockwise: true,
      });
      i = (rep.iB + 1) % n;
    } else {
      seen.add(i);
      out.push({ ...ring[i]! });
      i = (i + 1) % n;
    }
  }
  return out.length >= 3 ? out : pts;
}

export function writeBoardOutline(ctx: WriteCtx, src: AltiumBoard): void {
  const outlineLayer = LayerType.Outline;
  const cutouts = src.regions.filter((r) => r.boardCutout && r.pts.length >= 3);
  if (cutouts.length) {
    // Altium Profile：最大环=外框细描边；其余 boardCutout=挖槽填充（G36）。
    let maxArea = -1;
    let maxIdx = 0;
    for (let i = 0; i < cutouts.length; i++) {
      const pts = cutouts[i]!.pts;
      let minX = pts[0]!.xMm, maxX = minX, minY = pts[0]!.yMm, maxY = minY;
      for (const p of pts) {
        minX = Math.min(minX, p.xMm);
        maxX = Math.max(maxX, p.xMm);
        minY = Math.min(minY, p.yMm);
        maxY = Math.max(maxY, p.yMm);
      }
      const area = (maxX - minX) * (maxY - minY);
      if (area > maxArea) {
        maxArea = area;
        maxIdx = i;
      }
    }
    for (let i = 0; i < cutouts.length; i++) {
      const region = cutouts[i]!;
      const isOuter = i === maxIdx;
      const pts = isOuter ? injectMechProfileArcs(region.pts, src) : region.pts;
      writeAreaRing(ctx, pts, outlineLayer, isOuter ? "board_outline" : "board_cutout", {
        figureType: isOuter ? 3 : 0,
        isFilled: !isOuter,
      });
      ctx.stats.outlineWritten++;
    }
    return;
  }
  const lines = sheetOutlineLines(src);
  if (lines.length) {
    for (const line of lines) {
      writeLine(ctx, line.x1Mm, line.y1Mm, line.x2Mm, line.y2Mm, line.widthMm, outlineLayer);
    }
    ctx.stats.outlineWritten = lines.length;
  }
}

function closeRing(pts: AltiumPt[]): AltiumPt[] {
  if (pts.length < 3) return [];
  let ring = pts;
  const a = ring[0]!;
  const b = ring[ring.length - 1]!;
  // Duplicate close point: keep end-arc on the kept first vertex (segment last→first).
  if (Math.hypot(a.xMm - b.xMm, a.yMm - b.yMm) < 1e-6) {
    ring = ring.slice(0, -1);
    if (ring.length < 3) return [];
    if (b.isArc && b.radiusMm > 0) {
      ring[0] = {
        ...a,
        isArc: true,
        cxMm: b.cxMm,
        cyMm: b.cyMm,
        radiusMm: b.radiusMm,
        clockwise: b.clockwise,
      };
    }
  }
  return ring;
}

function writeContourSegments(
  ctx: WriteCtx,
  figNode: string,
  contourId: string,
  ring: AltiumPt[],
): void {
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    const sid = ctx.board.nextId("area_figure_segment", TableId.AreaFigureSegment);
    const row: Record<string, string> = {
      id: sid,
      contour_id: contourId,
      seq_no: String(i),
      segment_type: b.isArc ? "2" : "1",
      x1: String(mmToStore(a.xMm)),
      y1: String(mmToStore(a.yMm)),
      x2: String(mmToStore(b.xMm)),
      y2: String(mmToStore(b.yMm)),
    };
    if (b.isArc) {
      row.cx = String(mmToStore(b.cxMm));
      row.cy = String(mmToStore(b.cyMm));
      row.radius = String(mmToStore(b.radiusMm));
      row.clockwise = b.clockwise ? "1" : "0";
    }
    ctx.board.table("area_figure_segment").add(row);
    ctx.board.addNode(sid, figNode);
  }
}

function writeAreaRing(
  ctx: WriteCtx,
  pts: AltiumPt[],
  layerId: number,
  name: string,
  opts?: {
    figureType?: number;
    diameterMm?: number;
    cornerUsage?: string;
    parent?: string;
    isFilled?: boolean;
    holes?: AltiumPt[][];
  },
): string | undefined {
  const ring = closeRing(pts);
  if (ring.length < 3) return undefined;
  const figId = ctx.board.nextId("area_figure", TableId.AreaFigure);
  const xs = ring.map((p) => p.xMm);
  const ys = ring.map((p) => p.yMm);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const maxX = Math.max(...xs);
  const maxY = Math.max(...ys);
  ctx.board.table("area_figure").add({
    id: figId,
    layer_id: String(layerId),
    figure_name: name,
    figure_type: String(opts?.figureType ?? 0),
    geometry_type: "4",
    is_filled: opts?.isFilled === false ? "0" : "1",
    origin_x_mm: String(mmToStore(minX)),
    origin_y_mm: String(mmToStore(minY)),
    width_mm: String(mmToStore(maxX - minX)),
    height_mm: String(mmToStore(maxY - minY)),
    diameter_mm:
      opts?.diameterMm != null ? String(mmToStore(opts.diameterMm)) : "0",
    corner_usage: opts?.cornerUsage || "",
  });
  const figNode = ctx.board.addNode(figId, opts?.parent ?? "0");
  const cid = ctx.board.nextId("area_figure_contour", TableId.AreaFigureContour);
  ctx.board.table("area_figure_contour").add({
    id: cid,
    area_figure_id: figId,
    contour_type: "1",
    seq_no: "0",
  });
  ctx.board.addNode(cid, figNode);
  writeContourSegments(ctx, figNode, cid, ring);
  let holeSeq = 0;
  for (const holePts of opts?.holes || []) {
    const hole = closeRing(holePts);
    if (hole.length < 3) continue;
    holeSeq++;
    const hid = ctx.board.nextId("area_figure_contour", TableId.AreaFigureContour);
    ctx.board.table("area_figure_contour").add({
      id: hid,
      area_figure_id: figId,
      contour_type: "2",
      seq_no: String(holeSeq),
    });
    ctx.board.addNode(hid, figNode);
    writeContourSegments(ctx, figNode, hid, hole);
  }
  return figId;
}

/** ComponentBodies / ShapeBased → area_figure (figure_type=5 package_geometry). */
export function writeBodies(ctx: WriteCtx, src: AltiumBoard): void {
  const copper = ctx.copper;
  const stackCu = src.stack.copper;
  let written = 0;
  let skipped = 0;
  for (let i = 0; i < src.bodies.length; i++) {
    const body = src.bodies[i]!;
    if (body.pts.length < 3) {
      skipped++;
      continue;
    }
    const layerId = mapAltiumLayerId(body.altiumLayer, copper, stackCu);
    if (layerId == null) {
      skipped++;
      continue;
    }
    const onBottom =
      body.compIndex >= 0 &&
      body.compIndex < src.comps.length &&
      src.comps[body.compIndex]!.onBottom;
    const parent =
      body.compIndex >= 0
        ? ctx.compNodeByIndex.get(body.compIndex) ||
          (body.compIndex < src.comps.length
            ? ctx.parentByRef.get(src.comps[body.compIndex]!.refdes)
            : undefined)
        : undefined;
    const name = body.name?.trim() || `body_${i}`;
    const h3d = body.heightMm > 1e-4 ? body.heightMm : 1.0;
    writeAreaRing(ctx, body.pts, layerId, name, {
      figureType: 5,
      diameterMm: h3d,
      cornerUsage: onBottom ? "bottom" : "top",
      parent,
      isFilled: true,
    });
    written++;
  }
  ctx.stats.areaWritten = (ctx.stats.areaWritten || 0) + written;
  if (skipped > 0) {
    ctx.stats.notes.push(`跳过区域/器件体 ${skipped} 条。`);
  }
}

/**
 * Tessellate Altium ring (line + arc vertices) to polyline for Clipper offset.
 * Arc flag lives on the end vertex of each segment (same as writeContourSegments).
 */
function tessellateAltiumRing(pts: AltiumPt[], chordMm = 0.1): { x: number; y: number }[] {
  const ring = closeRing(pts);
  if (ring.length < 3) return [];
  const out: { x: number; y: number }[] = [];
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    out.push({ x: a.xMm, y: a.yMm });
    if (!(b.isArc && b.radiusMm > 1e-6)) continue;
    const cx = b.cxMm;
    const cy = b.cyMm;
    const r = b.radiusMm;
    let a0 = Math.atan2(a.yMm - cy, a.xMm - cx);
    let a1 = Math.atan2(b.yMm - cy, b.xMm - cx);
    let da = a1 - a0;
    if (b.clockwise) {
      while (da > 0) da -= 2 * Math.PI;
      while (da <= -2 * Math.PI) da += 2 * Math.PI;
    } else {
      while (da < 0) da += 2 * Math.PI;
      while (da >= 2 * Math.PI) da -= 2 * Math.PI;
    }
    const n = Math.max(2, Math.ceil((Math.abs(da) * r) / Math.max(1e-6, chordMm)));
    for (let k = 1; k < n; k++) {
      const t = a0 + (da * k) / n;
      out.push({ x: cx + r * Math.cos(t), y: cy + r * Math.sin(t) });
    }
  }
  return out;
}

/** Clipper offset (mm) of a closed Altium ring; returns line-only AltiumPt[]. */
function offsetAltiumRing(pts: AltiumPt[], deltaMm: number): AltiumPt[] {
  if (!(Math.abs(deltaMm) > 1e-9)) return closeRing(pts);
  const poly = tessellateAltiumRing(pts);
  if (poly.length < 3) return closeRing(pts);
  const scale = 1e6;
  const path = poly.map((p) => ({ X: Math.round(p.x * scale), Y: Math.round(p.y * scale) }));
  const offset = new Clipper.ClipperOffset(2, 1000);
  offset.AddPath(path, Clipper.JoinType.jtRound, Clipper.EndType.etClosedPolygon);
  const out: { X: number; Y: number }[][] = [];
  offset.Execute(out, deltaMm * scale);
  const best = out.filter((p) => p.length >= 3).sort((a, b) => b.length - a.length)[0];
  if (!best) return closeRing(pts);
  return best.map((p) => ({
    xMm: p.X / scale,
    yMm: p.Y / scale,
    isArc: false,
    cxMm: 0,
    cyMm: 0,
    radiusMm: 0,
    clockwise: false,
  }));
}

/** Inward offset (mm) of a closed Altium ring via Clipper; returns line-only AltiumPt[]. */
function insetAltiumRing(pts: AltiumPt[], gapMm: number): AltiumPt[] {
  return offsetAltiumRing(pts, -gapMm);
}

/** Outward round offset (mm) — SMD 含弧阻焊外扩（勿 AABB 塌成方框，AD071）。 */
function expandAltiumRing(pts: AltiumPt[], gapMm: number): AltiumPt[] {
  return offsetAltiumRing(pts, gapMm);
}

/**
 * AD032：金标阻焊 = 板框内缩 BoardOutlineClearance 整填 − KIND=1 ShapeBased 区 %LPC*% + 焊盘开窗。
 * 导出为 outer(内缩板框) + hole(KIND=1) 的 area_figure，toGerbv 走局部挖空 → 板边阻焊开窗环。
 */
export function writeSoldermaskEdgeOpenings(ctx: WriteCtx, src: AltiumBoard): void {
  const cutouts = src.regions.filter((r) => r.boardCutout && r.pts.length >= 3);
  if (!cutouts.length) return;
  let outer = cutouts[0]!;
  let maxArea = -1;
  for (const c of cutouts) {
    const xs = c.pts.map((p) => p.xMm);
    const ys = c.pts.map((p) => p.yMm);
    const area = (Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys));
    if (area > maxArea) {
      maxArea = area;
      outer = c;
    }
  }
  const gap = ruleExpandMm(src.rules, "BOARDOUTLINECLEARANCE", "BoardOutlineClearance");
  const outlinePts = injectMechProfileArcs(outer.pts, src);
  const insetPts = insetAltiumRing(outlinePts, gap);
  if (insetPts.length < 3) return;

  const copper = ctx.copper;
  const stackCu = src.stack.copper;
  // AD032：KIND=1 阻焊区≈整板（内缩环挖空）。AD034 仅有小块 KIND=1（~33mm²），
  // 若仍写整板实心会 XOR 五千级（金标仅焊盘闪）。
  const ringArea = (() => {
    let a = 0;
    for (let i = 0; i < insetPts.length; i++) {
      const p = insetPts[i]!;
      const q = insetPts[(i + 1) % insetPts.length]!;
      a += p.xMm * q.yMm - q.xMm * p.yMm;
    }
    return Math.abs(a) / 2;
  })();
  for (const altiumLayer of [37, 38]) {
    const region = src.regions.find(
      (r) =>
        r.altiumLayer === altiumLayer &&
        r.kind === 1 &&
        !r.keepout &&
        !r.boardCutout &&
        (r.compIndex ?? -1) < 0 &&
        r.polyIndex < 0 &&
        r.pts.length >= 3,
    );
    if (!region) continue;
    let holeA = 0;
    for (let i = 0; i < region.pts.length; i++) {
      const p = region.pts[i]!;
      const q = region.pts[(i + 1) % region.pts.length]!;
      holeA += p.xMm * q.yMm - q.xMm * p.yMm;
    }
    holeA = Math.abs(holeA) / 2;
    if (!(holeA > 0.5 * ringArea)) continue;
    const layerId = mapAltiumLayerId(altiumLayer, copper, stackCu);
    if (layerId == null) continue;
    writeAreaRing(ctx, insetPts, layerId, `altium_soldermask_edge_${altiumLayer}`, {
      isFilled: true,
      holes: [region.pts, ...region.holes],
    });
    ctx.stats.areaWritten = (ctx.stats.areaWritten || 0) + 1;
  }
}

/** Keepouts + non-copper free regions + fills → area_figure (mirrors AltiumGfxWrite). */
export function writeKeepoutAreas(ctx: WriteCtx, src: AltiumBoard): void {
  const copper = ctx.copper;
  const stackCu = src.stack.copper;
  for (let i = 0; i < src.regions.length; i++) {
    const region = src.regions[i]!;
    if (region.pts.length < 3) continue;
    // Copper islands/outlines go through writeCopper, not solid area_figure.
    if (!region.keepout && !region.boardCutout && isAltiumCopperLayer(region.altiumLayer)) {
      continue;
    }
    // Board cutouts already written as outline stroke in writeBoardOutline.
    if (region.boardCutout) continue;

    let layerId: number | null = null;
    let figureType = 0;
    let name = region.name || `altium_region_${i}`;
    if (region.keepout) {
      layerId = mapAltiumLayerId(region.altiumLayer, copper, stackCu) ?? LayerType.Keepout1;
      figureType = 2;
      name = region.name || "keepout";
      ctx.stats.keepoutWritten++;
    } else {
      layerId = mapAltiumLayerId(region.altiumLayer, copper, stackCu);
      if (layerId == null) continue;
      // Profile 只收 writeBoardOutline 的外框/挖槽。层 74 上的普通区域
      // （AD002 altium_region_2）不是板框，画进 Edge 会多出整块填充。
      if (layerId === LayerType.Outline) continue;
      // kind≠0：与 writeCopper 一致，不当实心自由区。AD002 底丝印 kind=1
      // 圆在金标 Overlay 里不出现（约 2.28 mm²）。
      // 阻焊 KIND=1 ShapeBased 由 writeSoldermaskEdgeOpenings 写成板边开窗环。
      if (region.kind !== 0) continue;
      ctx.stats.areaWritten = (ctx.stats.areaWritten || 0) + 1;
    }
    writeAreaRing(ctx, region.pts, layerId, name, {
      figureType,
      isFilled: true,
      holes: region.holes,
    });
  }

  for (let i = 0; i < src.fills.length; i++) {
    const fill = src.fills[i]!;
    // Internal Plane：屏蔽成面 Fill（金标 InP 仅负片开窗）。
    if (
      !fill.keepout &&
      isAltiumCopperLayer(fill.altiumLayer, stackCu) &&
      (fill.altiumLayer >= 39 && fill.altiumLayer <= 54
        || stackCu.some((c) => c.altiumIndex === fill.altiumLayer && c.isPlane))
    ) {
      continue;
    }
    let layerId: number | null;
    let figureType = 0;
    if (fill.keepout) {
      layerId = mapAltiumLayerId(fill.altiumLayer, copper, stackCu) ?? LayerType.Keepout1;
      figureType = 2;
      ctx.stats.keepoutWritten++;
    } else {
      layerId = mapAltiumLayerId(fill.altiumLayer, copper, stackCu);
      if (layerId == null) continue;
      ctx.stats.filledWritten = (ctx.stats.filledWritten || 0) + 1;
    }
    // Rotated rectangle corners (AltiumFill angle).
    const cx = 0.5 * (fill.x1Mm + fill.x2Mm);
    const cy = 0.5 * (fill.y1Mm + fill.y2Mm);
    const rad = (fill.angleDeg * Math.PI) / 180;
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    const xs = [fill.x1Mm, fill.x2Mm, fill.x2Mm, fill.x1Mm];
    const ys = [fill.y1Mm, fill.y1Mm, fill.y2Mm, fill.y2Mm];
    const corners: AltiumPt[] = [];
    for (let k = 0; k < 4; k++) {
      const dx = xs[k]! - cx;
      const dy = ys[k]! - cy;
      corners.push({
        xMm: cx + dx * c - dy * s,
        yMm: cy + dx * s + dy * c,
        isArc: false,
        cxMm: 0,
        cyMm: 0,
        radiusMm: 0,
        clockwise: false,
      });
    }
    writeAreaRing(ctx, corners, layerId, `altium_fill_${i}`, {
      figureType,
      isFilled: true,
    });
  }

  // Non-copper Polygons6 (Mask/Paste/Silk/…) → solid area_figure.
  // writeCopper only accepts conductive layers; gold Mask G36 often comes from L37/38 polys.
  for (let i = 0; i < src.polys.length; i++) {
    const poly = src.polys[i]!;
    if (isAltiumCopperLayer(poly.altiumLayer)) continue;
    if (poly.pts.length < 3) continue;
    const layerId = mapAltiumLayerId(poly.altiumLayer, copper, stackCu);
    if (layerId == null) continue;
    if (layerId === LayerType.Outline) continue;
    // Prefer ACTUAL islands when present (same split as copper pours); else BASE outline.
    const shapes =
      poly.islands.length > 0
        ? poly.islands.filter((isl) => isl.pts.length >= 3)
        : null;
    if (shapes && shapes.length > 0) {
      for (let j = 0; j < shapes.length; j++) {
        const isl = shapes[j]!;
        writeAreaRing(
          ctx,
          isl.pts,
          layerId,
          isl.name || poly.name || `altium_poly_${i}_isl_${j}`,
          { isFilled: true, holes: isl.holes },
        );
        ctx.stats.areaWritten = (ctx.stats.areaWritten || 0) + 1;
      }
    } else {
      writeAreaRing(ctx, poly.pts, layerId, poly.name || `altium_poly_${i}`, {
        isFilled: true,
        holes: poly.holes,
      });
      ctx.stats.areaWritten = (ctx.stats.areaWritten || 0) + 1;
    }
  }
}

function fillCorners(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  angleDeg: number,
): AltiumPt[] {
  const cx = 0.5 * (x1 + x2);
  const cy = 0.5 * (y1 + y2);
  const rad = (angleDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const xs = [x1, x2, x2, x1];
  const ys = [y1, y1, y2, y2];
  const out: AltiumPt[] = [];
  for (let k = 0; k < 4; k++) {
    const dx = xs[k]! - cx;
    const dy = ys[k]! - cy;
    out.push({
      xMm: cx + dx * c - dy * s,
      yMm: cy + dx * s + dy * c,
      isArc: false,
      cxMm: 0,
      cyMm: 0,
      radiusMm: 0,
      clockwise: false,
    });
  }
  return out;
}

/** 轴对齐矩形环 → 四角外扩 exp；含弧/斜边或顶点不足返回 null。 */
function axisAlignedExpandRing(pts: AltiumPt[], exp: number): AltiumPt[] | null {
  if (!(exp > 0) || pts.length < 4) return null;
  // 弧端点常共线（AD005 MP 半圆键孔），不可压成 AABB，否则丢半圆 → Mask ~50 mm²。
  if (pts.some((p) => p.isArc && p.radiusMm > 1e-6)) return null;
  for (let k = 0; k < pts.length; k++) {
    const a = pts[k]!;
    const b = pts[(k + 1) % pts.length]!;
    const ax = Math.abs(a.xMm - b.xMm);
    const ay = Math.abs(a.yMm - b.yMm);
    if (ax > 1e-6 && ay > 1e-6) return null;
  }
  const xs = pts.map((p) => p.xMm);
  const ys = pts.map((p) => p.yMm);
  const minX = Math.min(...xs) - exp;
  const maxX = Math.max(...xs) + exp;
  const minY = Math.min(...ys) - exp;
  const maxY = Math.max(...ys) + exp;
  const corner = (xMm: number, yMm: number): AltiumPt => ({
    xMm,
    yMm,
    isArc: false,
    cxMm: 0,
    cyMm: 0,
    radiusMm: 0,
    clockwise: false,
  });
  return [
    corner(minX, minY),
    corner(maxX, minY),
    corner(maxX, maxY),
    corner(minX, maxY),
  ];
}

/**
 * 器件内外层铜 Fill / Region → 阻焊（+规则 exp）开窗；Region 另出锡膏（exp=规则）。
 * AD004：J4 底层铜 Fill → 底阻焊 R（1.25+2×0.0508）；锡膏另有 Paste 层 Fill，不重复。
 * L2 / 自定义焊盘 Region → 顶阻焊圆角外扩 + 顶锡膏原形。自由铜区不开窗。
 */
export function writeComponentCopperOpenings(ctx: WriteCtx, src: AltiumBoard): void {
  const copper = ctx.copper;
  const maskExp = boardSolderExpandMm(src);
  const pasteExp = ruleExpandMm(src.rules, "PASTEMASKEXPANSION", "PasteMaskExpansion");
  // 作者已画同位阻焊/锡膏 Region/Fill → 不再自动开窗：
  // Region 遇任一手画（AD003 U400 仅画阻焊，金标亦无锡膏）全跳；
  // Fill 只看手画阻焊（AD004 J4 有手画锡膏 Fill，阻焊仍自动）。
  type Box = [number, number, number, number];
  // 顶/底手画阻焊分侧：底 L38 Fill AABB 不得挡顶铜 Rule 开窗（AD059 F Mask ~127）。
  const manualMaskTop: Box[] = [];
  const manualMaskBot: Box[] = [];
  const manualAny: Box[] = [];
  const addManual = (l: number, b: Box) => {
    if (l < 35 || l > 38) return;
    manualAny.push(b);
    if (l === 37) manualMaskTop.push(b);
    if (l === 38) manualMaskBot.push(b);
  };
  for (const r of src.regions) {
    if (r.pts.length < 3) continue;
    const xs = r.pts.map((p) => p.xMm);
    const ys = r.pts.map((p) => p.yMm);
    addManual(r.altiumLayer, [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
  }
  for (const f of src.fills) {
    addManual(f.altiumLayer, [
      Math.min(f.x1Mm, f.x2Mm),
      Math.min(f.y1Mm, f.y2Mm),
      Math.max(f.x1Mm, f.x2Mm),
      Math.max(f.y1Mm, f.y2Mm),
    ]);
  }
  // 手画阻焊 Polygon（AD056 L37/38）同样视为已开窗，避免外层铜 Fill 再扩一圈。
  for (const p of src.polys) {
    if (p.pts.length < 3) continue;
    const xs = p.pts.map((q) => q.xMm);
    const ys = p.pts.map((q) => q.yMm);
    addManual(p.altiumLayer, [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
  }
  const overlaps = (list: Box[], b: Box) =>
    list.some((m) => m[0] < b[2] && m[2] > b[0] && m[1] < b[3] && m[3] > b[1]);
  const sideLayers = (altiumLayer: number) =>
    altiumLayer === 1
      ? { mask: mapAltiumLayerId(37, copper), paste: mapAltiumLayerId(35, copper) }
      : altiumLayer === 32
        ? { mask: mapAltiumLayerId(38, copper), paste: mapAltiumLayerId(36, copper) }
        : null;
  const manualMaskFor = (altiumCuLayer: number) =>
    altiumCuLayer === 32 ? manualMaskBot : manualMaskTop;

  for (let i = 0; i < src.fills.length; i++) {
    const fill = src.fills[i]!;
    // 外层铜 Fill → 阻焊开窗：仅 SOLDERMASKEXPANSIONMODE=Rule/Manual（与 Region 同口径）。
    // Mode=None 不开：AD097 两大假 R 闪 ~248；AD071 Rule 长条仍开。
    if (fill.keepout) continue;
    if ((fill.solderMaskExpMode ?? 0) === 0) continue;
    const side = sideLayers(fill.altiumLayer);
    if (!side?.mask) continue;
    if (
      overlaps(manualMaskFor(fill.altiumLayer), [
        Math.min(fill.x1Mm, fill.x2Mm),
        Math.min(fill.y1Mm, fill.y2Mm),
        Math.max(fill.x1Mm, fill.x2Mm),
        Math.max(fill.y1Mm, fill.y2Mm),
      ])
    ) {
      continue;
    }
    const x1 = Math.min(fill.x1Mm, fill.x2Mm) - maskExp;
    const x2 = Math.max(fill.x1Mm, fill.x2Mm) + maskExp;
    const y1 = Math.min(fill.y1Mm, fill.y2Mm) - maskExp;
    const y2 = Math.max(fill.y1Mm, fill.y2Mm) + maskExp;
    writeAreaRing(ctx, fillCorners(x1, y1, x2, y2, fill.angleDeg), side.mask, `altium_fill_mask_${i}`, {
      isFilled: true,
    });
  }

  for (let i = 0; i < src.regions.length; i++) {
    const region = src.regions[i]!;
    if (region.keepout || region.boardCutout || region.kind !== 0) continue;
    if (region.polyIndex >= 0) continue;
    const ci = region.compIndex ?? -1;
    const maskMode = region.solderMaskExpMode ?? 0;
    // 仅 SOLDERMASKEXPANSIONMODE=Rule/Manual 开窗（器件与自由同一口径）。
    // Mode=None 不开：AD059 器件区曾假 G36 ~108；禁一律自由开窗（伤 AD005/046）。
    if (maskMode === 0) continue;
    const side = sideLayers(region.altiumLayer);
    if (!side || region.pts.length < 3) continue;
    const rxs = region.pts.map((p) => p.xMm);
    const rys = region.pts.map((p) => p.yMm);
    const bb: Box = [Math.min(...rxs), Math.min(...rys), Math.max(...rxs), Math.max(...rys)];
    // 阻焊开窗：只看同侧手画阻焊（顶↔L37，底↔L38；AD059 勿被对侧 Fill AABB 误挡）。
    // 锡膏仍用 manualAny（AD003 仅手画阻焊亦跳过锡膏）。
    const maskBlocked = overlaps(manualMaskFor(region.altiumLayer), bb);
    if (ci < 0 && maskMode > 0 && maskBlocked) continue;
    const hasSmd =
      ci >= 0 &&
      src.pads.some(
        (p) => p.compIndex === ci && !p.thruHole && !p.holeOnlyPad,
      );
    // 通孔安装孔键孔 Region（AD005 MP）：金标仅顶阻焊 G36；底仅焊盘 flash。
    // 自由 Rule/Manual 铜区（AD046）不走此跳过。
    const skipBotMaskThruOnly =
      ci >= 0 && !hasSmd && region.altiumLayer === 32;
    if (side.mask && !skipBotMaskThruOnly && !maskBlocked) {
      // 轴对齐矩形：AABB ±exp；含弧 SMD：AABB±exp（AD008 SK6812）；
      // 含弧通孔：原形不外扩（AD005）；非 AA 折线：原形 ∪ 描边 2×exp。
      const hasArc = region.pts.some((p) => p.isArc && p.radiusMm > 1e-6);
      const aaExp = hasArc ? null : axisAlignedExpandRing(region.pts, maskExp);
      if (aaExp) {
        writeAreaRing(ctx, aaExp, side.mask, `altium_region_mask_${i}`, {
          isFilled: true,
          holes: region.holes,
        });
      } else if (hasArc && hasSmd && maskExp > 1e-9) {
        // 含弧 SMD：Clipper jtRound 外扩保留圆角（金标 ~120 点开窗）。
        // 旧 AABB±exp 塌成方框 → AD071 F Mask ~116；AD008 SK6812 亦应走圆角外扩。
        const expanded = expandAltiumRing(region.pts, maskExp);
        const holes =
          maskExp > 1e-9 && region.holes?.length
            ? region.holes.map((h) => insetAltiumRing(h, maskExp))
            : region.holes;
        writeAreaRing(ctx, expanded, side.mask, `altium_region_mask_${i}`, {
          isFilled: true,
          holes,
        });
      } else {
        writeAreaRing(ctx, region.pts, side.mask, `altium_region_mask_${i}`, {
          isFilled: true,
          holes: region.holes,
        });
        if (maskExp > 1e-9 && !hasArc) {
          const ring = region.pts;
          for (let k = 0; k < ring.length; k++) {
            const a = ring[k]!;
            const b = ring[(k + 1) % ring.length]!;
            if (Math.hypot(b.xMm - a.xMm, b.yMm - a.yMm) < 1e-9) continue;
            writeLine(ctx, a.xMm, a.yMm, b.xMm, b.yMm, 2 * maskExp, side.mask);
          }
        }
      }
    }
    // 锡膏：仅 SMD 器件铜区（AD004 L2）；通孔安装孔 Region（AD005 MP）金标无 Paste。
    // 任一手画 Mask/Paste AABB 命中则跳过（AD003 U400 仅画阻焊亦无 Paste）。
    if (
      side.paste &&
      pasteExp >= -1e-9 &&
      hasSmd &&
      !overlaps(manualAny, bb)
    ) {
      writeAreaRing(ctx, region.pts, side.paste, `altium_region_paste_${i}`, {
        isFilled: true,
        holes: region.holes,
      });
    }
  }
}