import { dbu, mapKicadLayer } from "../layers";
import { linebreakStrokeTextMm } from "../linebreakStrokeText";
import {
  kicadPlotFontFile,
  linebreakOutlineTextMm,
} from "../linebreakOutlineText";
import { mmToIu, plotKicadArcMm } from "../kicadGerberPlot";
import type { KicadArc } from "../types";
import { resolveText } from "../scanUtil";
import {
  TableId,
  WriteCtx,
  addRootNode,
} from "./context";
import {
  expandDashedArc,
  expandDashedSegment,
  strokePatternMm,
  type DashSeg,
} from "./strokeDash";

const SOURCE_LINE = 2;
const SOURCE_PATH = 3;
const SOURCE_CIRCLE = 4;

/**
 * 轴对齐四边形描边角序：Y-up 下 TL→TR→BR→BL（与 KiCad PlotRect / 随包 Gerber 一致）。
 * 粗线栅格对走向敏感；作者点序若相反会在 2540DPI 出 1px 外缘竖条（094 B Silk）。
 * 含弧或非轴对齐则原样返回。
 */
/** 轴对齐四边形 → TL→TR→BR→BL（Y-up），对齐 KiCad PlotRect。 */
export function strokeRingPts<T extends { xMm: number; yMm: number; isArc?: boolean }>(
  pts: T[],
): T[] {
  if (pts.length !== 4 || pts.some((p) => p.isArc)) return pts;
  const xs = pts.map((p) => p.xMm);
  const ys = pts.map((p) => p.yMm);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  // 四角必须落在包围盒角点上（允许 1nm 量化误差）。
  const at = (x: number, y: number) =>
    pts.find(
      (p) => Math.abs(p.xMm - x) < 1e-6 && Math.abs(p.yMm - y) < 1e-6,
    );
  const tl = at(minX, maxY);
  const tr = at(maxX, maxY);
  const br = at(maxX, minY);
  const bl = at(minX, minY);
  if (!tl || !tr || !br || !bl) return pts;
  return [tl, tr, br, bl];
}

/**
 * 闭合描边环反向（弧挂在段终点）：Y 翻转后 Edge 圆角框绕向与金标相反时用（0936）。
 * 每段 A→B(arc) 变为 B→A(arc'!cw)，再整环逆序。
 */
export function reverseStrokeRingWithArcs<
  T extends {
    xMm: number;
    yMm: number;
    isArc?: boolean;
    cxMm?: number;
    cyMm?: number;
    radiusMm?: number;
    clockwise?: boolean;
  },
>(pts: T[]): T[] {
  const n = pts.length;
  if (n < 2) return pts;
  type Seg = {
    ax: number;
    ay: number;
    bx: number;
    by: number;
    arc: {
      cxMm: number;
      cyMm: number;
      radiusMm: number;
      clockwise: boolean;
    } | null;
  };
  const segs: Seg[] = [];
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    segs.push({
      ax: a.xMm,
      ay: a.yMm,
      bx: b.xMm,
      by: b.yMm,
      arc:
        b.isArc && (b.radiusMm ?? 0) > 0
          ? {
              cxMm: b.cxMm ?? 0,
              cyMm: b.cyMm ?? 0,
              radiusMm: b.radiusMm ?? 0,
              clockwise: !!b.clockwise,
            }
          : null,
    });
  }
  const rev = segs
    .map((s) => ({
      ax: s.bx,
      ay: s.by,
      bx: s.ax,
      by: s.ay,
      arc: s.arc
        ? { ...s.arc, clockwise: !s.arc.clockwise }
        : null,
    }))
    .reverse();
  const out: T[] = [];
  for (let i = 0; i < rev.length; i++) {
    const s = rev[i];
    if (i === 0) {
      out.push({ ...pts[0], xMm: s.ax, yMm: s.ay, isArc: false } as T);
      delete (out[0] as { isArc?: boolean }).isArc;
      delete (out[0] as { cxMm?: number }).cxMm;
      delete (out[0] as { cyMm?: number }).cyMm;
      delete (out[0] as { radiusMm?: number }).radiusMm;
      delete (out[0] as { clockwise?: boolean }).clockwise;
    }
    const end = { ...pts[0], xMm: s.bx, yMm: s.by } as T;
    delete (end as { isArc?: boolean }).isArc;
    delete (end as { cxMm?: number }).cxMm;
    delete (end as { cyMm?: number }).cyMm;
    delete (end as { radiusMm?: number }).radiusMm;
    delete (end as { clockwise?: boolean }).clockwise;
    if (s.arc) {
      (end as { isArc?: boolean }).isArc = true;
      (end as { cxMm?: number }).cxMm = s.arc.cxMm;
      (end as { cyMm?: number }).cyMm = s.arc.cyMm;
      (end as { radiusMm?: number }).radiusMm = s.arc.radiusMm;
      (end as { clockwise?: boolean }).clockwise = s.arc.clockwise;
    }
    out.push(end);
  }
  // 闭环：末点应回到起点，去掉重复收尾。
  if (out.length > 1) {
    const a = out[0];
    const b = out[out.length - 1];
    if (
      Math.abs(a.xMm - b.xMm) < 1e-9 &&
      Math.abs(a.yMm - b.yMm) < 1e-9 &&
      !b.isArc
    ) {
      out.pop();
    }
  }
  return out;
}

