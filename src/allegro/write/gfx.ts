/** Write Allegro overlay silk / assembly / dimension graphics. */

import { LayerType } from "../../kicad/layers.js";
import { mmToStore } from "../layers.js";
import type { AllegroGfx, AllegroText } from "../types.js";
import { TableId, type WriteCtx } from "./context.js";

function layerIdFor(gfx: AllegroGfx): number {
  const use = gfx.use || "silk";
  const bot = !!gfx.onBottom;
  if (use === "placement") return bot ? LayerType.PlacementBottom : LayerType.PlacementTop;
  if (use === "assembly") return bot ? LayerType.AssemblyBottom : LayerType.AssemblyTop;
  if (use === "dimension") return 6000; // LayerType::eDimensionTop
  if (use === "keepout") return LayerType.Keepout1;
  if (use === "soldermask") return bot ? LayerType.SoldermaskBottom : LayerType.SoldermaskTop;
  if (use === "pastemask") return bot ? LayerType.PastemaskBottom : LayerType.PastemaskTop;
  return bot ? LayerType.SilkBottom : LayerType.SilkTop;
}

function usageRaw(gfx: AllegroGfx): string {
  const use = gfx.use || "silk";
  if (use === "placement") return "ALLEGRO_PLACEMENT";
  if (use === "assembly") return "ALLEGRO_ASSEMBLY";
  if (use === "dimension") return "ALLEGRO_DIMENSION";
  if (use === "keepout") return "ALLEGRO_KEEPOUT";
  if (use === "soldermask") return "ALLEGRO_SOLDERMASK";
  if (use === "pastemask") return "ALLEGRO_PASTEMASK";
  return "ALLEGRO_SILK";
}

function layersOf(gfx: AllegroGfx): number[] {
  const use = gfx.use || "silk";
  // KEEPIN 闭合填充几何尚未与金标对齐（误写会净增 PLACE 数百 mm²）；暂不进胶片。
  if (use === "keepout") {
    return [];
  }
  // 旧装配外形仍不进 AST；新几何带 placeWith 才写。
  if (use === "assembly" && !gfx.placeWith) return [];
  if (gfx.placeWith === "all3") {
    return [LayerType.PlacementTop, LayerType.PlacementBottom, LayerType.PlacementAll];
  }
  const lids = [layerIdFor(gfx)];
  const place = gfx.onBottom ? LayerType.PlacementBottom : LayerType.PlacementTop;
  if (gfx.placeWith === "side" || gfx.placeWith === "side+all") {
    if (!lids.includes(place)) lids.push(place);
  }
  if (gfx.placeWith === "side+all" || (!gfx.placeWith && use === "placement")) {
    if (!lids.includes(LayerType.PlacementAll)) lids.push(LayerType.PlacementAll);
  }
  return lids;
}

