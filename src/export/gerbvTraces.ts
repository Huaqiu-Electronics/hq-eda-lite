import { cellInt, cellNum } from "../../orm";
import { buildTraceParentLookup } from "../board/copperClearance";
import type { Row } from "../board/boardEdit";
import type { SegInput } from "./geomSample";
import { kicadTrackArcPlot } from "./kicadTrackArc";
import { MM_TO_DBU, mm, MASK_LAYER_TOP, MASK_LAYER_BOTTOM } from "./gerbvCommon";
import { segFromRow, resolveTraceArcCenter, strokeSegs } from "./gerbvShapeGeometry";
import type { GerbvSession } from "./gerbvSession";

/** AD 走线存弧上中点，不能用到端点的距离判断它是否为圆心（120° 时相等）。 */
export function altiumTraceArc(seg: SegInput): SegInput {
  const { x1, y1, x2, y2, cx, cy } = seg;
  if (cx == null || cy == null) throw Error("Altium 走线弧缺少中点");
  const dx = x2 - x1, dy = y2 - y1, length = Math.hypot(dx, dy);
  const radius = seg.rad ?? 0;
  if (!(length > 0 && radius > 0)) throw Error("Altium 走线弧缺少有效弦或半径");
  // 圆心在弦的垂直平分线上。弧中点沿有向弦法向移动一个半径即到圆心。
  // 只取法向投影，消除独立 DBU 取整带来的切向误差。小弧弓高可以量化为零。
  const nx = -dy / length, ny = dx / length;
  const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
  const offset = (cx - mx) * nx + (cy - my) * ny + (seg.cw ? -radius : radius);
  return { ...seg, cx: mx + nx * offset, cy: my + ny * offset };
}

/** 两段的直径端点和弧中点必须精确相差四分之一转，不能凭共端点或半径接近合并。 */
export function diameterPair(a: SegInput, b: SegInput): SegInput | undefined {
  if (a.st !== 2 || b.st !== 2 || a.cw !== b.cw || !(a.rad > 0) || a.rad !== b.rad ||
      a.x1 !== b.x2 || a.y1 !== b.y2 || a.x2 !== b.x1 || a.y2 !== b.y1) return;
  const cx = (a.x1 + a.x2) / 2, cy = (a.y1 + a.y2) / 2;
  const dx = a.x1 - cx, dy = a.y1 - cy, sign = a.cw ? -1 : 1;
  if (a.cx !== cx - sign * dy || a.cy !== cy + sign * dx ||
      b.cx !== cx + sign * dy || b.cy !== cy - sign * dx) return;
  // 以 DBU 的整数平方校验直径，大尺寸板也不通过浮点容差接受近圆。
  if (![dx, dy, a.rad].every(Number.isSafeInteger) ||
      BigInt(dx) ** 2n + BigInt(dy) ** 2n !== BigInt(a.rad) ** 2n) return;
  return { ...a, cx, cy, x2: a.x1, y2: a.y1 };
}

/** 只处理同一条闭合路径内恰好两段的实体。相交或同网的其它路径没有合并资格。 */
function closedTraceCircles(proj: GerbvSession["proj"]) {
  const result = new Map<string, SegInput | null>();
  if (!proj.rows("trace_path").some(p => cellInt(p, "segment_count") === 2)) return result;
  const { routesById, parentObjOf } = buildTraceParentLookup(proj);
  const groups = new Map<string, Row[]>();
  for (const row of proj.rows("trace_segment")) {
    const path = parentObjOf.get(row.id);
    if (!path || cellInt(routesById.get(path) ?? {}, "segment_count") !== 2) continue;
    if (!groups.has(path)) groups.set(path, []);
    groups.get(path)!.push(row);
  }
  const read = (s: Row) => segFromRow(s, "x1_mm", "y1_mm", "x2_mm", "y2_mm", "cx_mm", "cy_mm", "radius_mm");
  for (const rows of groups.values()) {
    if (rows.length !== 2) continue;
    const [first, second] = rows.sort((a,b) => cellInt(a,"seq_no") - cellInt(b,"seq_no"));
    if (!first || !second || cellInt(first,"seq_no") !== 0 || cellInt(second,"seq_no") !== 1 ||
        cellInt(first,"layer_id") !== cellInt(second,"layer_id") ||
        cellNum(first,"width_mm") !== cellNum(second,"width_mm")) continue;
    const circle = diameterPair(read(first), read(second));
    if (!circle) continue;
    result.set(first.id, circle);
    result.set(second.id, null);
  }
  return result;
}