/** 单条实线短段 → 独立 graphic_path（虚线间隙不可并入同一 polyline）。 */
function writeOpenStrokeSeg(
  ctx: WriteCtx,
  layerId: number,
  usage: string,
  widthMm: number,
  seg: DashSeg,
  parentId: string,
): void {
  const { edit } = ctx;
  // 曲线细分和虚线端点可能恰落在半纳米处。翻转 Y 后仍按
  // KiROUND / V5 mmToStore 对称取整，避免负坐标偏向零。
  const minX = Math.min(seg.x1Mm, seg.x2Mm);
  const minY = Math.min(seg.y1Mm, seg.y2Mm);
  const maxX = Math.max(seg.x1Mm, seg.x2Mm);
  const maxY = Math.max(seg.y1Mm, seg.y2Mm);
  const pathId = edit.nextId("graphic_path", TableId.GraphicPath);
  edit.table("graphic_path").add({
    id: pathId,
    layer_id: String(layerId),
    source_shape_type: String(SOURCE_LINE),
    usage_raw: usage,
    origin_x_mm: String(mmToIu(minX)),
    origin_y_mm: String(mmToIu(minY)),
    width_mm: String(mmToIu(maxX - minX)),
    height_mm: String(mmToIu(maxY - minY)),
    line_width_mm: String(mmToIu(widthMm)),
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
    x1_mm: String(mmToIu(seg.x1Mm)),
    y1_mm: String(mmToIu(seg.y1Mm)),
    x2_mm: String(mmToIu(seg.x2Mm)),
    y2_mm: String(mmToIu(seg.y2Mm)),
  });
  edit.addNode(pathId, parentId);
}

/** Write board/fp stroked lines as graphic_path + segment_type=1. */
export function writeGraphicsLines(ctx: WriteCtx): void {
  const { src: board, copper, copperNames, parentByRef, stats } = ctx;
  let lineWritten = 0;
  let skipped = 0;
  const dashRatio = board.setup.dashLengthRatio;
  const gapRatio = board.setup.gapLengthRatio;
  for (const line of board.graphics) {
    // Edge curve 端点拓扑边只拼板框，不描边入库（折线另条出图）。
    if (line.outlineOnly) continue;
    // Keep source plot strokes separately from the assembled board outline.
    const layerId = mapKicadLayer(line.layer, copper, copperNames);
    if (layerId === undefined) {
      skipped++;
      continue;
    }
    // Edge.Cuts 笔宽 0：Pcbnew 用层缺省 0.1mm（0301 金标 C,0.1）；勿抬成 0.15。
    const widthMm =
      line.widthMm > 0
        ? line.widthMm
        : /edge\.cuts/i.test(line.layer)
          ? 0.1
          : 0.15;
    const parent = line.ownerRef
      ? (parentByRef.get(line.ownerRef) ?? "0")
      : "0";
    const pattern = strokePatternMm(
      line.strokeType,
      widthMm,
      dashRatio,
      gapRatio,
    );
    // 虚线：每墨段单独 path，避免 createPolyline 把间隙连成实线。
    const segs: DashSeg[] = pattern
      ? expandDashedSegment(
          line.x1Mm,
          line.y1Mm,
          line.x2Mm,
          line.y2Mm,
          pattern,
        )
      : [
          {
            x1Mm: line.x1Mm,
            y1Mm: line.y1Mm,
            x2Mm: line.x2Mm,
            y2Mm: line.y2Mm,
          },
        ];
    for (const seg of segs) {
      writeOpenStrokeSeg(ctx, layerId, line.layer, widthMm, seg, parent);
      lineWritten++;
    }
  }
  stats.lineWritten = lineWritten;
  if (skipped) stats.notes.push(`图形线跳过未知层 ${skipped} 条。`);
}