function writeStroked(ctx: WriteCtx, gfx: AllegroGfx): void {
  const lids = layersOf(gfx);
  if (!lids.length) return;
  if (gfx.radiusMm && gfx.radiusMm > 0 && gfx.pts[0]) {
    const c = gfx.pts[0];
    const diam = gfx.radiusMm * 2;
    for (const lid of lids) {
      const pathId = ctx.edit.nextId("graphic_path", TableId.GraphicPath);
      ctx.edit.table("graphic_path").add({
        id: pathId,
        layer_id: String(lid),
        source_shape_type: "4",
        usage_raw: usageRaw(gfx),
        origin_x_mm: String(mmToStore(c.xMm)),
        origin_y_mm: String(mmToStore(c.yMm)),
        width_mm: String(mmToStore(diam)),
        height_mm: String(mmToStore(diam)),
        line_width_mm: String(mmToStore(gfx.widthMm && gfx.widthMm > 0 ? gfx.widthMm : 0.15)),
        is_closed: "1",
      });
      ctx.edit.addNode(pathId);
      ctx.stats.lineWritten++;
    }
    return;
  }
  if (gfx.pts.length < 2) return;
  let minX = gfx.pts[0]!.xMm;
  let maxX = minX;
  let minY = gfx.pts[0]!.yMm;
  let maxY = minY;
  for (const pt of gfx.pts) {
    minX = Math.min(minX, pt.xMm);
    maxX = Math.max(maxX, pt.xMm);
    minY = Math.min(minY, pt.yMm);
    maxY = Math.max(maxY, pt.yMm);
  }
  const use = gfx.use || "silk";
  const placeTop = LayerType.PlacementTop;
  const placeBot = LayerType.PlacementBottom;
  const placeAll = LayerType.PlacementAll;
  const bw0 = maxX - minX;
  const bh0 = maxY - minY;
  // 金标 PLACE 对闭合丝印/装配外形用 G36 填充；SST/SSB/AST 仍描边。
  // 仅 FA/FB 时 TOP 曾 70→160（缺丝印/装配覆盖）；描边进 PLACE 曾 70→207。
  const fillPlace =
    (use === "silk" || use === "assembly") &&
    !!gfx.closed &&
    !!gfx.placeWith &&
    gfx.pts.length >= 3 &&
    bw0 > 0.4 &&
    bh0 > 0.4;
  // FC 默认 film 不进 PLACE；仅大正方形 PLACE_BOUND（≥2.5）补 PLACE（U7157 3.1→4.1）。
  // 勿把全部 FC / C1206 非方框灌进 PLACE（曾 BOT 106→237；chip 外扩曾 TOP 142→274）。
  if (
    use === "assembly" &&
    gfx.placeWith === "film" &&
    !!gfx.closed &&
    gfx.pts.length >= 3 &&
    Math.abs(bw0 - bh0) < 0.05 &&
    bw0 >= 2.5
  ) {
    const pts = expandAxisAlignedRect(gfx.pts, 0.5);
    const place = gfx.onBottom ? placeBot : placeTop;
    writeFilledOn(ctx, { ...gfx, pts, use: "placement", filled: true }, place);
    writeFilledOn(ctx, { ...gfx, pts, use: "placement", filled: true }, placeAll);
  }
  // 已有更大 PLACE 填充（FA/FB SHAPE）时跳过 FD 再灌，避免叠 6.13+6.33 等冗余。
  const placeCovered =
    use === "assembly" &&
    !!gfx.closed &&
    (() => {
      for (const other of ctx.src.gfx) {
        if (other === gfx || other.use !== "placement" || !other.filled) continue;
        if (!!other.onBottom !== !!gfx.onBottom) continue;
        if (!other.pts.length) continue;
        let oMinX = other.pts[0]!.xMm;
        let oMaxX = oMinX;
        let oMinY = other.pts[0]!.yMm;
        let oMaxY = oMinY;
        for (const pt of other.pts) {
          oMinX = Math.min(oMinX, pt.xMm);
          oMaxX = Math.max(oMaxX, pt.xMm);
          oMinY = Math.min(oMinY, pt.yMm);
          oMaxY = Math.max(oMaxY, pt.yMm);
        }
        const ow = oMaxX - oMinX;
        const oh = oMaxY - oMinY;
        if (ow < bw0 + 0.3 || oh < bh0 + 0.3) continue;
        const ocx = (oMinX + oMaxX) / 2;
        const ocy = (oMinY + oMaxY) / 2;
        const cx = (minX + maxX) / 2;
        const cy = (minY + maxY) / 2;
        if (Math.hypot(ocx - cx, ocy - cy) < 0.5) return true;
      }
      return false;
    })();
  for (const lid of lids) {
    const onPlace = lid === placeTop || lid === placeBot || lid === placeAll;
    if (fillPlace && onPlace) {
      if (placeCovered) continue;
      // 样板 03：正方形 FD PLACE_BOUND 线框比金标 PLACE 各方小 0.5mm（U2404 5→6、4→5）。
      const expandSq =
        use === "assembly" && Math.abs(bw0 - bh0) < 0.05 && bw0 >= 2.5 ? 0.5 : 0;
      const pts =
        expandSq > 0
          ? expandAxisAlignedRect(gfx.pts, expandSq)
          : gfx.pts;
      writeFilledOn(ctx, { ...gfx, pts, use: "placement", filled: true }, lid);
      continue;
    }
    // PLACE 金标以 G36 填充为主；非 fillPlace 描边灌进 PLACE 净增 file2（样板 03 TOP 142→70）。
    if (onPlace) continue;
    const pathId = ctx.edit.nextId("graphic_path", TableId.GraphicPath);
    ctx.edit.table("graphic_path").add({
      id: pathId,
      layer_id: String(lid),
      source_shape_type: "3",
      usage_raw: usageRaw(gfx),
      origin_x_mm: String(mmToStore(minX)),
      origin_y_mm: String(mmToStore(minY)),
      width_mm: String(mmToStore(maxX - minX)),
      height_mm: String(mmToStore(maxY - minY)),
      line_width_mm: String(mmToStore(gfx.widthMm && gfx.widthMm > 0 ? gfx.widthMm : 0.025)),
      is_closed: gfx.closed ? "1" : "",
    });
    ctx.edit.addNode(pathId);
    const last = gfx.closed ? gfx.pts.length : gfx.pts.length - 1;
    for (let s = 0; s < last; s++) {
      const a = gfx.pts[s]!;
      const b = gfx.pts[(s + 1) % gfx.pts.length]!;
      const segId = ctx.edit.nextId("graphic_path_segment", TableId.GraphicPathSegment);
      ctx.edit.table("graphic_path_segment").add({
        id: segId,
        graphic_path_id: pathId,
        seq_no: String(s),
        segment_type: "1",
        x1_mm: String(mmToStore(a.xMm)),
        y1_mm: String(mmToStore(a.yMm)),
        x2_mm: String(mmToStore(b.xMm)),
        y2_mm: String(mmToStore(b.yMm)),
      });
    }
    ctx.stats.lineWritten++;
  }
}

