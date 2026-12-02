import { dbu, mapKicadLayer } from "../layers";
import { resolveBoardText } from "../scanUtil";
import {
  TableId,
  WriteCtx,
  addRootNode,
} from "./context";

const SOURCE_LINE = 2;
const SOURCE_PATH = 3;
const SOURCE_CIRCLE = 4;

export function writeGraphicsLines(ctx: WriteCtx): void {
  const { src: board, edit, copper, parentByRef, stats } = ctx;
  let lineWritten = 0;
  let skipped = 0;
  for (const line of board.graphics) {
    if (line.layer.toLowerCase() === "edge.cuts") continue;
    const layerId = mapKicadLayer(line.layer, copper);
    if (layerId === undefined) {
      skipped++;
      continue;
    }
    const minX = Math.min(line.x1Mm, line.x2Mm);
    const minY = Math.min(line.y1Mm, line.y2Mm);
    const maxX = Math.max(line.x1Mm, line.x2Mm);
    const maxY = Math.max(line.y1Mm, line.y2Mm);
    const pathId = edit.nextId("graphic_path", TableId.GraphicPath);
    edit.table("graphic_path").add({
      id: pathId,
      layer_id: String(layerId),
      source_shape_type: String(SOURCE_LINE),
      usage_raw: line.layer,
      origin_x_mm: String(dbu(minX)),
      origin_y_mm: String(dbu(minY)),
      width_mm: String(dbu(maxX - minX)),
      height_mm: String(dbu(maxY - minY)),
      line_width_mm: String(dbu(line.widthMm > 0 ? line.widthMm : 0.15)),
      is_closed: "",
    });
    const segId = edit.nextId(
      "graphic_path_segment",
      TableId.GraphicPathSegment,
    );
    edit.table("graphic_path_segment").add({
      id: segId,
      graphic_path_id: pathId,
      seq_no: "0",
      segment_type: "1",
      x1_mm: String(dbu(line.x1Mm)),
      y1_mm: String(dbu(line.y1Mm)),
      x2_mm: String(dbu(line.x2Mm)),
      y2_mm: String(dbu(line.y2Mm)),
    });
    const parent = line.ownerRef ? parentByRef.get(line.ownerRef) : undefined;
    edit.addNode(pathId, parent ?? "0");
    lineWritten++;
  }
  stats.lineWritten = lineWritten;
  if (skipped) stats.notes.push(`图形线跳过未知层 ${skipped} 条。`);
}