/** 绘制走线与铜胶片带入的板框描边。 */
export function renderGerbvTraces(context: GerbvSession, afterPads = false) {
  const {
    proj,
    planeNegLayerIds,
    altiumNegPlaneIds,
    exportProfile,
    kicadPlot,
    fromKicad,
    ensure,
    sampleOpts,
    filmOutlineLayerIds,
    filmUndefZeroLayerIds,
  } = context;
  const allegroNeg = (lid: number) =>
    exportProfile.vendor === "allegro" && planeNegLayerIds.has(lid) && !altiumNegPlaneIds.has(lid);
  // 负片胶片把 ETCH 排在 PIN/VIA 之后时，走线清除须晚于避让暗闪。
  const late = (lid: number) => allegroNeg(lid) && context.etchAfterPadsLayerIds.has(lid);
  // —— traces（直线 / 弧 / 贝塞尔）——
  // 工程中整圆由两段可编辑的半圆组成。制片参数允许时，按完整一周发出一条指令。
  const circles = context.fromAltiumVendor && !context.splitFullCircles && !afterPads
    ? closedTraceCircles(proj) : undefined;
  // 几何只取正式子段，网络归属由路径持有。
  for (const row of proj.rows("trace_segment")) {
    const lid = cellInt(row, "layer_id");
    if (late(lid) !== afterPads) continue;
    // Allegro Plot negative：走线按金标 LPC 清除。
    // Altium Internal Plane：plane 层 Track 金标为 NonConductor 开窗（按原 width 描边；
    // AD057 C,0.254×17 + C,0.5×3；AD013/025/052… 同构；含与板边重合的 2×pullback 段）。
    if (planeNegLayerIds.has(lid) && !altiumNegPlaneIds.has(lid) && !allegroNeg(lid)) continue;
    const clear = allegroNeg(lid);
    // KiCad 的正式线宽也是光圈直径，细线不能按显示下限加粗。
    const width = mm(cellNum(row, "width_mm"));
    if (fromKicad && !(width > 0)) continue;
    const adArc = context.fromAltiumVendor && cellInt(row, "segment_type") === 2;
    const w = fromKicad || adArc ? width : Math.max(0.05, width || 0.2);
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
    const circle = circles?.get(row.id);
    if (circle === null) continue;
    let seg = circle ?? (adArc ? altiumTraceArc(rawSeg) : resolveTraceArcCenter(rawSeg));
    // Allegro 整圆走线的弧中点位于直径对端，圆心取两端中点。
    if (exportProfile.vendor === "allegro" && rawSeg.st === 2 && rawSeg.x1 === rawSeg.x2 &&
        rawSeg.y1 === rawSeg.y2 && (rawSeg.rad ?? 0) > 0 && rawSeg.cx != null && rawSeg.cy != null) {
      const span = Math.hypot(rawSeg.cx - rawSeg.x1, rawSeg.cy - rawSeg.y1);
      if (Math.abs(span - 2 * rawSeg.rad!) < Math.abs(span - rawSeg.rad!))
        seg = { ...rawSeg, cx: (rawSeg.x1 + rawSeg.cx) / 2, cy: (rawSeg.y1 + rawSeg.cy) / 2 };
    }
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
            fromKicad,
            clear,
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
          strokeSegs(ensure(lid), lines, w, sampleOpts, fromKicad, clear);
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
            fromKicad,
            clear,
          );
        }
        continue;
      }
    }
    strokeSegs(ensure(lid), [seg], w, sampleOpts, fromKicad || adArc, clear);
  }

  // Cadence 铜胶片若列出 BOARD GEOMETRY/OUTLINE，金标用未定义线宽描已导入板框。
  // 同一板框在每张片上只进入一个阶段。旧工程未声明的层保持原有顺序。
  const outlines = [...filmOutlineLayerIds].filter(lid =>
    (allegroNeg(lid) && context.outlineAfterPadsLayerIds.has(lid)) === afterPads);
  if (outlines.length) {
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
      for (const lid of outlines) {
        const img = ensure(lid);
        for (const [cid, segs] of segsByContour) {
          if (!segs.length) continue;
          const srcW = figWidthMm.get(contourFig.get(cid) ?? "") ?? 0;
          const w = srcW > 0 ? srcW : filmUndefZeroLayerIds.has(lid) ? 0 : undefStrokeMm;
          if (w > 0) strokeSegs(img, segs, w, sampleOpts, fromKicad, allegroNeg(lid));
        }
      }
    }
  }

}