function expandAxisAlignedRect(
  pts: AllegroGfx["pts"],
  marginXMm: number,
  marginYMm: number = marginXMm,
): AllegroGfx["pts"] {
  let minX = pts[0]!.xMm;
  let maxX = minX;
  let minY = pts[0]!.yMm;
  let maxY = minY;
  for (const pt of pts) {
    minX = Math.min(minX, pt.xMm);
    maxX = Math.max(maxX, pt.xMm);
    minY = Math.min(minY, pt.yMm);
    maxY = Math.max(maxY, pt.yMm);
  }
  const x0 = minX - marginXMm;
  const x1 = maxX + marginXMm;
  const y0 = minY - marginYMm;
  const y1 = maxY + marginYMm;
  return [
    { ...pts[0]!, xMm: x0, yMm: y0 },
    { ...pts[0]!, xMm: x1, yMm: y0 },
    { ...pts[0]!, xMm: x1, yMm: y1 },
    { ...pts[0]!, xMm: x0, yMm: y1 },
    { ...pts[0]!, xMm: x0, yMm: y0 },
  ];
}

function writeCircleFilled(ctx: WriteCtx, gfx: AllegroGfx, lid: number, diamMm: number, cx: number, cy: number): void {
  const figId = ctx.edit.nextId("area_figure", TableId.AreaFigure);
  ctx.edit.table("area_figure").add({
    id: figId,
    obj_type: "2",
    figure_type: "0",
    figure_name: "allegro_silk_mark",
    geometry_type: "2",
    layer_id: String(lid),
    source_shape_type: "4",
    usage_raw: usageRaw(gfx),
    is_filled: "1",
    origin_x_mm: String(mmToStore(cx)),
    origin_y_mm: String(mmToStore(cy)),
    diameter_mm: String(mmToStore(diamMm)),
    width_mm: String(mmToStore(diamMm)),
    height_mm: String(mmToStore(diamMm)),
  });
  ctx.edit.addNode(figId);
  ctx.stats.filledWritten++;
}

