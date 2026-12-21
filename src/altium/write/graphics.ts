import type { AltiumBoard, AltiumLine, AltiumPt, AltiumRegion } from "../types.js";
import { AltiumFontType, AltiumStrokeFont } from "../types.js";
import {
  isAltiumCopperLayer,
  isAltiumPlaneStackLayer,
  LayerType,
  mapAltiumLayerId,
  mapKeepoutLayer,
  mmToStore,
} from "../layers.js";
import { TableId, WriteCtx } from "./context.js";
import { resolveFontId } from "./fonts.js";
import { boardSolderExpandMm, ruleExpandMm } from "./pads.js";
import { offsetConvexMaskRegion } from "./regionMask.js";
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
    // Internal Plane TTF：金标为负片暗绘 G36 开窗（AD013「2」/「B」），勿再屏蔽。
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
    const parent = ctx.compNodeByIndex.get(text.compIndex);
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
  // 笔宽：金标 Profile 1mil（0.0254，AD024/013）；AD003≈0.12 / AD004≈0.10 圆角带。
  // 旧门控 >0.05 漏掉 1mil Profile 弧 → AD024 Edge 弦化 XOR~26。
  // 勿收 0.0127 装饰弧（AD004 全量 Mech 曾 Edge→5.28）。
  const mechArcs = src.arcs.filter((a) => {
    if (a.altiumLayer !== kAltiumMechanical1 || !(a.radiusMm > 0) || a.fullCircle) {
      return false;
    }
    const w = a.widthMm;
    const profilePen = Math.abs(w - 0.0254) < 1e-4;
    const filletPen = w > 0.05 && w < 0.16;
    return profilePen || filletPen;
  });
  if (mechArcs.length < 1 || pts.length < 8) return pts;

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
  /** 沿 dir(+1/−1) 从 from 走到 to：中间点须贴合圆弧（Profile 短弧常与环下标反向）。 */
  const chordOkDir = (
    ring: AltiumPt[],
    from: number,
    to: number,
    cx: number,
    cy: number,
    r: number,
    dir: 1 | -1,
  ): boolean => {
    const n = ring.length;
    let i = (from + dir + n) % n;
    let steps = 0;
    while (i !== to && steps < n) {
      if (Math.abs(Math.hypot(ring[i]!.xMm - cx, ring[i]!.yMm - cy) - r) > 0.12) {
        return false;
      }
      i = (i + dir + n) % n;
      steps++;
    }
    return steps >= 1 && steps < n / 2;
  };

  const ring = pts.map((p) => ({ ...p }));
  // 先在原环上收集全部可替换弧，再一次重建——逐个替换会改索引，AD004 右上角常漏嵌。
  // 金标 G02：endDeg→startDeg（CW）；弧属性落在终点（writeContourSegments 读 b.isArc）。
  type Rep = {
    iA: number;
    iB: number;
    arc: (typeof mechArcs)[number];
    dir: 1 | -1;
  };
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
    let dir: 1 | -1 | 0 = 0;
    if (chordOkDir(ring, iA, iB, arc.cxMm, arc.cyMm, arc.radiusMm, 1)) dir = 1;
    else if (chordOkDir(ring, iA, iB, arc.cxMm, arc.cyMm, arc.radiusMm, -1)) {
      dir = -1;
    }
    if (!dir) continue;
    if (used.has(iA) || used.has(iB)) continue;
    used.add(iA);
    used.add(iB);
    reps.push({ iA, iB, arc, dir });
  }
  if (!reps.length) return pts;
  // 环一律 +1 遍历。dir=+1：在 iA 发射 A→B（CW）；dir=-1：短弦与下标反向，
  // 先遇到 iB，发射 B→A（CCW=同劣弧），避免 seen 早停漏掉外框（AD028/013 回归）。
  const byHit = new Map<number, Rep>();
  for (const r of reps) byHit.set(r.dir === 1 ? r.iA : r.iB, r);
  const n = ring.length;
  const out: AltiumPt[] = [];
  const seen = new Set<number>();
  let i = 0;
  while (seen.size < n) {
    if (seen.has(i)) break;
    const rep = byHit.get(i);
    if (rep) {
      const from = rep.dir === 1 ? rep.iA : rep.iB;
      const to = rep.dir === 1 ? rep.iB : rep.iA;
      let j = from;
      while (j !== to) {
        seen.add(j);
        j = (j + 1) % n;
      }
      seen.add(to);
      out.push({
        xMm: ring[from]!.xMm,
        yMm: ring[from]!.yMm,
        isArc: false,
        cxMm: 0,
        cyMm: 0,
        radiusMm: 0,
        clockwise: false,
      });
      out.push({
        xMm: ring[to]!.xMm,
        yMm: ring[to]!.yMm,
        isArc: true,
        cxMm: rep.arc.cxMm,
        cyMm: rep.arc.cyMm,
        radiusMm: rep.arc.radiusMm,
        // A→B 金标 CW；B→A 同劣弧为 CCW。
        clockwise: rep.dir === 1,
      });
      i = (to + 1) % n;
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
  if (ring.length < 3 && !(ring.length === 2 && ring.every((p) => p.isArc && p.radiusMm > 0))) return undefined;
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

function polyToAltiumPts(path: { X: number; Y: number }[], scale: number): AltiumPt[] {
  return path.map((p) => ({
    xMm: p.X / scale,
    yMm: p.Y / scale,
    isArc: false,
    cxMm: 0,
    cyMm: 0,
    radiusMm: 0,
    clockwise: false,
  }));
}

const ptLine = (xMm: number, yMm: number): AltiumPt => ({
  xMm,
  yMm,
  isArc: false,
  cxMm: 0,
  cyMm: 0,
  radiusMm: 0,
  clockwise: false,
});

/**
 * Region 轮廓弧 → 挖孔环（非圆角）：
 * - 正式字段：弧 CX/CY/R；圆心 inset>0
 * - holeInset：孔径 r−inset（Mask exp）；bridgeExp：桥接到 AABB±exp 外框
 * - bridgeToAabb：无通孔盘金标「优弧 + 凹口侧桥」（勿先造 D 再 Clipper inset，桥会被缩断）
 */
function interiorArcHolesFromRing(
  pts: AltiumPt[],
  opts?: { bridgeToAabb?: boolean; holeInset?: number; bridgeExp?: number },
): AltiumPt[][] {
  if (pts.length < 3) return [];
  const holeInset = opts?.holeInset ?? 0;
  const bridgeExp = opts?.bridgeExp ?? 0;
  const xs = pts.map((p) => p.xMm);
  const ys = pts.map((p) => p.yMm);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const edgeMinX = minX - bridgeExp;
  const edgeMaxX = maxX + bridgeExp;
  const edgeMinY = minY - bridgeExp;
  const edgeMaxY = maxY + bridgeExp;
  const holes: AltiumPt[][] = [];
  const seen: { cx: number; cy: number; r: number }[] = [];
  const ring = closeRing(pts);
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    if (!b.isArc || !(b.radiusMm > 1e-6)) continue;
    const cx = b.cxMm;
    const cy = b.cyMm;
    const r0 = b.radiusMm;
    const inset =
      Math.min(cx - minX, maxX - cx, cy - minY, maxY - cy) - r0;
    if (inset <= 1e-4) continue;
    if (seen.some((s) => Math.hypot(s.cx - cx, s.cy - cy) < 1e-4 && Math.abs(s.r - r0) < 1e-4)) {
      continue;
    }
    seen.push({ cx, cy, r: r0 });
    const r = Math.max(1e-6, r0 - holeInset);
    if (!opts?.bridgeToAabb) {
      const nFull = Math.max(24, Math.ceil((2 * Math.PI * r) / 0.05));
      const hole: AltiumPt[] = [];
      for (let k = 0; k < nFull; k++) {
        const t = (2 * Math.PI * k) / nFull;
        hole.push(ptLine(cx + r * Math.cos(t), cy + r * Math.sin(t)));
      }
      holes.push(hole);
      continue;
    }
    const a0 = Math.atan2(a.yMm - cy, a.xMm - cx);
    const a1 = Math.atan2(b.yMm - cy, b.xMm - cx);
    let da = a1 - a0;
    if (b.clockwise) {
      while (da > 0) da -= 2 * Math.PI;
      while (da <= -2 * Math.PI) da += 2 * Math.PI;
    } else {
      while (da < 0) da += 2 * Math.PI;
      while (da >= 2 * Math.PI) da -= 2 * Math.PI;
    }
    if (Math.abs(da) < Math.PI - 1e-6) {
      da += da < 0 ? -2 * Math.PI : 2 * Math.PI;
    }
    const n = Math.max(24, Math.ceil((Math.abs(da) * r) / 0.05));
    const hole: AltiumPt[] = [];
    for (let k = 0; k <= n; k++) {
      const t = a0 + (da * k) / n;
      hole.push(ptLine(cx + r * Math.cos(t), cy + r * Math.sin(t)));
    }
    const midX = (a.xMm + b.xMm) / 2;
    const midY = (a.yMm + b.yMm) / 2;
    const dL = midX - minX;
    const dR = maxX - midX;
    const dB = midY - minY;
    const dT = maxY - midY;
    const m = Math.min(dL, dR, dB, dT);
    // 弦端点投影到外扩 AABB 边（桥宽随 maskExp 外扩，对齐金标）。
    const ay = a.yMm + Math.sign(a.yMm - cy || 1) * 0; // keep y
    const by = b.yMm;
    if (m === dL) {
      hole.push(ptLine(edgeMinX, by), ptLine(edgeMinX, ay));
    } else if (m === dR) {
      hole.push(ptLine(edgeMaxX, by), ptLine(edgeMaxX, ay));
    } else if (m === dB) {
      hole.push(ptLine(b.xMm, edgeMinY), ptLine(a.xMm, edgeMinY));
    } else {
      hole.push(ptLine(b.xMm, edgeMaxY), ptLine(a.xMm, edgeMaxY));
    }
    holes.push(hole);
  }
  return holes;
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
  return polyToAltiumPts(best, scale);
}

/** Inward offset (mm) of a closed Altium ring via Clipper; returns line-only AltiumPt[]. */
function insetAltiumRing(pts: AltiumPt[], gapMm: number): AltiumPt[] {
  return offsetAltiumRing(pts, -gapMm);
}

/** Outward round offset (mm) — SMD 含弧阻焊外扩（勿 AABB 塌成方框，AD071）。 */
function expandAltiumRing(pts: AltiumPt[], gapMm: number): AltiumPt[] {
  return offsetAltiumRing(pts, gapMm);
}

/** 多边形有向面积绝对值（mm²）。 */
function ringAbsAreaMm2(pts: AltiumPt[]): number {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    const q = pts[(i + 1) % pts.length]!;
    a += p.xMm * q.yMm - q.xMm * p.yMm;
  }
  return Math.abs(a) / 2;
}