export function writeGraphicsExtras(ctx: WriteCtx): void {
  const { src: board, edit, copper, parentByRef, stats } = ctx;
  let arcWritten = 0;
  let circleWritten = 0;
  let labelWritten = 0;

  for (const arc of board.arcs) {
    if (arc.layer.toLowerCase() === "edge.cuts") continue;
    const layerId = mapKicadLayer(arc.layer, copper);
    if (layerId === undefined || !(arc.radiusMm > 0)) continue;
    const minX = Math.min(arc.x1Mm, arc.x2Mm, arc.cxMm - arc.radiusMm);
    const minY = Math.min(arc.y1Mm, arc.y2Mm, arc.cyMm - arc.radiusMm);
    const maxX = Math.max(arc.x1Mm, arc.x2Mm, arc.cxMm + arc.radiusMm);
    const maxY = Math.max(arc.y1Mm, arc.y2Mm, arc.cyMm + arc.radiusMm);
    const pathId = edit.nextId("graphic_path", TableId.GraphicPath);
    edit.table("graphic_path").add({
      id: pathId,
      layer_id: String(layerId),
      source_shape_type: String(SOURCE_PATH),
      usage_raw: arc.layer,
      origin_x_mm: String(dbu(minX)),
      origin_y_mm: String(dbu(minY)),
      width_mm: String(dbu(maxX - minX)),
      height_mm: String(dbu(maxY - minY)),
      line_width_mm: String(dbu(arc.widthMm > 0 ? arc.widthMm : 0.15)),
    });
    const segId = edit.nextId(
      "graphic_path_segment",
      TableId.GraphicPathSegment,
    );
    edit.table("graphic_path_segment").add({
      id: segId,
      graphic_path_id: pathId,
      seq_no: "0",
      segment_type: "2",
      x1_mm: String(dbu(arc.x1Mm)),
      y1_mm: String(dbu(arc.y1Mm)),
      x2_mm: String(dbu(arc.x2Mm)),
      y2_mm: String(dbu(arc.y2Mm)),
      cx_mm: String(dbu(arc.cxMm)),
      cy_mm: String(dbu(arc.cyMm)),
      radius_mm: String(dbu(arc.radiusMm)),
      clockwise: arc.clockwise ? "1" : "0",
    });
    const parent = arc.ownerRef ? parentByRef.get(arc.ownerRef) : undefined;
    edit.addNode(pathId, parent ?? "0");
    arcWritten++;
  }

  for (const circle of board.circles) {
    if (circle.layer.toLowerCase() === "edge.cuts") continue;
    const layerId = mapKicadLayer(circle.layer, copper);
    if (layerId === undefined || !(circle.radiusMm > 0)) continue;
    const pathId = edit.nextId("graphic_path", TableId.GraphicPath);
    edit.table("graphic_path").add({
      id: pathId,
      layer_id: String(layerId),
      source_shape_type: String(SOURCE_CIRCLE),
      usage_raw: circle.layer,
      origin_x_mm: String(dbu(circle.cxMm - circle.radiusMm)),
      origin_y_mm: String(dbu(circle.cyMm - circle.radiusMm)),
      width_mm: String(dbu(circle.radiusMm * 2)),
      height_mm: String(dbu(circle.radiusMm * 2)),
      line_width_mm: String(dbu(circle.widthMm > 0 ? circle.widthMm : 0.15)),
      is_closed: "1",
    });
    const segId = edit.nextId(
      "graphic_path_segment",
      TableId.GraphicPathSegment,
    );
    edit.table("graphic_path_segment").add({
      id: segId,
      graphic_path_id: pathId,
      seq_no: "0",
      segment_type: "3",
      x1_mm: String(dbu(circle.cxMm)),
      y1_mm: String(dbu(circle.cyMm)),
      x2_mm: String(dbu(circle.cxMm + circle.radiusMm)),
      y2_mm: String(dbu(circle.cyMm)),
      cx_mm: String(dbu(circle.cxMm)),
      cy_mm: String(dbu(circle.cyMm)),
      radius_mm: String(dbu(circle.radiusMm)),
    });
    const parent = circle.ownerRef
      ? parentByRef.get(circle.ownerRef)
      : undefined;
    edit.addNode(pathId, parent ?? "0");
    circleWritten++;
  }

  for (const poly of board.polys) {
    if (poly.layer.toLowerCase() === "edge.cuts") continue;
    const layerId = mapKicadLayer(poly.layer, copper);
    if (layerId === undefined || poly.pts.length < 2) continue;
    let minX = poly.pts[0].xMm;
    let minY = poly.pts[0].yMm;
    let maxX = minX;
    let maxY = minY;
    for (const p of poly.pts) {
      minX = Math.min(minX, p.xMm);
      minY = Math.min(minY, p.yMm);
      maxX = Math.max(maxX, p.xMm);
      maxY = Math.max(maxY, p.yMm);
    }
    const pathId = edit.nextId("graphic_path", TableId.GraphicPath);
    edit.table("graphic_path").add({
      id: pathId,
      layer_id: String(layerId),
      source_shape_type: String(SOURCE_PATH),
      usage_raw: poly.layer,
      origin_x_mm: String(dbu(minX)),
      origin_y_mm: String(dbu(minY)),
      width_mm: String(dbu(maxX - minX)),
      height_mm: String(dbu(maxY - minY)),
      line_width_mm: String(dbu(poly.widthMm > 0 ? poly.widthMm : 0.12)),
      is_closed: "1",
    });
    for (let i = 0; i < poly.pts.length; i++) {
      const a = poly.pts[i];
      const b = poly.pts[(i + 1) % poly.pts.length];
      const segId = edit.nextId(
        "graphic_path_segment",
        TableId.GraphicPathSegment,
      );
      edit.table("graphic_path_segment").add({
        id: segId,
        graphic_path_id: pathId,
        seq_no: String(i),
        segment_type: b.isArc ? "2" : "1",
        x1_mm: String(dbu(a.xMm)),
        y1_mm: String(dbu(a.yMm)),
        x2_mm: String(dbu(b.xMm)),
        y2_mm: String(dbu(b.yMm)),
        cx_mm: b.isArc ? String(dbu(b.cxMm)) : "",
        cy_mm: b.isArc ? String(dbu(b.cyMm)) : "",
        radius_mm: b.isArc ? String(dbu(b.radiusMm)) : "",
        clockwise: b.isArc && b.clockwise ? "1" : "",
      });
    }
    const parent = poly.ownerRef ? parentByRef.get(poly.ownerRef) : undefined;
    edit.addNode(pathId, parent ?? "0");
  }

  for (const text of board.texts) {
    const layerId = mapKicadLayer(text.layer, copper);
    if (layerId === undefined) continue;
    const display = text.ownerRef
      ? text.text
      : resolveBoardText(text.text, board.sheet, board.sourcePath);
    if (!display.trim()) continue;
    const labelId = edit.nextId("graphic_label", TableId.GraphicLabel);
    const height = dbu(text.heightMm > 0 ? text.heightMm : 1);
    const width =
      text.charWidthMm > 0 ? dbu(text.charWidthMm) : height;
    edit.table("graphic_label").add({
      id: labelId,
      layer_id: String(layerId),
      origin_x_mm: String(dbu(text.xMm)),
      origin_y_mm: String(dbu(text.yMm)),
      font_family: "StrokeSans",
      font_type: "stroke",
      stroke_font: "sansserif",
      stroke_width_mm: String(dbu(text.thicknessMm > 0 ? text.thicknessMm : 0.15)),
      is_designator: text.isDesignator ? "1" : "",
      font_size_mm: String(height),
      text_width_mm: String(width),
      text_height_mm: String(height),
      text_align: text.textAlign || "center",
      text_baseline: text.textBaseline || "middle",
      origin_type: "top_left",
      orientation: "horizontal",
      text: display,
      rotation_deg: String(text.angleDeg || 0),
      is_mirrored: text.mirrored ? "1" : "",
      is_inverted: text.knockout ? "1" : "",
      properties_json: JSON.stringify({
        thicknessMm: Number(text.thicknessMm.toFixed(4)),
        kicadMultiline: false,
        kicadMirror: !!text.mirrored,
      }),
    });
    const parent = text.ownerRef ? parentByRef.get(text.ownerRef) : undefined;
    edit.addNode(labelId, parent ?? "0");
    labelWritten++;
  }

  stats.arcWritten = arcWritten;
  stats.circleWritten = circleWritten;
  stats.labelWritten = labelWritten;
}