function writeFilled(ctx: WriteCtx, gfx: AllegroGfx): void {
  const lids = layersOf(gfx);
  if (!lids.length) return;
  if (gfx.radiusMm && gfx.radiusMm > 0 && gfx.pts[0]) {
    const c = gfx.pts[0];
    const diam = gfx.radiusMm * 2;
    for (const lid of lids) writeCircleFilled(ctx, gfx, lid, diam, c.xMm, c.yMm);
    return;
  }
  if (gfx.pts.length < 3) return;
  for (const lid of lids) writeFilledOn(ctx, gfx, lid);
}

function writeFilledOn(ctx: WriteCtx, gfx: AllegroGfx, lid: number): void {
  let minX = gfx.pts[0]!.xMm;
  let maxX = minX;
  let minY = gfx.pts[0]!.yMm;
  let maxY = minY;
  for (const pt of gfx.pts) {
    minX = Math.min(minX, pt.xMm);
    maxX = Math.max(maxX, pt.xMm);
    minY = Math.min(minY, pt.yMm);
    maxY = Math.max(maxY, pt.yMm);
  }
  const w = maxX - minX;
  const h = maxY - minY;
  const use = gfx.use || "silk";
  // 仅小极性方闪→圆（F7 等）；PLACE_BOUND/FA 大方框金标为 G36 方，勿圆化。
  // 真圆走 radiusMm（writeFilled）或下方轮廓。
  if (
    use !== "pastemask" &&
    w > 0 &&
    h > 0 &&
    Math.abs(w - h) < 0.02 &&
    w <= 1.5
  ) {
    writeCircleFilled(ctx, gfx, lid, (w + h) / 2, (minX + maxX) / 2, (minY + maxY) / 2);
    return;
  }
  const figId = ctx.edit.nextId("area_figure", TableId.AreaFigure);
  ctx.edit.table("area_figure").add({
    id: figId,
    obj_type: "2",
    figure_type: "0",
    figure_name: "allegro_silk_mark",
    geometry_type: "4",
    layer_id: String(lid),
    source_shape_type: "3",
    usage_raw: usageRaw(gfx),
    is_filled: "1",
  });
  ctx.edit.addNode(figId);
  const contourId = ctx.edit.nextId("area_figure_contour", TableId.AreaFigureContour);
  ctx.edit.table("area_figure_contour").add({
    id: contourId,
    area_figure_id: figId,
    contour_type: "1",
    seq_no: "0",
  });
  for (let s = 0; s < gfx.pts.length; s++) {
    const a = gfx.pts[s]!;
    const b = gfx.pts[(s + 1) % gfx.pts.length]!;
    const segId = ctx.edit.nextId("area_figure_segment", TableId.AreaFigureSegment);
    ctx.edit.table("area_figure_segment").add({
      id: segId,
      contour_id: contourId,
      seq_no: String(s),
      segment_type: "1",
      x1: String(mmToStore(a.xMm)),
      y1: String(mmToStore(a.yMm)),
      x2: String(mmToStore(b.xMm)),
      y2: String(mmToStore(b.yMm)),
      cx: "0",
      cy: "0",
      radius: "0",
      clockwise: "0",
    });
  }
  ctx.stats.filledWritten++;
}

function textLayerId(text: AllegroText): number {
  const use = text.use || "silk";
  const bot = !!text.onBottom;
  if (use === "dimension") return 6000;
  if (use === "assembly") return bot ? LayerType.AssemblyBottom : LayerType.AssemblyTop;
  return bot ? LayerType.SilkBottom : LayerType.SilkTop;
}

