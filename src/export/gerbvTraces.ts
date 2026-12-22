import { cellInt, cellNum } from "../../orm";
import type { SegInput } from "./geomSample";
import { kicadTrackArcPlot } from "./kicadTrackArc";
import { MM_TO_DBU, mm, MASK_LAYER_TOP, MASK_LAYER_BOTTOM } from "./gerbvCommon";
import { segFromRow, resolveTraceArcCenter, strokeSegs } from "./gerbvShapeGeometry";
import type { GerbvSession } from "./gerbvSession";

/** 绘制走线与铜胶片带入的板框描边。 */
export function renderGerbvTraces(context: GerbvSession) {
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
  // —— traces（直线 / 弧 / 贝塞尔）——
  // 几何只用 x1/y1/… 列；raw_geom_json 在 AD 导入里常是 net 元数据，禁止当几何。
  for (const row of proj.rows("trace_segment")) {
    const lid = cellInt(row, "layer_id");
    // Allegro Plot negative：不画正片走线。
    // Altium Internal Plane：plane 层 Track 金标为 NonConductor 开窗（按原 width 描边；
    // AD057 C,0.254×17 + C,0.5×3；AD013/025/052… 同构；含与板边重合的 2×pullback 段）。
    if (planeNegLayerIds.has(lid) && !altiumNegPlaneIds.has(lid)) continue;
    // KiCad 的正式线宽也是光圈直径，细线不能按显示下限加粗。
    const width = mm(cellNum(row, "width_mm"));
    if (fromKicad && !(width > 0)) continue;
    const w = fromKicad ? width : Math.max(0.05, width || 0.2);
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
    const seg = resolveTraceArcCenter(rawSeg);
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
          strokeSegs(ensure(lid), lines, w, sampleOpts, fromKicad);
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
          );
        }
        continue;
      }
    }
    strokeSegs(ensure(lid), [seg], w, sampleOpts, fromKicad);
  }

  // Cadence 铜胶片若列出 BOARD GEOMETRY/OUTLINE，金标用未定义线宽描已导入板框。
  if (filmOutlineLayerIds.size > 0) {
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
      for (const lid of filmOutlineLayerIds) {
        const img = ensure(lid);
        for (const [cid, segs] of segsByContour) {
          if (!segs.length) continue;
          const srcW = figWidthMm.get(contourFig.get(cid) ?? "") ?? 0;
          const w = srcW > 0 ? srcW : filmUndefZeroLayerIds.has(lid) ? 0 : undefStrokeMm;
          if (w > 0) strokeSegs(img, segs, w, sampleOpts, fromKicad);
        }
      }
    }
  }

}