/**
 * 阻焊 KIND=1 是否为「整板级清窗」源（AD032）：面积 > ½ 内缩板框。
 * 小板块手绘开窗（AD013 L38×35）不命中，走实心 area_figure。
 */
function isSoldermaskBoardClearKind1(
  region: AltiumRegion,
  src: AltiumBoard,
): boolean {
  if (region.kind !== 1 || region.keepout || region.boardCutout) return false;
  if (region.altiumLayer !== 37 && region.altiumLayer !== 38) return false;
  if ((region.compIndex ?? -1) >= 0 || region.polyIndex >= 0) return false;
  if (region.pts.length < 3) return false;
  const cutouts = src.regions.filter((r) => r.boardCutout && r.pts.length >= 3);
  if (!cutouts.length) return false;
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
  const insetPts = insetAltiumRing(injectMechProfileArcs(outer.pts, src), gap);
  if (insetPts.length < 3) return false;
  return ringAbsAreaMm2(region.pts) > 0.5 * ringAbsAreaMm2(insetPts);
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
  const ringArea = ringAbsAreaMm2(insetPts);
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
    if (!(ringAbsAreaMm2(region.pts) > 0.5 * ringArea)) continue;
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
    // Board cutouts already written as outline stroke in writeBoardOutline.
    if (region.boardCutout) continue;
    // Internal Plane Region → 负片 NonConductor G36。
    // KIND=0：AD013 矩形开窗。KIND=1：金标按 Region 轮廓暗绘
    //（AD084 62.96；AD036 矩形；AD013 19mm 方窗与 27 顶点圆窗）。
    // 板框挖槽仍走 boardCutout→Edge。成面 Polygon 仍在 writeCopper 屏蔽。
    const onPlane = isAltiumPlaneStackLayer(region.altiumLayer, stackCu);
    if (onPlane && !region.keepout && (region.kind === 0 || region.kind === 1)) {
      const planeLid = mapAltiumLayerId(region.altiumLayer, copper, stackCu);
      if (planeLid == null) continue;
      writeAreaRing(
        ctx,
        region.pts,
        planeLid,
        `altium_plane_clear_${i}`,
        { figureType: 0, isFilled: true, holes: region.holes },
      );
      ctx.stats.areaWritten = (ctx.stats.areaWritten || 0) + 1;
      continue;
    }
    // Copper islands/outlines go through writeCopper, not solid area_figure.
    if (!region.keepout && isAltiumCopperLayer(region.altiumLayer, stackCu)) {
      continue;
    }

    let layerId: number | null = null;
    let figureType = 0;
    let name = region.name || `altium_region_${i}`;
    if (region.keepout) {
      // 勿 mapAltiumLayerId：MultiLayer(74)→Outline 会进 Edge G36（AD024/028/013）。
      layerId = mapKeepoutLayer(region.altiumLayer, copper, stackCu);
      figureType = 2;
      name = region.name || "keepout";
      ctx.stats.keepoutWritten++;
    } else {
      layerId = mapAltiumLayerId(region.altiumLayer, copper, stackCu);
      if (layerId == null) continue;
      // Profile 只收 writeBoardOutline 的外框/挖槽。层 74 上的普通区域
      // （AD002 altium_region_2）不是板框，画进 Edge 会多出整块填充。
      if (layerId === LayerType.Outline) continue;
      // kind≠0：丝印 Overlay 跳过（AD002）。Paste L35/36 KIND=1 手绘 → 金标 G36
      // （AD013×35）。Mask L37/38：小板块手绘同写；整板级清窗仍由
      // writeSoldermaskEdgeOpenings（面积 >½ 内缩板框）承担（AD032）。
      if (region.kind !== 0) {
        const al = region.altiumLayer;
        if (al === 35 || al === 36) {
          // Paste KIND=1 artwork
        } else if (al === 37 || al === 38) {
          if (isSoldermaskBoardClearKind1(region, src)) continue;
        } else {
          continue;
        }
      }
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
    // Internal Plane 上的显式 Fill 原语是金标负片 NonConductor（%ADD*R* 闪），
    // 不是 Polygon 成面/多岛——须写入 area_figure，由 toGerbv 按负片开窗导出。
    // （成面 Polygon 仍在 write/copper.ts 屏蔽。）
    let layerId: number | null;
    let figureType = 0;
    if (fill.keepout) {
      layerId = mapKeepoutLayer(fill.altiumLayer, copper, stackCu);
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

/** 顶点 AABB 外扩 exp → 矩形环（不检查边是否轴对齐）。 */
function aabbExpandRing(pts: AltiumPt[], exp: number): AltiumPt[] | null {
  if (pts.length < 3) return null;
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
  return aabbExpandRing(pts, exp);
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
    // Manual 用正式外扩（可为负）；Rule 用板规。收缩后无面积则不开窗（AD099 −39.3701mil）。
    const fillMaskExp =
      (fill.solderMaskExpMode ?? 0) === 2 && fill.solderMaskExpMm != null
        ? fill.solderMaskExpMm
        : maskExp;
    const x1 = Math.min(fill.x1Mm, fill.x2Mm) - fillMaskExp;
    const x2 = Math.max(fill.x1Mm, fill.x2Mm) + fillMaskExp;
    const y1 = Math.min(fill.y1Mm, fill.y2Mm) - fillMaskExp;
    const y2 = Math.max(fill.y1Mm, fill.y2Mm) + fillMaskExp;
    if (!(x2 - x1 > 1e-9) || !(y2 - y1 > 1e-9)) continue;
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
    // Manual 用正式外扩；Rule 用板规（AD099 Region Manual 1.9685mil ≠ 板规 2.7559mil）。
    const regionMaskExp =
      maskMode === 2 && region.solderMaskExpMm != null
        ? region.solderMaskExpMm
        : maskExp;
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
    const hasArc = region.pts.some((p) => p.isArc && p.radiusMm > 1e-6);
    // 弧心通孔盘：全圆孔+cut-in；无则优弧+桥接 AABB（_lpc）对齐金标。
    const thruAtArc =
      ci >= 0 &&
      src.pads.some((p) => {
        if (p.compIndex !== ci || !p.thruHole || !(p.drillMm > 1e-6)) return false;
        return region.pts.some((q) => {
          if (!q.isArc || !(q.radiusMm > 1e-6)) return false;
          const inset =
            Math.min(
              q.cxMm - Math.min(...region.pts.map((t) => t.xMm)),
              Math.max(...region.pts.map((t) => t.xMm)) - q.cxMm,
              q.cyMm - Math.min(...region.pts.map((t) => t.yMm)),
              Math.max(...region.pts.map((t) => t.yMm)) - q.cyMm,
            ) - q.radiusMm;
          if (inset <= 1e-4) return false;
          return (
            Math.hypot(p.xMm - q.cxMm, p.yMm - q.cyMm) + p.drillMm * 0.5 <=
            q.radiusMm + 1e-3
          );
        });
      });
    // 通孔：全圆 r 再 inset；无通孔：直接按 r−exp + 桥到 AABB±exp（勿再 inset）。
    const arcHolesMask = interiorArcHolesFromRing(region.pts, {
      bridgeToAabb: !thruAtArc,
      holeInset: thruAtArc ? 0 : Math.max(0, regionMaskExp),
      bridgeExp: thruAtArc ? 0 : Math.max(0, regionMaskExp),
    });
    const arcHolesPaste = interiorArcHolesFromRing(region.pts, {
      bridgeToAabb: !thruAtArc,
      holeInset: 0,
      bridgeExp: 0,
    });
    const maskHoles = [...(region.holes ?? []), ...arcHolesMask];
    const pasteHoles = [...(region.holes ?? []), ...arcHolesPaste];
    const maskFigName = thruAtArc
      ? `altium_region_mask_${i}`
      : `altium_region_mask_lpc_${i}`;
    // AD071 ShapeBased 含内弧：金标外环 AABB±exp + 挖孔。
    const shapeBasedAabb = hasArc && hasSmd && arcHolesMask.length > 0;
    if (side.mask && !skipBotMaskThruOnly && !maskBlocked) {
      const holes = thruAtArc
        ? maskHoles.map((h) =>
            regionMaskExp > 1e-9 ? insetAltiumRing(h, regionMaskExp) : h,
          )
        : maskHoles;
      if (shapeBasedAabb) {
        const aaExp = aabbExpandRing(region.pts, regionMaskExp);
        writeAreaRing(
          ctx,
          aaExp ?? region.pts,
          side.mask,
          maskFigName,
          { isFilled: true, holes },
        );
      } else {
        const convexOffset = maskHoles.length === 0
          ? offsetConvexMaskRegion(region.pts, regionMaskExp, region.arcResolutionMm ?? 0.0127)
          : undefined;
        const maskOutline = convexOffset ??
          (hasArc ? null : axisAlignedExpandRing(region.pts, regionMaskExp));
        if (maskOutline) {
          writeAreaRing(ctx, maskOutline, side.mask, maskFigName, {
            isFilled: true,
            holes: maskHoles,
          });
        } else if (hasArc && hasSmd && regionMaskExp > 1e-9) {
          const expanded = expandAltiumRing(region.pts, regionMaskExp);
          writeAreaRing(ctx, expanded, side.mask, maskFigName, {
            isFilled: true,
            holes: maskHoles,
          });
        } else {
          writeAreaRing(ctx, region.pts, side.mask, maskFigName, {
            isFilled: true,
            holes: maskHoles,
          });
          if (regionMaskExp > 1e-9 && !hasArc) {
            const ring = region.pts;
            for (let k = 0; k < ring.length; k++) {
              const a = ring[k]!;
              const b = ring[(k + 1) % ring.length]!;
              if (Math.hypot(b.xMm - a.xMm, b.yMm - a.yMm) < 1e-9) continue;
              writeLine(ctx, a.xMm, a.yMm, b.xMm, b.yMm, 2 * regionMaskExp, side.mask);
            }
          }
        }
      }
    }
    // 锡膏：仅 SMD 器件铜区（AD004 L2）；通孔安装孔 Region（AD005 MP）金标无 Paste。
    // 任一手画 Mask/Paste AABB 命中则跳过（AD003 U400 仅画阻焊亦无 Paste）。
    // 正式 PASTEMASKEXPANSIONMODE=None 不出（AD099 器件 Region）；缺字段仍按 SMD 出。
    if (
      side.paste &&
      pasteExp >= -1e-9 &&
      hasSmd &&
      region.pasteMaskExpMode !== 0 &&
      !overlaps(manualAny, bb)
    ) {
      const pasteOuter = shapeBasedAabb
        ? aabbExpandRing(region.pts, 0) ?? region.pts
        : region.pts;
      writeAreaRing(ctx, pasteOuter, side.paste, `altium_region_paste_${i}`, {
        isFilled: true,
        holes: pasteHoles,
      });
    }
  }

  // 外层铜 Track/Arc：SOLDERMASKEXPANSIONMODE=Rule/Manual → 阻焊笔宽 = 铜宽+2×板规。
  // 正式字段；AD059 TOP Rule 走线/弧金标粗 C 笔。Mode=None 不开。
  const maskW = (w: number) => Math.max(0, w + 2 * maskExp);
  for (const seg of src.segs) {
    if (seg.keepout) continue;
    if ((seg.solderMaskExpMode ?? 0) === 0) continue;
    if (!(seg.widthMm > 0)) continue;
    const altiumCu =
      seg.layerIndex === 0 ? 1 : copper >= 2 && seg.layerIndex === copper - 1 ? 32 : 0;
    if (altiumCu === 0) continue;
    const side = sideLayers(altiumCu);
    if (!side?.mask) continue;
    writeLine(
      ctx,
      seg.x1Mm,
      seg.y1Mm,
      seg.x2Mm,
      seg.y2Mm,
      maskW(seg.widthMm),
      side.mask,
    );
  }
  for (const arc of src.arcs) {
    if (arc.keepout) continue;
    if ((arc.solderMaskExpMode ?? 0) === 0) continue;
    if (!(arc.radiusMm > 0) || !(arc.widthMm > 0)) continue;
    if (arc.altiumLayer !== 1 && arc.altiumLayer !== 32) continue;
    const side = sideLayers(arc.altiumLayer);
    if (!side?.mask) continue;
    const rad = (deg: number) => (deg * Math.PI) / 180;
    let x1 = arc.cxMm;
    let y1 = arc.cyMm;
    let x2 = arc.cxMm;
    let y2 = arc.cyMm;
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
      layer_id: String(side.mask),
      source_shape_type: arc.fullCircle ? String(SOURCE_CIRCLE) : String(SOURCE_PATH),
      usage_raw: "altium_track_mask_arc",
      origin_x_mm: String(mmToStore(minX)),
      origin_y_mm: String(mmToStore(minY)),
      width_mm: String(mmToStore(maxX - minX)),
      height_mm: String(mmToStore(maxY - minY)),
      line_width_mm: String(mmToStore(maskW(arc.widthMm))),
      is_closed: arc.fullCircle ? "1" : "",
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
  }
}