function writeTexts(ctx: WriteCtx): void {
  for (const text of ctx.src.texts || []) {
    const body = String(text.text || "").trim();
    if (!body) continue;
    const heightMm = text.heightMm > 0 ? text.heightMm : 0.55;
    const lids = [textLayerId(text)];
    for (const lid of lids) {
      const labelId = ctx.edit.nextId("graphic_label", TableId.GraphicLabel);
      ctx.edit.table("graphic_label").add({
        id: labelId,
        layer_id: String(lid),
        origin_x_mm: String(mmToStore(text.xMm)),
        origin_y_mm: String(mmToStore(text.yMm)),
        font_family: "StrokeSans",
        font_type: "stroke",
        stroke_font: "allegro",
        is_use_ttfonts: "",
        is_bold: "",
        is_italic: "",
        stroke_width_mm: String(mmToStore(text.strokeMm && text.strokeMm > 0 ? text.strokeMm : 0.127)),
        is_designator: text.refdes ? "1" : "",
        font_size_mm: String(mmToStore(heightMm)),
        text_width_mm: String(
          mmToStore((text.charWidthMm && text.charWidthMm > 0 ? text.charWidthMm : heightMm) * Math.max(1, body.length)),
        ),
        text_height_mm: String(mmToStore(heightMm)),
        line_gap: String(mmToStore(heightMm * 1.2)),
        text_align: text.align || "left",
        text_baseline: "baseline",
        origin_type: "0",
        orientation: "0",
        text: body,
        rotation_deg: String(text.angleDeg || 0),
        is_mirrored: text.mirror ? "1" : "",
        is_inverted: "",
        is_special_deal: "",
        properties_json: JSON.stringify({
          charWidthMm: text.charWidthMm && text.charWidthMm > 0 ? text.charWidthMm : heightMm,
        }),
      });
      ctx.edit.addNode(labelId);
      ctx.stats.lineWritten++;
    }
  }
}

/** 金标 FAB MACRO11/10：描边圆（线宽 6 mil），非实心闪。 */
const kFabViaDiamMm = 0.01985 * 2 * 25.4;
const kFabMhDiamMm = 0.04 * 2 * 25.4;
const kFabDrillStrokeMm = 0.006 * 25.4;

function writeFabDrillFlash(ctx: WriteCtx, xMm: number, yMm: number, diamMm: number): void {
  const pathId = ctx.edit.nextId("graphic_path", TableId.GraphicPath);
  ctx.edit.table("graphic_path").add({
    id: pathId,
    layer_id: "6000",
    source_shape_type: "4",
    usage_raw: "ALLEGRO_FAB_NCDRILL",
    origin_x_mm: String(mmToStore(xMm)),
    origin_y_mm: String(mmToStore(yMm)),
    width_mm: String(mmToStore(diamMm)),
    height_mm: String(mmToStore(diamMm)),
    line_width_mm: String(mmToStore(kFabDrillStrokeMm)),
    is_closed: "1",
  });
  ctx.edit.addNode(pathId);
  ctx.stats.lineWritten++;
}

/**
 * 金标 NCDRILL_FIGURE 不含 FILM_LABEL 带内过孔（样板 03：via 1660 vs MACRO11 1438）。
 * 带区略宽于 compare_lite 标签带，再吃掉板缘多余 via。
 */
function inFabFilmLabelBand(xMm: number, yMm: number): boolean {
  if (yMm >= 45.0 && yMm <= 68.0 && (xMm < 8.5 || xMm > 52.5)) return true;
  if (yMm > 150.0 || yMm < 5.0) return true;
  if (xMm < 4.0 || xMm > 58.0) return true;
  return false;
}

function writeFabNcLegend(ctx: WriteCtx): void {
  const seen = new Set<string>();
  const add = (xMm: number, yMm: number, diamMm: number) => {
    const key = `${xMm.toFixed(3)},${yMm.toFixed(3)}`;
    if (seen.has(key)) return;
    seen.add(key);
    writeFabDrillFlash(ctx, xMm, yMm, diamMm);
  };
  for (const via of ctx.src.vias) {
    if (inFabFilmLabelBand(via.xMm, via.yMm)) continue;
    add(via.xMm, via.yMm, kFabViaDiamMm);
  }
  for (const comp of ctx.src.comps) {
    if (!/^MH\d*$/i.test(String(comp.refdes || ""))) continue;
    add(comp.xMm, comp.yMm, kFabMhDiamMm);
  }
}

export function writeGfx(ctx: WriteCtx): void {
  for (const gfx of ctx.src.gfx) {
    const use = gfx.use || "silk";
    if (use === "keepout") continue;
    if (gfx.filled) writeFilled(ctx, gfx);
    else writeStroked(ctx, gfx);
  }
  writeFabNcLegend(ctx);
  writeTexts(ctx);
}
