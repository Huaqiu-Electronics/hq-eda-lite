import type { AltiumBoard, AltiumLine, AltiumPt } from "../types.js";
import { LayerType, mapAltiumLayerId, mmToStore } from "../layers.js";
import { TableId, WriteCtx } from "./context.js";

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
  for (const line of src.lines) {
    const layerId = mapAltiumLayerId(line.altiumLayer, copper);
    if (layerId == null) continue;
    writeLine(ctx, line.x1Mm, line.y1Mm, line.x2Mm, line.y2Mm, line.widthMm, layerId);
  }

  for (const arc of src.arcs) {
    const layerId = mapAltiumLayerId(arc.altiumLayer, copper);
    if (layerId == null || !(arc.radiusMm > 0)) continue;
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
    const layerId = mapAltiumLayerId(text.altiumLayer, copper);
    if (layerId == null) continue;
    const labelId = ctx.board.nextId("graphic_label", TableId.GraphicLabel);
    const fsz = mmToStore(text.heightMm > 0 ? text.heightMm : 1);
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
      font_family: text.fontFamily || "",
      text_align: text.textAlign || "",
      text_baseline: text.textBaseline || "",
      is_designator: text.isDesignator ? "1" : "0",
      is_comment: text.isComment ? "1" : "0",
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
    widthMm: 0.15,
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

export function writeBoardOutline(ctx: WriteCtx, src: AltiumBoard): void {
  const outlineLayer = LayerType.Outline;
  const cutouts = src.regions.filter((r) => r.boardCutout && r.pts.length >= 3);
  if (cutouts.length) {
    for (const region of cutouts) {
      writeAreaRing(ctx, region.pts, outlineLayer, "board_cutout");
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
  },
): string | undefined {
  let ring = pts;
  if (ring.length >= 2) {
    const a = ring[0]!;
    const b = ring[ring.length - 1]!;
    if (Math.hypot(a.xMm - b.xMm, a.yMm - b.yMm) < 1e-6) ring = ring.slice(0, -1);
  }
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
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    const sid = ctx.board.nextId("area_figure_segment", TableId.AreaFigureSegment);
    const row: Record<string, string> = {
      id: sid,
      contour_id: cid,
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
  return figId;
}

/** ComponentBodies / ShapeBased → area_figure (figure_type=5 package_geometry). */
export function writeBodies(ctx: WriteCtx, src: AltiumBoard): void {
  const copper = ctx.copper;
  let written = 0;
  let skipped = 0;
  for (let i = 0; i < src.bodies.length; i++) {
    const body = src.bodies[i]!;
    if (body.pts.length < 3) {
      skipped++;
      continue;
    }
    const layerId = mapAltiumLayerId(body.altiumLayer, copper);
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

export function writeKeepoutAreas(ctx: WriteCtx, src: AltiumBoard): void {
  const copper = ctx.copper;
  for (const region of src.regions) {
    if (!region.keepout || region.boardCutout) continue;
    const layerId =
      mapAltiumLayerId(region.altiumLayer, copper) ?? LayerType.Keepout1;
    writeAreaRing(ctx, region.pts, layerId, region.name || "keepout");
    ctx.stats.keepoutWritten++;
  }
  for (const fill of src.fills) {
    if (!fill.keepout) continue;
    const layerId =
      mapAltiumLayerId(fill.altiumLayer, copper) ?? LayerType.Keepout1;
    writeLine(
      ctx,
      fill.x1Mm,
      fill.y1Mm,
      fill.x2Mm,
      fill.y2Mm,
      0.15,
      layerId,
    );
  }
}