/** 将描边按 KiCad ThickArc 量子化。板域拼接仍使用原始端点，避免量子化引入断口。 */
function plottedArc(arc: KicadArc): KicadArc {
  if (arc.fullCircle) return arc;
  // 出图函数接收 KiCad 向下为正的毫米坐标，持久化时恢复宿主 Y 轴及已解析的弧向。
  const mid = arc.mxMm != null && arc.myMm != null
    ? { xMm: arc.mxMm, yMm: -arc.myMm } : undefined;
  const plot = plotKicadArcMm(arc.x1Mm, -arc.y1Mm, arc.x2Mm, -arc.y2Mm, arc.cxMm, -arc.cyMm, mid);
  if (!plot) return arc;
  return {
    ...arc, x1Mm: plot.x1Mm, y1Mm: -plot.y1Mm, x2Mm: plot.x2Mm, y2Mm: -plot.y2Mm,
    cxMm: plot.cxMm, cyMm: -plot.cyMm, radiusMm: plot.radiusMm,
  };
}

/**
 * Write arcs/circles/polys/texts. Full-circle arcs (start≈end) become
 * source_shape_type=4 so Gerber export uses strokeCirclePath, not zero-length segs.
 */
export function writeGraphicsExtras(ctx: WriteCtx): void {
  const { src: board, edit, copper, copperNames, parentByRef, stats } = ctx;
  let arcWritten = 0;
  let circleWritten = 0;
  let labelWritten = 0;

  const dashRatio = board.setup.dashLengthRatio;
  const gapRatio = board.setup.gapLengthRatio;

  for (const source of board.arcs) {
    const arc = plottedArc(source);
    const layerId = mapKicadLayer(arc.layer, copper, copperNames);
    if (layerId === undefined || !(arc.radiusMm > 0)) continue;
    const widthMm =
      arc.widthMm > 0
        ? arc.widthMm
        : /edge\.cuts/i.test(arc.layer)
          ? 0.1
          : 0.15;
    const parent = arc.ownerRef ? (parentByRef.get(arc.ownerRef) ?? "0") : "0";
    const fullCircle =
      !!arc.fullCircle ||
      Math.hypot(arc.x1Mm - arc.x2Mm, arc.y1Mm - arc.y2Mm) <= 1e-9;
    const arcPattern = strokePatternMm(arc.strokeType, widthMm, dashRatio, gapRatio);
    // 虚线弧：KiCad PlotShape 走 MakeEffectiveShapes + STROKE_PARAMS，拆成短实线段。
    if (arcPattern) {
      for (const dash of expandDashedArc(
        arc.cxMm,
        arc.cyMm,
        arc.radiusMm,
        arc.x1Mm,
        arc.y1Mm,
        arc.x2Mm,
        arc.y2Mm,
        arcPattern,
        arc.strokeType,
        fullCircle,
      )) {
        writeOpenStrokeSeg(ctx, layerId, arc.layer, widthMm, dash, parent);
        arcWritten++;
      }
      continue;
    }
    // 整圆 arc：toGerbv.strokeSegs 会滤掉 start==end 段，必须走 source_shape_type=4。
    if (fullCircle) {
      const pathId = edit.nextId("graphic_path", TableId.GraphicPath);
      const diam = dbu(arc.radiusMm * 2);
      edit.table("graphic_path").add({
        id: pathId,
        layer_id: String(layerId),
        source_shape_type: String(SOURCE_CIRCLE),
        usage_raw: arc.layer,
        origin_x_mm: String(dbu(arc.cxMm)),
        origin_y_mm: String(dbu(arc.cyMm)),
        width_mm: String(diam),
        height_mm: String(diam),
        line_width_mm: String(
          dbu(
            arc.widthMm > 0
              ? arc.widthMm
              : /edge\.cuts/i.test(arc.layer)
                ? 0.1
                : 0.15,
          ),
        ),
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
        x1_mm: String(dbu(arc.cxMm)),
        y1_mm: String(dbu(arc.cyMm)),
        x2_mm: String(dbu(arc.cxMm + arc.radiusMm)),
        y2_mm: String(dbu(arc.cyMm)),
        cx_mm: String(dbu(arc.cxMm)),
        cy_mm: String(dbu(arc.cyMm)),
        radius_mm: String(dbu(arc.radiusMm)),
      });
      edit.addNode(pathId, parent);
      arcWritten++;
      continue;
    }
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
      line_width_mm: String(
        dbu(
          arc.widthMm > 0
            ? arc.widthMm
            : /edge\.cuts/i.test(arc.layer)
              ? 0.1
              : 0.15,
        ),
      ),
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
    edit.addNode(pathId, parent);
    arcWritten++;
  }

  for (const circle of board.circles) {
    // 填充圆（纯 fill 或 fill+stroke）只走 area_figure，按 r+w/2 实心闪烁；
    // 描边环会在 Mask 上变成细环，与 KiCad 实心圆 XOR（vme F.Mask ≈1.97）。
    // 填充圆只走 area_figure（含 Edge.Cuts 开孔）；此处再画环会 XOR。
    if (circle.filled) continue;
    const layerId = mapKicadLayer(circle.layer, copper, copperNames);
    if (layerId === undefined || !(circle.radiusMm > 0)) continue;
    const widthMm =
      circle.widthMm > 0
        ? circle.widthMm
        : /edge\.cuts/i.test(circle.layer)
          ? 0.1
          : 0.15;
    const parent = circle.ownerRef
      ? (parentByRef.get(circle.ownerRef) ?? "0")
      : "0";
    const circlePattern = strokePatternMm(
      circle.strokeType,
      widthMm,
      dashRatio,
      gapRatio,
    );
    // 空心虚线圆：MakeEffectiveShapes 生成 SHAPE_ARC(center, end, 360°)。
    if (circlePattern) {
      const startX = circle.startXMm ?? circle.cxMm + circle.radiusMm;
      const startY = circle.startYMm ?? circle.cyMm;
      for (const dash of expandDashedArc(
        circle.cxMm,
        circle.cyMm,
        circle.radiusMm,
        startX,
        startY,
        startX,
        startY,
        circlePattern,
        circle.strokeType,
        true,
      )) {
        writeOpenStrokeSeg(ctx, layerId, circle.layer, widthMm, dash, parent);
        circleWritten++;
      }
      continue;
    }
    // 与 V5 KicadGfxWrite 一致：origin = 圆心；width/height = 直径。
    // toGerbv 对 source_shape_type=4 按圆心+直径描环。
    const pathId = edit.nextId("graphic_path", TableId.GraphicPath);
    const diam = dbu(circle.radiusMm * 2);
    edit.table("graphic_path").add({
      id: pathId,
      layer_id: String(layerId),
      source_shape_type: String(SOURCE_CIRCLE),
      usage_raw: circle.layer,
      origin_x_mm: String(dbu(circle.cxMm)),
      origin_y_mm: String(dbu(circle.cyMm)),
      width_mm: String(diam),
      height_mm: String(diam),
      line_width_mm: String(
        dbu(
          circle.widthMm > 0
            ? circle.widthMm
            : /edge\.cuts/i.test(circle.layer)
              ? 0.1
              : 0.15,
        ),
      ),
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
    edit.addNode(pathId, parent);
    circleWritten++;
  }

  for (const poly of board.polys) {
    // 纯填充只走 area_figure（含 Edge.Cuts）；fill+width 时仍写轮廓描边。
    if (poly.filled && !(poly.widthMm > 0)) continue;
    const layerId = mapKicadLayer(poly.layer, copper, copperNames);
    if (layerId === undefined || poly.pts.length < 2) continue;
    const widthMm = poly.widthMm > 0 ? poly.widthMm : 0.12;
    const parent = poly.ownerRef
      ? (parentByRef.get(poly.ownerRef) ?? "0")
      : "0";
    // 丝印 AA 框（094）与锡膏/底阻焊 `fp_rect`/`gr_rect`（040/054）用 PlotRect 角序；
    // 顶阻焊金标反序；`fp_poly` 保持作者点序（011）。
    // Edge.Cuts `gr_rect`/`fp_rect`：Pcbnew 在 Y-up 为 BL→BR→TR→TL（miny 起笔）；
    // Y 翻转后即 HQ 坐标下的 PlotRect（strokeRingPts）。作者 start 在 PCB-TL 时
    //（0011）保持 start→end 会与金标反绕向 → 2540DPI 整圈 1px XOR。
    const ring =
      (/edge\.cuts/i.test(poly.layer) && poly.fromRect) ||
      /silk/i.test(poly.layer) ||
      ((/paste/i.test(poly.layer) || /b\.mask/i.test(poly.layer)) &&
        poly.fromRect)
        ? strokeRingPts(poly.pts)
        : poly.pts;
    const pattern = strokePatternMm(
      poly.strokeType,
      widthMm,
      dashRatio,
      gapRatio,
    );
    // KiCad SH_RECT：每边独立 Stroke(SH_SEGMENT)，图案在边首重启。
    if (pattern) {
      for (let i = 0; i < ring.length; i++) {
        const a = ring[i];
        const b = ring[(i + 1) % ring.length];
        // 弧边暂保持整段（023 虚线框无弧）；后续可按弧长展开。
        if (b.isArc) {
          writeOpenStrokeSeg(
            ctx,
            layerId,
            poly.layer,
            widthMm,
            { x1Mm: a.xMm, y1Mm: a.yMm, x2Mm: b.xMm, y2Mm: b.yMm },
            parent,
          );
          continue;
        }
        for (const dash of expandDashedSegment(
          a.xMm,
          a.yMm,
          b.xMm,
          b.yMm,
          pattern,
        )) {
          writeOpenStrokeSeg(ctx, layerId, poly.layer, widthMm, dash, parent);
        }
      }
      continue;
    }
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
      line_width_mm: String(dbu(widthMm)),
      is_closed: "1",
    });
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % ring.length];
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
    edit.addNode(pathId, parent);
  }

  // refdes → fp，供 `${Purpose PinN}` 等 property 变量展开。
  const fpByRef = new Map(board.footprints.map((fp) => [fp.refdes, fp]));
  for (const text of board.texts) {
    // 同目录金标由 kicad-cli pcb export gerbers 默认出图：始终画可见位号/Value。
    // CLI 不读 pcbplotparams.plotreference/plotvalue（那是 GUI Plot 对话框开关）。
    // 字段仍入库；hide 文字在扫描阶段已丢弃。
    const layerId = mapKicadLayer(text.layer, copper, copperNames);
    if (layerId === undefined) continue;
    // 封装文字在写出时展开 REFERENCE/VALUE/自定义 property（066 `${Purpose…}`）。
    // 板级 ${COMPANY}/${TITLE} 已在导入扫描时写入 text.text。
    let display: string;
    if (text.ownerRef) {
      const fp = fpByRef.get(text.ownerRef);
      display = resolveText(
        text.text,
        fp?.refdes || text.ownerRef,
        fp?.value || "",
        fp?.props,
      );
    } else {
      display = text.text;
    }
    // 与 KiCad PlotText 同：只丢真正空串；纯空格 knockout 仍要出 hull。
    const blockText = !text.ownerRef && !text.isTextBox
      ? text.sourceText ?? (display.includes("\n") ? display : undefined)
      : undefined;
    if (!display && blockText === undefined) continue;

    const heightMm = text.heightMm > 0 ? text.heightMm : 1;
    const charWidthMm = text.charWidthMm > 0 ? text.charWidthMm : heightMm;
    // KiCad GetEffectiveTextPenWidth：未写 thickness 时 bold→H/5，否则
    // GetPenSizeForNormal(W/8)（EDA_TEXT::GetEffectiveTextPenWidth 用 GetTextWidth，
    // `(size H W)` 的 W；0041 `(size 1 0.7)` 金标笔宽 0.0875）。
    const thicknessMm =
      text.thicknessMm > 0
        ? text.thicknessMm
        : text.bold
          ? charWidthMm / 5
          : charWidthMm / 8;
    // PCB_TEXTBOX：Pcbnew GetShownText → FONT::LinebreakText（按列宽折行）。
    // 无 face 用 Newstroke；有可用 cache 时 Gerber 画 cache，不必折 label。
    // 缺字或无 cache 时按 FindFont 实际 TTF advance×1.4 折行（0310 Roboto）。
    if (
      text.isTextBox &&
      text.textBoxColWidthMm != null &&
      text.textBoxColWidthMm > 0
    ) {
      if (!text.fontFace) {
        display = linebreakStrokeTextMm(
          display,
          text.textBoxColWidthMm,
          charWidthMm,
          thicknessMm,
        );
      } else if (!text.hasRenderCache) {
        display = linebreakOutlineTextMm(
          display,
          text.textBoxColWidthMm,
          charWidthMm,
          thicknessMm,
          kicadPlotFontFile(text.fontFace, text.bold, text.italic),
        );
      }
    }
    // KiCad 在计算整段锚点时计入首行及中间空行。跳过空标签应在定位之后，
    // 否则居中内容每丢一行偏移半个行距。末尾仅去掉一个存储终止符。
    const lines = display.split("\n");
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    if (!lines.length && blockText === undefined) continue;
    // stroke：H×1.68×0.9583；outline：EDA_TEXT::GetInterline = H×1.68（0310 Verdana 实测）。
    const pitch =
      text.fontFace && !text.hasRenderCache
        ? heightMm * 1.68
        : heightMm * 1.68 * 0.9583;
    // 与 V5 KicadGfxWrite 对齐：
    // - 多行偏移用「原始角度」算 sin/cos（镜像不加 180）
    // - 入库 rotation 在镜像时 +180，is_mirrored 留空，仅 properties.kicadMirror
    //   （导出侧减 180 再 addMirroredText）
    const layoutAngleDeg = text.mirrored
      ? text.angleDeg + 180
      : text.angleDeg;
    const rad = (text.angleDeg * Math.PI) / 180;
    const sinA = Math.sin(rad);
    const cosA = Math.cos(rad);
    const vAlign = (text.textBaseline || "").trim().toLowerCase();
    const lineCount = lines.length;
    let v0 = 0;
    if (vAlign === "middle" || vAlign === "center") {
      v0 = (lineCount - 1) * 0.5 * pitch;
    } else if (vAlign === "bottom") {
      v0 = (lineCount - 1) * pitch;
    }
    const hAlign = (text.textAlign || "left").trim().toLowerCase();
    let originType = "top_left";
    if (hAlign === "left") {
      originType =
        vAlign === "bottom"
          ? "bottom_left"
          : vAlign === "middle" || vAlign === "center"
            ? "middle_left"
            : "top_left";
    } else if (hAlign === "right") {
      originType =
        vAlign === "bottom"
          ? "bottom_right"
          : vAlign === "middle" || vAlign === "center"
            ? "middle_right"
            : "top_right";
    } else {
      originType =
        vAlign === "bottom"
          ? "bottom_center"
          : vAlign === "top"
            ? "top_center"
            : "center";
    }
    let aAbs = Math.abs(text.angleDeg) % 180;
    if (aAbs > 90) aAbs = 180 - aAbs;
    const orientation = aAbs >= 45 ? "vertical" : "horizontal";
    const parent = text.ownerRef ? parentByRef.get(text.ownerRef) : undefined;

    // knockout 多行必须整块一次阴文：KiCad 是「整段 hull − 全部笔画」，拆成
    // 每行一个 inverted label 会变成多个小框（026「DRIBBLER\\nRAW」右侧缺条）。
    // 非 knockout 仍按行拆 label（与既有 toGerbv/V5 约定一致）。
    const keepKnockoutBlock = !!(text.knockout && lines.length > 1);
    const emitLines = keepKnockoutBlock ? [lines.join("\n")] : lines;
    const visibleLines = emitLines.filter(line => line !== "").length;
    // 变量在 HQ 中可展开为空，仍保留一条空标签以便 KiCad 重新求值。
    if (blockText !== undefined && !visibleLines) emitLines.splice(0, emitLines.length, "");
    let blockId: string | undefined;

    for (let lineIdx = 0; lineIdx < emitLines.length; lineIdx++) {
      const line = emitLines[lineIdx];
      if (line === "" && !(blockText !== undefined && !visibleLines)) continue;
      const along = keepKnockoutBlock ? 0 : v0 - lineIdx * pitch;
      const ox = text.xMm - along * sinA;
      const oy = text.yMm + along * cosA;
      const glyphCount = keepKnockoutBlock
        ? Math.max(1, ...lines.map((l) => l.length))
        : Math.max(1, line.length);
      const labelId = edit.nextId("graphic_label", TableId.GraphicLabel);
      // 标签继续按行存放。导出元数据记录组和局部锚点，用于识别仍完整的文本块。
      const block = blockText === undefined ? undefined : {
        id: blockId ?? labelId,
        line,
        dx: dbu(text.xMm) - dbu(ox),
        dy: dbu(text.yMm) - dbu(oy),
        ...(blockId === undefined ? { text: blockText, count: Math.max(1, visibleLines) } : {}),
      };
      if (block) blockId = block.id;
      const face = String(text.fontFace || "").trim();
      const useTtf = !!face;
      edit.table("graphic_label").add({
        id: labelId,
        layer_id: String(layerId),
        origin_x_mm: String(dbu(ox)),
        origin_y_mm: String(dbu(oy)),
        // KiCad 无 face 时的正式字库是 Newstroke；显式标识供 V5 重开和其它读取端使用。
        font_family: useTtf ? face : "StrokeNewstroke",
        font_type: useTtf ? "truetype" : "stroke",
        stroke_font: useTtf ? "" : "newstroke",
        is_use_ttfonts: useTtf ? "1" : "0",
        is_bold: text.bold ? "1" : "",
        is_italic: text.italic ? "1" : "",
        stroke_width_mm: String(dbu(thicknessMm)),
        is_designator: text.isDesignator ? "1" : "",
        font_size_mm: String(dbu(heightMm)),
        text_width_mm: String(dbu(charWidthMm * glyphCount)),
        text_height_mm: String(dbu(heightMm)),
        line_gap: String(dbu(pitch)),
        text_align: text.textAlign || "left",
        text_baseline: text.textBaseline || "top",
        origin_type: originType,
        orientation,
        text: line,
        rotation_deg: String(layoutAngleDeg || 0),
        is_mirrored: "",
        is_inverted: text.knockout ? "1" : "",
        is_special_deal: text.knockout ? "1" : "",
        properties_json: JSON.stringify({
          thicknessMm: Number(thicknessMm.toFixed(4)),
          charWidthMm: Number(charWidthMm.toFixed(4)),
          kicadMultiline: lines.length > 1,
          ...(block ? { kicadBlock: block } : {}),
          kicadMirror: !!text.mirrored,
          kicadRenderCache: !!text.hasRenderCache,
          ...(useTtf ? { kicadFace: face } : {}),
        }),
      });
      edit.addNode(labelId, parent ?? "0");
      labelWritten++;
    }
  }

  stats.arcWritten = arcWritten;
  stats.circleWritten = circleWritten;
  stats.labelWritten = labelWritten;
}
