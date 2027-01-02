import type { AltiumArc, AltiumBoard, AltiumLine, AltiumPt, AltiumSheet } from "../types.js";
import { AltiumFontType, AltiumStrokeFont } from "../types.js";
import { isAltiumCopperLayer, LayerType, mapAltiumLayerId, mapKeepoutLayer, mmToStore } from "../layers.js";
import { TableId, WriteCtx } from "./context.js";
import { auToMmTrack } from "../util.js";
import { writeRoutedArc } from "./traces.js";
import { maskContour } from "./maskContour.js";
import { barcodeAreas, captionedBarcode } from "./barcode.js";
import { resolveFontId } from "./fonts.js";

const SOURCE_LINE = 2;
export const SOURCE_PATH = 3;
export const SOURCE_CIRCLE = 4;

export function writeLine(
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
    line_width_mm: String(mmToStore(widthMm > 0 ? widthMm : 0)),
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

/** 将丝印开弧按图纸原点投影。缺原点或投影退化时，由调用方保留源几何。 */
function projectOpenArc(arc: AltiumArc, sheet: AltiumSheet) {
  const origin = sheet.originAu;
  if (!origin || arc.keepout || (arc.altiumLayer !== 33 && arc.altiumLayer !== 34)) return;
  const au = (mm: number) => Math.round(mm * 10000 / 0.0254);
  const r = au(arc.radiusMm);
  const x = au(arc.cxMm) - origin.x;
  const y = au(arc.cyMm) - origin.y;
  // 同 V5 llround，先在源整数网格上构造两个端点，负半格远离零取整。
  const round = (v: number) => Math.sign(v) * Math.round(Math.abs(v));
  const offset = (deg: number) => {
    const a = deg * (Math.PI / 180);
    return { dx: round(r * Math.cos(a)), dy: round(r * Math.sin(a)) };
  };
  const start = offset(arc.startDeg);
  const end = offset(arc.endDeg);
  const x1 = sheet.xMm + auToMmTrack(x + start.dx);
  const y1 = sheet.yMm + auToMmTrack(y + start.dy);
  const x2 = sheet.xMm + auToMmTrack(x + end.dx);
  const y2 = sheet.yMm + auToMmTrack(y + end.dy);
  // IJ 是起点到圆心的向量，独立取整，不能用两个投影点相减。
  const i = auToMmTrack(-start.dx);
  const j = auToMmTrack(-start.dy);
  if ((x1 === x2 && y1 === y2) || (!i && !j)) return;
  return { x1, y1, x2, y2, cxMm: x1 + i, cyMm: y1 + j, radiusMm: Math.hypot(i, j) };
}

export function writeGraphics(ctx: WriteCtx, src: AltiumBoard): void {
  const copper = ctx.copper;
  const stackCu = src.stack.copper;
  for (const line of src.lines) {
    // 带铜层号的禁布直线仍是可见约束。按用途映射，不能把它写入铜片或 MultiLayer 板框。
    const isKeepout = line.keepout || line.altiumLayer === 56;
    const layerId = isKeepout ? mapKeepoutLayer(line.altiumLayer, copper, stackCu)
      : mapAltiumLayerId(line.altiumLayer, copper, stackCu);
    if (layerId == null) continue;
    writeLine(ctx, line.x1Mm, line.y1Mm, line.x2Mm, line.y2Mm, line.widthMm, layerId);
  }

  for (const source of src.arcs) {
    let arc = source;
    const origin = src.sheet.originAu;
    if (origin && arc.fullCircle && !arc.keepout && (arc.altiumLayer === 33 || arc.altiumLayer === 34)) {
      // 先投影最右端的起点与独立的半径，再还原正式圆心。保留小于绘图格的实体。
      const au = (mm: number) => Math.round(mm * 10000 / 0.0254);
      const r = au(arc.radiusMm);
      const radiusMm = auToMmTrack(r);
      if (radiusMm > 0) {
        arc = { ...source, radiusMm,
          cxMm: src.sheet.xMm + auToMmTrack(au(source.cxMm) + r - origin.x) - radiusMm,
          cyMm: src.sheet.yMm + auToMmTrack(au(source.cyMm) - origin.y) };
      }
    }
    const isKeepout = arc.keepout || arc.altiumLayer === 56;
    const layerId = isKeepout ? mapKeepoutLayer(arc.altiumLayer, copper, stackCu)
      : mapAltiumLayerId(arc.altiumLayer, copper, stackCu);
    if (layerId == null || !(arc.radiusMm > 0)) continue;
    // 禁布开弧与整圆均保留源几何和笔宽，只写入约束层。普通带网铜弧仍由走线独占。
    if (!isKeepout && writeRoutedArc(ctx, arc)) {
      ++ctx.stats.arcWritten;
      continue;
    }
    // Overlay 整圆 Arc：一律 graphic_path 暗描边（正式 WIDTH）。
    // 曾用 r≈1→altium_silk_clear（%LPC*%+环）对齐 AD004，属半径启发；
    // 多板真整圆远多于金标 LPC（AD057 8 vs 2、AD074 22 vs 4）→ 误挖丝印大面积。
    // AD005 r≪w 丝印点仍走 graphic_path；toGerbv strokeCirclePath 对 Altium 不自交收笔宽。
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
      const projected = projectOpenArc(arc, src.sheet);
      if (projected) {
        ({ x1, y1, x2, y2 } = projected);
        arc = { ...arc, cxMm: projected.cxMm, cyMm: projected.cyMm, radiusMm: projected.radiusMm };
      } else {
        x1 = arc.cxMm + arc.radiusMm * Math.cos(rad(arc.startDeg));
        y1 = arc.cyMm + arc.radiusMm * Math.sin(rad(arc.startDeg));
        x2 = arc.cxMm + arc.radiusMm * Math.cos(rad(arc.endDeg));
        y2 = arc.cyMm + arc.radiusMm * Math.sin(rad(arc.endDeg));
      }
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
      usage_raw: isKeepout ? "altium_keepout_arc" : "altium_arc",
      origin_x_mm: String(mmToStore(minX)),
      origin_y_mm: String(mmToStore(minY)),
      width_mm: String(mmToStore(maxX - minX)),
      height_mm: String(mmToStore(maxY - minY)),
      line_width_mm: String(mmToStore(arc.widthMm > 0 ? arc.widthMm : 0)),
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

  for (const original of src.texts) {
    let text = original;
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
    // 无墨区、无外框的零高丝印位号只保留器件属性。不能让默认字号把隐藏字重新画出来。
    if (text.heightMm === 0 && text.isDesignator && text.fmt.fontType === AltiumFontType.TrueType &&
        (text.altiumLayer === 33 || text.altiumLayer === 34) && !text.inverted && !text.invertedRect &&
        !text.inkSize && !text.boxWidthMm && !text.boxHeightMm) continue;
    // 零高笔划没有可绘制字形，不能由标签的默认字号生成新油墨。
    if (text.heightMm === 0 && text.fmt.fontType === AltiumFontType.Stroke) continue;
    // Internal Plane TTF：金标为负片暗绘 G36 开窗（AD013「2」/「B」），勿再屏蔽。
    const layerId = mapAltiumLayerId(text.altiumLayer, copper, stackCu);
    if (layerId == null) continue;
    let parent = ctx.compNodeByIndex.get(text.compIndex);
    if (text.fmt.fontType === AltiumFontType.Barcode) {
      // AD 定宽类型 2 的制造片使用 Code 128。固定框内静区占用码宽，
      // 自由码以源宽高为码区，正片无外加底板。屏幕显示的模块宽不能当作线宽。
      if (text.barcode.kind === 2 && text.barcode.renderMode === 1) {
        const b = text.barcode;
        const mx = b.inverted ? b.marginXMm : 0, my = b.inverted ? b.marginYMm : 0;
        const fixed = text.boxWidthMm > 0 && text.boxHeightMm > 0;
        text = { ...text, barcode: { ...b, kind: 1, minWMm: 0, marginXMm: mx, marginYMm: my,
          fullWMm: fixed ? text.boxWidthMm - 2 * mx : b.fullWMm,
          fullHMm: fixed ? text.boxHeightMm - 2 * my : b.fullHMm } };
      }
      const ink = barcodeAreas(text);
      for (const ring of ink) {
        writeAreaRing(ctx, ring, layerId, "altium_barcode", { isFilled: true, usageRaw: "altium_barcode" });
      }
      if (ink.length) continue;
      const code = captionedBarcode(text);
      if (!code) continue;
      // 码体是父对象，注字的原点是内框左下角，二者可独立编辑。
      const id = ctx.board.nextId("graphic_barcode", TableId.GraphicBarcode);
      const db = (mm: number) => String(mmToStore(mm));
      ctx.board.table("graphic_barcode").add({
        id, layerId: String(layerId), originXMm: db(text.xMm), originYMm: db(text.yMm),
        markKind: "0", barcodeType: String(text.barcode.kind + 1),
        barcodeName: text.barcode.kind === 0 ? "Code39" : "Code128", content: text.text,
        textHeightMm: db(text.heightMm), codeHeightMm: db(code.height),
        areaWidthMm: db(code.width), areaHeightMm: db(code.areaHeight),
        isInverted: text.barcode.inverted ? "1" : "0", showText: "1",
        rotationDeg: String(text.angleDeg), isMirrored: text.mirrored ? "1" : "0",
        fontFamily: text.barcode.fontName,
      });
      parent = ctx.board.addNode(id, parent ?? "0");
      text = code.label;
    }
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
      // 字号决定字形度量，独立墨区保留整行的实际宽高。
      text_width_mm: text.inkSize ? String(mmToStore(text.inkSize.widthMm)) : "",
      text_height_mm: String(text.inkSize ? mmToStore(text.inkSize.heightMm) : fsz),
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
      // 可折行框即使只有一行也保留排版能力，固定框的硬换行在正文中。
      is_mult_line: (text.invertedRect ? text.wrapInvertedText : text.text.includes("\n")) ? "1" : "0",
      // 角点为板坐标，不能用笔宽推导，零值也是有效的框角。
      box_left_mm: text.boxOrigin ? String(mmToStore(text.boxOrigin.xMm)) : "",
      box_bottom_mm: text.boxOrigin ? String(mmToStore(text.boxOrigin.yMm)) : "",
      box_width_mm: String(mmToStore(Math.max(0, text.boxWidthMm || 0))),
      box_height_mm: String(mmToStore(Math.max(0, text.boxHeightMm || 0))),
      // Mark Altium so Gerber export can avoid KiCad Newstroke/pen clamp.
      properties_json: JSON.stringify({ source: "altium" }),
    });
    ctx.board.addNode(labelId, parent ?? "0");
    ctx.stats.labelWritten++;
  }

  // Dimensions6 的线性标注要同时留下测量线和数值。Lite 先前只解析 board.dims，
  // 全层显示因此缺 User Layer 上的尺寸，画布也比 V5 小（AD0175）。
  for (const dim of src.dims) {
    const layerId = mapAltiumLayerId(dim.altiumLayer, copper, stackCu);
    if (layerId == null) continue;
    const minX = Math.min(dim.ref0XMm, dim.ref1XMm);
    const minY = Math.min(dim.ref0YMm, dim.ref1YMm);
    const maxX = Math.max(dim.ref0XMm, dim.ref1XMm);
    const maxY = Math.max(dim.ref0YMm, dim.ref1YMm);
    const pathId = ctx.board.nextId("graphic_path", TableId.GraphicPath);
    ctx.board.table("graphic_path").add({
      id: pathId,
      layer_id: String(layerId),
      source_shape_type: String(SOURCE_LINE),
      usage_raw: "altium_dim",
      origin_x_mm: String(mmToStore(dim.ref0XMm)),
      origin_y_mm: String(mmToStore(dim.ref0YMm)),
      width_mm: String(mmToStore(maxX - minX)),
      height_mm: String(mmToStore(maxY - minY)),
      line_width_mm: String(mmToStore(dim.lineWidthMm > 0 ? dim.lineWidthMm : 0.25)),
      is_closed: "",
    });
    const segId = ctx.board.nextId("graphic_path_segment", TableId.GraphicPathSegment);
    ctx.board.table("graphic_path_segment").add({
      id: segId,
      graphic_path_id: pathId,
      seq_no: "0",
      segment_type: "1",
      x1_mm: String(mmToStore(dim.ref0XMm)),
      y1_mm: String(mmToStore(dim.ref0YMm)),
      x2_mm: String(mmToStore(dim.ref1XMm)),
      y2_mm: String(mmToStore(dim.ref1YMm)),
    });
    ctx.board.addNode(pathId);
    ctx.stats.lineWritten++;

    const labelText = dim.label.trim() || "dim";
    const labelId = ctx.board.nextId("graphic_label", TableId.GraphicLabel);
    const fsz = mmToStore(dim.heightMm > 0 ? dim.heightMm : 1);
    ctx.board.table("graphic_label").add({
      id: labelId,
      layer_id: String(layerId),
      text: labelText,
      origin_x_mm: String(mmToStore(dim.textXMm)),
      origin_y_mm: String(mmToStore(dim.textYMm)),
      font_size_mm: String(fsz),
      text_width_mm: "",
      text_height_mm: String(fsz),
      rotation_deg: "0",
      is_mirrored: "0",
      font_family: "Arial",
      font_type: "",
      stroke_font: "",
      font_id: "0",
      stroke_width_mm: "0",
      is_use_ttfonts: "0",
      text_align: "center",
      text_baseline: "middle",
      origin_type: "center",
      is_designator: "0",
      is_comment: "0",
      is_bold: "0",
      is_italic: "0",
      is_inverted: "0",
      is_inverted_rect: "0",
      is_mult_line: "0",
      box_left_mm: "0",
      box_bottom_mm: "0",
      box_width_mm: "0",
      box_height_mm: "0",
      properties_json: "",
    });
    ctx.board.addNode(labelId);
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
    // 图纸回退和显式板边共用 1 mil 的 Profile 描边，长度单位为毫米。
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

/**
 * 同一 Outline 层保存两种图元，板边按中心线描边，开槽按封闭区域填充。
 * boardCutout 表示属于板框层，boardOutline 在扫描时标明外边界来源。
 * 写入后仅依赖正式图元的类型和填充标志，不需要保留扫描器的角色字段。
 */
export function writeBoardOutline(ctx: WriteCtx, src: AltiumBoard): void {
  const outlineLayer = LayerType.Outline;
  // Board6 may also contain split stack regions. They are not routed holes.
  const hasProfile = src.regions.some(r => r.boardCutout && r.name === "BoardOutline" && r.pts.length >= 3);
  const cutouts = src.regions.filter(r => r.boardCutout && r.pts.length >= 3 &&
    !(hasProfile && /^Layer Stack Region(?:\s|$)/i.test(r.name || "")));
  // 保留源顶点和弧向，机械层图形与板框没有边的归属关系。
  for (const region of cutouts) {
    const isOuter = region.boardOutline === true;
    // 板边保留描边弧。填充槽用 Region 声明的弧分辨率成面，孔使用相反材料侧。
    const contour = (pts: AltiumPt[], hole: boolean) => isOuter ? pts :
      maskContour(pts, region.arcResolutionMm ?? 0.0127, src.sheet, hole);
    writeAreaRing(ctx, contour(region.pts, false), outlineLayer, isOuter ? "board_outline" : "board_cutout", {
      holes: region.holes.map(h => contour(h, true)),
      figureType: isOuter ? 3 : 0,
      isFilled: !isOuter,
    });
    ctx.stats.outlineWritten++;
  }
  // 只有槽的板仍需要图纸外框。槽也计入已写轮廓，不能在此覆写计数。
  if (cutouts.some((region) => region.boardOutline)) return;
  const lines = sheetOutlineLines(src);
  if (lines.length) {
    for (const line of lines) {
      writeLine(ctx, line.x1Mm, line.y1Mm, line.x2Mm, line.y2Mm, line.widthMm, outlineLayer);
    }
    ctx.stats.outlineWritten += lines.length;
  }
}

export function closeRing(pts: AltiumPt[]): AltiumPt[] {
  if (pts.length < 3) return [];
  let ring = pts;
  const a = ring[0]!;
  const b = ring[ring.length - 1]!;
  // Duplicate close point: keep end-arc on the kept first vertex (segment last→first).
  if (Math.hypot(a.xMm - b.xMm, a.yMm - b.yMm) < 1e-6) {
    ring = ring.slice(0, -1);
    // 两段源圆弧可闭成圆/透镜；去掉重复终点后仅两点也有两条有效边。
    if (ring.length < 3 && !(ring.length === 2 && ring[1]!.isArc && b.isArc &&
      ring[1]!.radiusMm > 0 && b.radiusMm > 0)) return [];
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

// 首尾隐式相连，圆心和弧向保存在到达点。每个孔从独立的 seq_no=0 开始。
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

export function writeAreaRing(
  ctx: WriteCtx,
  pts: AltiumPt[],
  layerId: number,
  name: string,
  opts?: {
    figureType?: number;
    usageRaw?: string;
    /** 导体 Fill 的网络或禁铺轮廓的物理作用层。几何只写入面积图形段。 */
    copperOwner?: { layer: number; net: string };
    /** 面轮廓按源类型区分矩形与路径，不能仅凭四个顶点判断。 */
    sourceShapeType?: 1 | 3;
    diameterMm?: number;
    cornerUsage?: string;
    parent?: string;
    isFilled?: boolean;
    holes?: AltiumPt[][];
  },
): string | undefined {
  const ring = closeRing(pts);
  if (ring.length < 3 && !(ring.length === 2 && ring.every((p) => p.isArc && p.radiusMm > 0))) return undefined;
  const figId = ctx.board.nextId("area_figure", TableId.AreaFigure);
  // 顶点数可能超过引擎的函数实参数量上限，逐点累积范围，不切断或简化轮廓。
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const { xMm, yMm } of ring) {
    minX = Math.min(minX, xMm);
    minY = Math.min(minY, yMm);
    maxX = Math.max(maxX, xMm);
    maxY = Math.max(maxY, yMm);
  }
  ctx.board.table("area_figure").add({
    id: figId,
    layer_id: String(layerId),
    figure_name: name,
    figure_type: String(opts?.figureType ?? 0),
    ...(opts?.usageRaw ? { usage_raw: opts.usageRaw } : {}),
    geometry_type: "4",
    source_shape_type: String(opts?.sourceShapeType ?? SOURCE_PATH),
    is_filled: opts?.isFilled === false ? "0" : "1",
    origin_x_mm: String(mmToStore(minX)),
    origin_y_mm: String(mmToStore(minY)),
    width_mm: String(mmToStore(maxX - minX)),
    height_mm: String(mmToStore(maxY - minY)),
    diameter_mm:
      opts?.diameterMm != null ? String(mmToStore(opts.diameterMm)) : "0",
    corner_usage: opts?.cornerUsage || "",
  });
  let parent = opts?.parent ?? "0";
  if (opts?.copperOwner) {
    // area_figure 没有网络列。图形父对象只承载物理层和网络，子对象保留全部轮廓与孔。
    const owner = ctx.board.nextId("graphic_object", TableId.GraphicObject);
    ctx.board.table("graphic_object").add({
      id: owner, layer_id: String(opts.copperOwner.layer), net_name: opts.copperOwner.net,
    });
    parent = ctx.board.addNode(owner, parent);
  }
  const figNode = ctx.board.addNode(figId, parent);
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
    // ComponentBody 在制造层上的投影只用于装配。机械层仍保留原图层。
    const source = body.altiumLayer;
    const onBottom = src.comps[body.compIndex]?.onBottom ?? [32, 34, 36, 38].includes(source);
    const manufacturing = isAltiumCopperLayer(source) || (source >= 33 && source <= 38);
    const layerId = manufacturing ? (onBottom ? LayerType.AssemblyBottom : LayerType.AssemblyTop)
      : mapAltiumLayerId(source, copper, stackCu);
    if (layerId == null) {
      skipped++;
      continue;
    }
    const parent = ctx.compNodeByIndex.get(body.compIndex);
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

/** 按中心旋转矩形填充的四个角，保留原始顶点顺序。 */
export function fillCorners(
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
