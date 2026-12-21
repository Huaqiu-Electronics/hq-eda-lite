import { cellInt, cellNum } from "../../orm";
import { isUnplacedOwned } from "../board/objectViews";
import type { GerbvImage } from "./gerbvNative";
import {
  chainSegments,
  circlePoly,
  ellipsePoly,
  rectPoly,
  regularPolygon,
  roundRectPoly,
  type Polyline,
  type SegInput,
} from "./geomSample";
import {
  ALLEGRO_MACRO10_MM,
  ALLEGRO_MACRO11_MM,
  ALLEGRO_MACRO12_MM,
  type AllegroFabNcPrim,
} from "./allegroFabNcMacros";
import { figureLpcOptsFromProfile } from "./gerberExportProfile";
import {
  MM_TO_DBU,
  benchMark,
  isHoleContour,
  dbuMm,
  mm,
  MASK_LAYER_TOP,
  MASK_LAYER_BOTTOM,
  PASTE_LAYER_TOP,
  PASTE_LAYER_BOTTOM,
  defaultGraphicStrokeMm,
  SILK_LAYER_TOP,
  SILK_LAYER_BOTTOM,
} from "./gerbvCommon";
import {
  segFromRow,
  axisAlignedRectMmFromSegs,
  fillRegionWithHoleSegs,
  strokeSegs,
  strokePoly,
  plotRectOrderSegs,
  collapseBoardOutlineFilletChords,
  fillRegionWithHoles,
} from "./gerbvShapeGeometry";
import type { GerbvSession } from "./gerbvSession";
import { isAllegroPhotoplotOutline } from "./gerbvPhotoplot";
import type { GerbvCopperState } from "./gerbvCopperPours";
import type { GerbvPadState } from "./gerbvPadState";

/** 绘制线型图元与区域，并发布合并后的阻焊开窗。 */
export function renderGerbvGraphics(context: GerbvSession & GerbvCopperState & GerbvPadState) {
  const {
    altiumNegPlaneIds,
    altiumPlanePullbackMm,
    proj,
    ensure,
    sampleOpts,
    isCopperKeepoutPlot,
    copperOrder,
    splitFullCircles,
    pins,
    maskAsPoly,
    pushMaskStrokeCircle,
    pushMaskStrokeSegs,
    planeNegLayerIds,
    exportProfile,
    fromKicad,
    pushMaskOpening,
    fromAltiumVendor,
    maskOpenings,
    mergeMaskOpenings,
  } = context;
  let { tBench } = context;

  // Altium Internal Plane：板边 pullback 开窗（金标 NonConductor 笔宽 = 2×PULLBACKDISTANCE）。
  // 金标把板边写成 **plane 层 Track**（宽=2×pb）；上方 trace_segment 已描边。
  // 仅当该 plane 层没有任何 Track 时才用 board_outline 兜底，避免 AD057 等 1.016 双描（8 vs 金标 4）。
  if (altiumNegPlaneIds.size > 0 && altiumPlanePullbackMm > 1e-9) {
    const planesWithTracks = new Set<number>();
    for (const row of proj.rows("trace_segment")) {
      const lid = cellInt(row, "layer_id");
      if (altiumNegPlaneIds.has(lid)) planesWithTracks.add(lid);
    }
    const strokeW = 2 * altiumPlanePullbackMm;
    const outlineFigIds = new Set<string>();
    for (const row of proj.rows("area_figure")) {
      const id = String(row.id || "").trim();
      if (!id || id === "0") continue;
      // 表列 figure_name（非 name）
      if (String(row.figure_name || "") !== "board_outline") continue;
      outlineFigIds.add(id);
    }
    if (outlineFigIds.size > 0) {
      const contMeta = new Map<
        string,
        { type: number; segs: SegInput[] }
      >();
      for (const row of proj.rows("area_figure_contour")) {
        const figId = String(row.area_figure_id || "").trim();
        if (!outlineFigIds.has(figId)) continue;
        const cid = String(row.id || "").trim();
        if (!cid) continue;
        contMeta.set(cid, {
          type: cellInt(row, "contour_type"),
          segs: [],
        });
      }
      for (const row of proj.rows("area_figure_segment")) {
        const cid = String(row.contour_id || "").trim();
        const c = contMeta.get(cid);
        if (!c) continue;
        c.segs.push(
          segFromRow(row, "x1", "y1", "x2", "y2", "cx", "cy", "radius"),
        );
      }
      const outers: SegInput[][] = [];
      for (const c of contMeta.values()) {
        if (isHoleContour(c.type)) continue;
        if (c.segs.length < 1) continue;
        outers.push(c.segs);
      }
      for (const lid of altiumNegPlaneIds) {
        if (planesWithTracks.has(lid)) continue;
        const img = ensure(lid);
        for (const segs of outers) {
          strokeSegs(img, segs, strokeW, sampleOpts);
        }
      }
    }
  }

  // —— graphic_path：填充圆/多边形走 area_figure；此处一律描边（含闭合轮廓）——
  // source_shape_type=4 圆：按 diameter=min(w,h) parametric 两段半圆弧输出。
  // Altium（usage_raw 含 altium）：origin 是包围盒左下角，圆心 = origin + diam/2
  // （AD001 丝印圆 arc.cx/cy 与此一致；误用 origin 当圆心会整圈偏 -r，如 +5V 旁圆环）。
  // 勿把线宽抬到 ≥0.05：KiCad 填充 fp_poly 常带 width≈0.002 的“描边”，
  // 抬高后会在 area_figure 外包一圈假墨（jetson logo/OSHW F.Mask XOR）。
  const PATH_SHAPE_CIRCLE = 4;
    const pathMeta = new Map<
    string,
    {
      layer: number;
      width: number;
      shape: number;
      ox: number;
      oy: number;
      diam: number;
      closed: boolean;
      kicadProfile: boolean;
      usage: string;
    }
  >();
  for (const row of proj.rows("graphic_path")) {
    const id = String(row.id || "").trim();
    if (!id || id === "0") continue;
    const wStore = cellNum(row, "width_mm");
    const hStore = cellNum(row, "height_mm");
    const diamStore =
      wStore > 0 && hStore > 0
        ? Math.min(wStore, hStore)
        : Math.max(wStore, hStore);
    const layer = cellInt(row, "layer_id");
    const rawW = mm(cellNum(row, "line_width_mm", 100000));
    const shape = cellInt(row, "source_shape_type");
    const usage = String(row.usage_raw || "").toLowerCase();
    // Allegro ROUTE_KEEPOUT 常挂在导体 layer_id 上；ETCH 验收不能画成正铜。
    if (isCopperKeepoutPlot(layer, usage)) continue;
    // AD002：铜层 0.0254 整圆装饰弧金标不画（安装孔）。layer_id 空/0 都会落到顶铜。
    if (
      usage.includes("altium_arc") &&
      shape === PATH_SHAPE_CIRCLE &&
      diamStore > 0 &&
      rawW > 0 &&
      rawW <= 0.0254 + 1e-6 &&
      copperOrder.includes(String(layer))
    ) {
      continue;
    }
    let ox = cellNum(row, "origin_x_mm");
    let oy = cellNum(row, "origin_y_mm");
    // Altium Arc/Circle：Texts/Tracks 同源，origin=bbox 左下，非圆心。
    if (shape === PATH_SHAPE_CIRCLE && diamStore > 0 && usage.includes("altium")) {
      ox += diamStore / 2;
      oy += diamStore / 2;
    }
    pathMeta.set(id, {
      layer,
      width: defaultGraphicStrokeMm(layer, rawW),
      shape,
      ox,
      oy,
      diam: mm(diamStore),
      closed: cellInt(row, "is_closed") !== 0,
      kicadProfile: layer === 3000 && usage === "edge.cuts",
      usage,
    });
  }
  const pathSegs = new Map<string, (SegInput & { seq: number })[]>();
  for (const row of proj.rows("graphic_path_segment")) {
    const pid = String(row.graphic_path_id || "").trim();
    if (!pid || pid === "0") continue;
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
  const strokeCirclePath = (
    img: GerbvImage,
    ox: number,
    oy: number,
    diamMm: number,
    widthMm: number,
    /** Altium 丝印点 r≪w：金标 C0.15 沿几何 R 描边；勿走 KiCad 自交收成 C0.085（AD005）。 */
    altiumStroke = false,
  ) => {
    if (!(diamMm > 0)) return;
    const wIn = Math.max(0.01, widthMm);
    // ox/oy 为 store DBU；diam/width 为 mm（与 pathMeta 一致）。
    const rGeomMm = diamMm * 0.5;
    // KiCad：当线宽 ≥ 直径（自交）时，按内径 0～外径 (R+W/2) 的中径圆环描边：
    //   rPath = outer/2，pen = outer；与 plot 的 G02+I 一致（jetson 丝印 0.05/0.15 → 0.0625/0.125）。
    // 否则中心线半径 = 几何 R，笔宽 = W。
    let rPathMm = rGeomMm;
    let wMm = wIn;
    if (wIn + 1e-9 >= 2 * rGeomMm && !altiumStroke) {
      const outerMm = rGeomMm + wIn * 0.5;
      rPathMm = outerMm * 0.5;
      wMm = outerMm;
    }
    const rDbu = rPathMm * MM_TO_DBU;
    // splitFullCircles（Gerber 参数）：两段 180°；否则单段 360°（Altium G03）。
    const addArc = (img as unknown as { addArc?: Function }).addArc;
    if (typeof addArc === "function" && rDbu > 1e-3) {
      const xR = ox + rDbu;
      const xL = ox - rDbu;
      if (splitFullCircles) {
        addArc.call(
          img,
          dbuMm(ox),
          dbuMm(oy),
          dbuMm(xR),
          dbuMm(oy),
          dbuMm(xL),
          dbuMm(oy),
          wMm,
          true,
        );
        addArc.call(
          img,
          dbuMm(ox),
          dbuMm(oy),
          dbuMm(xL),
          dbuMm(oy),
          dbuMm(xR),
          dbuMm(oy),
          wMm,
          true,
        );
      } else {
        addArc.call(
          img,
          dbuMm(ox),
          dbuMm(oy),
          dbuMm(xR),
          dbuMm(oy),
          dbuMm(xR),
          dbuMm(oy),
          wMm,
          false,
        );
      }
      return;
    }
    const poly = circlePoly(ox, oy, rDbu, sampleOpts.circleSegments);
    strokePoly(img, poly.xs, poly.ys, widthMm);
  };
  /** 金标 NCDRILL_FIGURE：MACRO11/10/12 = 环 + 工具号笔画，非空心 G03。 */
  const flashAllegroFabNc = (
    img: GerbvImage,
    ox: number,
    oy: number,
    diamMm: number,
    usage: string,
  ) => {
    const cx = dbuMm(ox);
    const cy = dbuMm(oy);
    // MH→MACRO10；工具 V→MACRO12；其余过孔→MACRO11。
    const prims: AllegroFabNcPrim[] = usage.includes("allegro_fab_ncdrill12")
      ? ALLEGRO_MACRO12_MM
      : diamMm >= 1.8
        ? ALLEGRO_MACRO10_MM
        : ALLEGRO_MACRO11_MM;
    for (const p of prims) {
      if (p.t === "C") {
        img.addFlashCircle(cx + p.x, cy + p.y, p.d);
      } else {
        img.addLine(cx + p.x1, cy + p.y1, cx + p.x2, cy + p.y2, p.w);
      }
    }
  };
  let hasProfileStrokes = false;
  for (const [pid, m] of pathMeta) {
    if (isUnplacedOwned(pins.owners, pid)) continue;
    // KiCad 填充 poly 仍描边（常见 width=0.01）；跳过会在 Mask logo 等处留下
    // 1px file1_only 细缝。仅跳过真正零宽占位。勿把缺省线宽抬到 ≥0.05。
    if (m.closed && !(m.width > 1e-9)) continue;
    if (m.shape === PATH_SHAPE_CIRCLE && m.diam > 0) {
      if (m.usage.includes("allegro_fab_ncdrill")) {
        flashAllegroFabNc(ensure(m.layer), m.ox, m.oy, m.diam, m.usage);
      } else if (
        maskAsPoly &&
        (m.layer === MASK_LAYER_TOP || m.layer === MASK_LAYER_BOTTOM)
      ) {
        // PlotSolderMaskLayer：未填充圆走 TransformShapeToPolygon 后并入 min_width。
        pushMaskStrokeCircle(m.layer, m.ox, m.oy, m.diam, m.width);
      } else {
        strokeCirclePath(
          ensure(m.layer),
          m.ox,
          m.oy,
          m.diam,
          m.width,
          // 仅 r≪w 丝印点跳过 KiCad 自交收笔；其它 Altium 整圆保持原口径（护 AD003）。
          m.usage.includes("altium") && m.width + 1e-9 >= 2 * m.diam,
        );
      }
      hasProfileStrokes ||= m.kicadProfile;
      continue;
    }
    const segs = pathSegs.get(pid);
    if (!segs || !segs.length) continue;
    segs.sort((a, b) => a.seq - b.seq);
    // Mask 填充 poly：KiCad 同轮廓 hairline 描边；在 2540DPI 下 width≈0.002 仍不够盖住
    // 与光栅器差 1px 的 file1_only 细缝，抬到 0.01（1px@2540）对齐边缘而不致假墨。
    let strokeW = m.width;
    if (m.closed && (m.layer === 1000 || m.layer === 1001) && strokeW > 0 && strokeW < 0.01) {
      strokeW = 0.01;
    }
    // 底阻焊闭合 AA 矩形描边：PlotRect 角序（V5；054）。顶阻焊勿改。
    const strokeSegList =
      m.closed && m.layer === 1001 ? plotRectOrderSegs(segs) : segs;
    if (
      maskAsPoly &&
      (m.layer === MASK_LAYER_TOP || m.layer === MASK_LAYER_BOTTOM)
    ) {
      // 填充矩形的描边由 area_figure 开窗承担；未填充闭合/开放笔画进合并。
      if (!(m.closed && strokeW > 0 && strokeW < 0.01)) {
        pushMaskStrokeSegs(m.layer, strokeSegList, strokeW, m.closed);
      }
    } else {
      strokeSegs(ensure(m.layer), strokeSegList, strokeW, sampleOpts);
    }
    hasProfileStrokes ||= m.kicadProfile;
  }

  // —— line_figure（同 graphic_path：描边）——
  const lineMeta = new Map<string, { layer: number; width: number }>();
  for (const row of proj.rows("line_figure")) {
    const id = String(row.id || "").trim();
    if (!id || id === "0") continue;
    const layer = cellInt(row, "layer_id");
    const rawW = mm(cellNum(row, "line_width_mm", 100000));
    lineMeta.set(id, {
      layer,
      width: defaultGraphicStrokeMm(layer, rawW),
    });
  }
  const lineSegs = new Map<string, (SegInput & { seq: number })[]>();
  for (const row of proj.rows("line_figure_segment")) {
    const fid = String(row.line_figure_id || "").trim();
    if (!fid || fid === "0") continue;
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
    if (isUnplacedOwned(pins.owners, fid)) continue;
    const m = lineMeta.get(fid) || {
      layer: SILK_LAYER_TOP,
      width: 0.12,
    };
    if (!segs.length) continue;
    segs.sort((a, b) => a.seq - b.seq);
    if (
      maskAsPoly &&
      (m.layer === MASK_LAYER_TOP || m.layer === MASK_LAYER_BOTTOM)
    ) {
      pushMaskStrokeSegs(m.layer, segs, m.width, false);
    } else {
      strokeSegs(ensure(m.layer), segs, m.width, sampleOpts);
    }
  }

  tBench = benchMark("graphic_path+line", tBench);

  // —— area_figure：多轮廓（外环+孔），边=直线/弧/贝塞尔 ——
  type AreaFig = {
    figure_type: number;
    geometry_type: number;
    layer_id: number | null;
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
    usage: string;
    render_cache_font: string;
  };
  const areaFigs = new Map<string, AreaFig>();
  for (const row of proj.rows("area_figure")) {
    // Plot Outline is consumed by negative copper films rather than exported as a separate artwork file.
    if (isAllegroPhotoplotOutline(row)) continue;
    const fid = String(row.id || "").trim();
    if (!fid || fid === "0" || isUnplacedOwned(pins.owners, fid)) continue;
    const rawLid = String(row.layer_id ?? "").trim();
    const parsedLid = rawLid === "" ? null : Number(rawLid);
    let renderCacheFont = "";
    try {
      const meta = JSON.parse(String(row.raw_geom_json || "{}"));
      if (meta?.sourceRole === "text_render_cache") {
        renderCacheFont = String(meta.fontFace || "");
      }
    } catch {}
    areaFigs.set(fid, {
      figure_type: cellInt(row, "figure_type", -1),
      geometry_type: cellInt(row, "geometry_type"),
      layer_id:
        parsedLid !== null && Number.isFinite(parsedLid)
          ? Math.trunc(parsedLid)
          : null,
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
      usage: String(row.usage_raw || "").toLowerCase(),
      render_cache_font: renderCacheFont,
    });
  }

  type ContourMeta = {
    figId: string;
    type: number;
    seq: number;
    segs: (SegInput & { seq: number })[];
  };
  const contoursByFig = new Map<string, ContourMeta[]>();
  const contourIdToMeta = new Map<string, ContourMeta>();
  for (const row of proj.rows("area_figure_contour")) {
    const cid = String(row.id || "").trim();
    const figId = String(row.area_figure_id || "").trim();
    if (!cid || cid === "0" || !figId || figId === "0") continue;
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
    const cid = String(row.contour_id || "").trim();
    if (!cid || cid === "0") continue;
    const metaC = contourIdToMeta.get(cid);
    if (!metaC) continue;
    const seg = segFromRow(row, "x1", "y1", "x2", "y2", "cx", "cy", "radius");
    metaC.segs.push({ ...seg, seq: cellInt(row, "seq_no") });
  }

  // graphic_path 圆（source_shape_type=4）在笔宽≥直径时已等价实心圆；同位置
  // area_figure 填充圆勿再画，否则几何直径与外径 XOR。
  // 笔宽<直径则为细环，须与内实心圆并存：
  // - 丝印/装配/放置（Allegro）
  // - Mask（0378 dome：stroke r=2.35 w=1.5 + fill Ø3.1；禁启发式猜尺寸）
  const RING_PLUS_DISK_LAYERS = new Set([
    MASK_LAYER_TOP,
    MASK_LAYER_BOTTOM,
    1004,
    1005,
    2002,
    2003,
    2004,
    2005,
    2006,
  ]);
  const circlePathKeys = new Set<string>();
  for (const [, m] of pathMeta) {
    if (!(m.shape === PATH_SHAPE_CIRCLE && m.diam > 0)) continue;
    if (RING_PLUS_DISK_LAYERS.has(m.layer) && m.width + 1e-9 < m.diam) continue;
    circlePathKeys.add(
      `${m.layer}:${Math.round(m.ox)}:${Math.round(m.oy)}`
    );
  }

  const emittedFigs = new Set<string>();
  // 带孔外环先画、再画岛：否则后画的 %LPC*% 孔会清掉已填充的丝印 Logo（AD001 region_13 孔 ⊃ region_11）。
  const areaFigOrder = [...areaFigs.entries()].sort(([idA, a], [idB, b]) => {
    const listA = contoursByFig.get(idA) || [];
    const listB = contoursByFig.get(idB) || [];
    const holesA = listA.some((c) => isHoleContour(c.type)) ? 1 : 0;
    const holesB = listB.some((c) => isHoleContour(c.type)) ? 1 : 0;
    if (holesA !== holesB) return holesB - holesA;
    const areaA = Math.abs(a.width / MM_TO_DBU) * Math.abs(a.height / MM_TO_DBU);
    const areaB = Math.abs(b.width / MM_TO_DBU) * Math.abs(b.height / MM_TO_DBU);
    return areaB - areaA;
  });
  // render_cache：face 仍可解析时画文件 cache。KiCad ResolveFont 后 GetRenderCache
  // 在缺字替换（Microdigital→Verdana）时重建字形，金标不含文件 cache 顶点（0586/0684）。
  for (const [figId, fig] of areaFigOrder) {
    // 缺字/替换的取舍在导入侧（appendTextRenderCache）完成：仍在库内的 cache 图形即金标真源。
    const lid =
      fig.layer_id === 3000 || fig.figure_type === 3
        ? 3000
        : fig.layer_id !== null
          ? fig.layer_id
          : 3000;
    // 负片平面：跳过正片 area_figure；但 Altium plane 层显式 Fill/Region
    //（altium_fill* / altium_plane_clear*）金标为 NonConductor G36/%ADD*R* 开窗
    //（AD012/074/079 Fill；AD013 Plane KIND=0/1 Region），须暗绘而非跳过。
    const planeClearanceFig =
      fig.name.startsWith("altium_fill") ||
      fig.name.startsWith("altium_plane_clear");
    const planeFillClearance =
      planeClearanceFig &&
      (altiumNegPlaneIds.has(lid) || planeNegLayerIds.has(lid));
    if (
      (altiumNegPlaneIds.has(lid) || planeNegLayerIds.has(lid)) &&
      !planeFillClearance
    ) {
      continue;
    }
    // figure_type=2 / usage keepout：禁铜障碍，不进入导体 Gerber 正片。
    if (isCopperKeepoutPlot(lid, fig.usage, fig.figure_type)) continue;
    // 历史 altium_silk_clear（r≈1 启发）已停写；残留图元仍按暗描边环处理，勿 LPC。
    if (
      (fig.name === "altium_silk_clear" || fig.usage === "altium_silk_clear") &&
      (lid === SILK_LAYER_TOP || lid === SILK_LAYER_BOTTOM) &&
      fig.diameter > 0
    ) {
      const imgClear = ensure(lid);
      const diamMm = fig.diameter / MM_TO_DBU;
      const strokeMm = fig.corner_radius > 0 ? fig.corner_radius / MM_TO_DBU : 0.1;
      strokeCirclePath(imgClear, fig.ox, fig.oy, diamMm, strokeMm);
      emittedFigs.add(figId);
      continue;
    }
    // 层 74 上的 altium_region_* 不是 Profile（AD002 矩形）。外框/挖槽另有名字。
    if (lid === 3000 && fig.name.startsWith("altium_region")) continue;
    const kicadProfile = lid === 3000 && fig.usage === "edge.cuts";
    // 有 Edge 源笔画时跳过拼装外框 BoardOutline；保留 fill yes 的 Edge 开槽（G36）。
    if (kicadProfile && hasProfileStrokes && !fig.is_filled) continue;
    const img = ensure(lid);
    let strokeOnly = !fig.is_filled || fig.figure_type === 3;
    let strokeMm = 0.1;
    // Altium Profile：外框细描边(0.0254) + 内部挖槽 G36 填充。V5/Lite 常把两者都标成
    // figure_type=3；按包围盒区分，避免整板填充 XOR 或挖槽只剩描边。
    if (kicadProfile) {
      // 拼装外框：有源笔画时已跳过；无源笔画时描边。开槽 fill → G36。
      strokeOnly = !fig.is_filled;
    } else if (lid === 3000) {
      if (fig.is_filled) {
        strokeOnly = false;
      } else {
        const areaMm =
          (Math.abs(fig.width) / MM_TO_DBU) * (Math.abs(fig.height) / MM_TO_DBU);
        // board_outline / figure_type=3 一律 0.0254 中心线。面积阈 5000 漏掉
        // AD002（68.6×53.3 mm²≈3658），整板被填成 G36。
        if (areaMm > 5000 || fig.figure_type === 3 || fig.name === "board_outline") {
          strokeOnly = true;
          strokeMm = 0.0254;
        } else {
          strokeOnly = false;
        }
      }
    }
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
        // A zone hole is only transparent within its zone. It must not clear
        // independent mask apertures or legends already plotted underneath.
        const kicadArtworkZone = /^kicad_(mask|silk)_zone$/.test(fig.name);
        // Altium 阻焊/丝印带孔 area_figure：金标用同轮廓挖空（非层全局 %LPC*%）。
        // LPC 会清掉先画的焊盘开窗（AD004 安装孔旁 Logo：中心 3.1 孔误清 4.1 flash → ~7.5）。
        // KiCad Mask zone 亦走 localHoles（cut-in/keyhole）；勿 LPC（0242 大假孔误清）。
        // 中等孔数 earcut 碎三角由 js-gerbv CUTIN_HOLE_LIMIT 抬高修复（0519）。
        // Altium 阻焊/丝印带孔 area_figure：金标用同轮廓挖空（非层全局 %LPC*%）。
        // LPC 会清掉先画的焊盘开窗（AD004 安装孔旁 Logo；pads 在 area_figure 之前）。
        // Mask/Silk 默认 cut-in（保先画焊盘 flash）。名含 `_lpc` 时走 %LPC*%
        //（AD071 无通孔盘 ShapeBased：cut-in 桥留左侧条带；金标清圆心无盘可 LPC）。
        const altiumArtworkLocalHole =
          holes.length > 0 &&
          !/_lpc(?:_|$)/.test(fig.name) &&
          (lid === SILK_LAYER_TOP ||
            lid === SILK_LAYER_BOTTOM ||
            lid === MASK_LAYER_TOP ||
            lid === MASK_LAYER_BOTTOM);
        // 外形挖槽 LPC：Altium Profile 切线弦；其余走 exportProfile 采样口径。
        const isMaskLayer =
          lid === MASK_LAYER_TOP || lid === MASK_LAYER_BOTTOM;
        const figLpc = {
          ...figureLpcOptsFromProfile(
            exportProfile,
            lid === 3000 && !kicadProfile && exportProfile.sample.lpcTangentChords,
          ),
          // Altium 图元：信 SA/EA·a1/a2 存盘 cw（可 >180°，AD070 铜内凹）。
          // 出口不再劣弧覆盖；圆角/扇区由导入正式扫角对齐（曾把优弧拧成外凸）。
          minorArcFix: false,
          // 阻焊键孔：金标 2.5°+5°k 半步弦；用负 chordMm 走 5° 角步（见 segsToLpcCmds）。
          ...(isMaskLayer ? { altiumArcChordMm: -1 } : {}),
          sample: sampleOpts,
        };
        // 无孔单环轴对齐矩形 → R 光圈 flash（AD003 丝印 Fill；AD004 铜/阻焊 Fill）。
        // 铜/Mask 仅限 altium_fill*：全层 flash 曾抬 AD001/AD002 XOR；J4 底层 Fill
        // 金标是 %ADD*R*（1.25×2.30 等），G36 外缘 1px → B.Cu/B Mask ~0.14/0.10。
        // Paste 层 Fill 亦 %ADD*R*（AD006 0.55×1.1 / 0.8×0.2）；旧「Paste 仍 G36」
        // 与金标 flash 差 1px 边条。
        // KiCad 丝印金标对 AA 矩形走 G36（非 R flash）；R 与 G36 1px 边带累加
        // 可超丝印阈值（085 B Silk 411 个 5 点 G36→R → sig≈1.21）。
        const silkAaRect =
          !fromKicad &&
          (lid === SILK_LAYER_TOP || lid === SILK_LAYER_BOTTOM);
        const altiumFillAaRect =
          fig.name.startsWith("altium_fill") &&
          ((lid >= 0 && lid < 1000) ||
            lid === MASK_LAYER_TOP ||
            lid === MASK_LAYER_BOTTOM ||
            lid === PASTE_LAYER_TOP ||
            lid === PASTE_LAYER_BOTTOM);
        if (
          !strokeOnly &&
          holes.length === 0 &&
          outers.length === 1 &&
          (silkAaRect || altiumFillAaRect) &&
          typeof (img as { addFlashRect?: Function }).addFlashRect === "function"
        ) {
          const rect = axisAlignedRectMmFromSegs(outers[0]);
          if (rect) {
            (img as { addFlashRect: Function }).addFlashRect(
              rect.cx,
              rect.cy,
              rect.w,
              rect.h,
              false,
            );
            emittedFigs.add(figId);
            continue;
          }
        }
        // min_width>0：无孔填充阻焊图元并入 maskOpenings（与焊盘同批合并）。
        // 有孔 zone 仍即时写出（Clipper1/Clipper2 整树并入均抬 XOR，见 NOTES）。
        // 无孔 Mask 图元（含 fp_rect/poly 与 zone）：Pcbnew GenerateLayerPoly 一律 Inflate。
        if (maskAsPoly && isMaskLayer && !strokeOnly && holes.length === 0) {
          const asArtwork = false;
          for (let i = 0; i < outers.length; i++) {
            const oi =
              lid === 1001 ? plotRectOrderSegs(outers[i]!) : outers[i]!;
            const poly = chainSegments(oi, sampleOpts);
            if (poly.xs.length < 3) continue;
            pushMaskOpening(
              lid,
              poly.xs.map((x, j) => ({
                X: Math.round(x),
                Y: Math.round(poly.ys[j]!),
              })),
              undefined,
              asArtwork,
            );
          }
          emittedFigs.add(figId);
          continue;
        }
        // 底阻焊填充 AA 矩形：PlotRect 角序（V5；054）。顶阻焊勿改。
        // AD005 board_outline：大圆角折线 → 单段 Arc（金标 G03）。
        const collapseOutline =
          strokeOnly &&
          lid === 3000 &&
          exportProfile.vendor === "altium" &&
          (fig.figure_type === 3 || fig.name === "board_outline");
        const outer0raw =
          !strokeOnly && lid === 1001
            ? plotRectOrderSegs(outers[0])
            : outers[0]!;
        const outer0 = collapseOutline
          ? collapseBoardOutlineFilletChords(outer0raw)
          : outer0raw;
        fillRegionWithHoleSegs(
          img,
          outer0,
          holes,
          strokeOnly,
          strokeMm,
          kicadArtworkZone || altiumArtworkLocalHole,
          figLpc,
        );
        for (let i = 1; i < outers.length; i++) {
          const oiRaw =
            !strokeOnly && lid === 1001
              ? plotRectOrderSegs(outers[i])
              : outers[i]!;
          const oi = collapseOutline
            ? collapseBoardOutlineFilletChords(oiRaw)
            : oiRaw;
          fillRegionWithHoleSegs(
            img,
            oi,
            [],
            strokeOnly,
            strokeMm,
            false,
            figLpc,
          );
        }
        // Internal Plane 负片：Edge 挖槽 G36 须同步清铜（金标 Plane≡Profile 挖槽）。
        // 挖槽外廓再按板级 PULLBACKDISTANCE 外扩：金标 bbox≈几何+2×pullback
        //（AD009 6.019→~7.05 / 4.084→~5.11）；与板边 NonConductor 笔宽 2×pullback 同源。
        // board_outline 外框仍只走 pullback 描边（勿填整板）。
        if (
          lid === 3000 &&
          !strokeOnly &&
          fig.name !== "board_outline" &&
          altiumNegPlaneIds.size > 0 &&
          fromAltiumVendor
        ) {
          const planeLpc = {
            ...figLpc,
            altiumProfile: true,
            lpcTangentChords: !!exportProfile.sample.lpcTangentChords,
          };
          // 金标 Plane 挖槽是 G36 开窗本身（AD076/AD009）；再按 2×pullback
          // 描 G36 外廓会把开窗向外扩一圈（AD076 InP 0.5mm 边条 ~7.1）。
          for (const planeLid of altiumNegPlaneIds) {
            const pimg = ensure(planeLid);
            fillRegionWithHoleSegs(
              pimg,
              outer0,
              holes,
              false,
              strokeMm,
              false,
              planeLpc,
            );
            for (let i = 1; i < outers.length; i++) {
              const oiRaw = outers[i]!;
              const oi = collapseOutline
                ? collapseBoardOutlineFilletChords(oiRaw)
                : oiRaw;
              fillRegionWithHoleSegs(
                pimg,
                oi,
                [],
                false,
                strokeMm,
                false,
                planeLpc,
              );
            }
          }
        }
        emittedFigs.add(figId);
        continue;
      }
    }

    // 无段：按 geometry_type 生成
    const gt = fig.geometry_type;
    let poly: Polyline | null = null;
    if (gt === 2 && fig.diameter > 0) {
      const key = `${lid}:${Math.round(fig.ox)}:${Math.round(fig.oy)}`;
      if (circlePathKeys.has(key)) {
        emittedFigs.add(figId);
        continue;
      }
      // 填充圆：KiCad 用中径圆弧（非 G36 多边形）；diameter 为外径。
      // Allegro F7 极性点与金标一致走 G36 实心圆（addCircle+endArea）。
      const diamMm = fig.diameter / MM_TO_DBU;
      if (diamMm > 0 && !strokeOnly) {
        // AD005 丝印实心点（altium_silk_dot）：金标 %ADD*C0.15*%D03；勿走 ring/弦化。
        if (fig.usage.includes("altium_silk_dot") && typeof img.addFlashCircle === "function") {
          img.addFlashCircle(dbuMm(fig.ox), dbuMm(fig.oy), diamMm, false);
          emittedFigs.add(figId);
          continue;
        }
        if (fig.usage.includes("allegro")) {
          // 金标 AST 角标 Ø3.3：G36 + 单段整圆 G03（`G03I…J…`，起终点同）；
          // 两段半圆弧在 2540DPI 边界多 file2（样板 03 NE ~0.63）。小 F7 点同路径。
          // 拒：折线圆；整跳角标圆（曾 AST→7.8 file1）。须搭配含 Cadence 行宽的 js-gerbv。
          const cx = dbuMm(fig.ox);
          const cy = dbuMm(fig.oy);
          const r = diamMm / 2;
          const createPolygon = (img as unknown as { createPolygon?: Function })
            .createPolygon;
          if (typeof createPolygon === "function" && r > 0) {
            const area = createPolygon.call(img, cx + r, cy);
            if (area && typeof area.addPolygonArc === "function") {
              area.addPolygonArc(cx, cy, cx + r, cy, false);
              if (typeof area.endArea === "function") area.endArea();
              emittedFigs.add(figId);
              continue;
            }
          }
        }
        // KiCad 金标填充圆：两段 180° G02，路径半径=外径/4、孔径=外径/2。
        // addCircleRing 固定 G03，半圆弧栅格与同目录 Gerber 不一致（0432 F Mask）。
        if (fromKicad) {
          const plotW = diamMm / 2;
          const rPath = plotW / 2;
          const rDbu = rPath * MM_TO_DBU;
          const addArc = (img as unknown as { addArc?: Function }).addArc;
          if (typeof addArc === "function" && rDbu > 1e-3) {
            const xR = fig.ox + rDbu;
            const xL = fig.ox - rDbu;
            addArc.call(
              img,
              dbuMm(fig.ox),
              dbuMm(fig.oy),
              dbuMm(xR),
              dbuMm(fig.oy),
              dbuMm(xL),
              dbuMm(fig.oy),
              plotW,
              true,
            );
            addArc.call(
              img,
              dbuMm(fig.ox),
              dbuMm(fig.oy),
              dbuMm(xL),
              dbuMm(fig.oy),
              dbuMm(xR),
              dbuMm(fig.oy),
              plotW,
              true,
            );
            emittedFigs.add(figId);
            continue;
          }
        }
        const ring = (img as unknown as { addCircleRing?: Function })
          .addCircleRing;
        if (typeof ring === "function") {
          ring.call(img, dbuMm(fig.ox), dbuMm(fig.oy), diamMm, diamMm);
          emittedFigs.add(figId);
          continue;
        }
        const plotW = diamMm / 2;
        const rPath = plotW / 2;
        const rDbu = rPath * MM_TO_DBU;
        const addArc = (img as unknown as { addArc?: Function }).addArc;
        if (typeof addArc === "function" && rDbu > 1e-3) {
          const xR = fig.ox + rDbu;
          addArc.call(
            img,
            dbuMm(fig.ox),
            dbuMm(fig.oy),
            dbuMm(xR),
            dbuMm(fig.oy),
            dbuMm(xR),
            dbuMm(fig.oy),
            plotW,
            false,
          );
          emittedFigs.add(figId);
          continue;
        }
      }
      poly = circlePoly(
        fig.ox,
        fig.oy,
        fig.diameter * 0.5,
        sampleOpts.circleSegments,
      );
    } else if (gt === 3 && fig.width && fig.height) {
      poly = roundRectPoly(
        fig.ox,
        fig.oy,
        fig.width,
        fig.height,
        fig.corner_radius,
        sampleOpts.roundRectArcSteps,
      );
    } else if ((gt === 4 || gt === 0) && fig.width && fig.height && !fig.sides) {
      // 椭圆（geometry_type=4 在部分字典）或矩形兜底
      if (fig.name.toLowerCase().includes("ellipse") || fig.diameter > 0) {
        poly = ellipsePoly(
          fig.ox + fig.width / 2,
          fig.oy + fig.height / 2,
          fig.width / 2,
          fig.height / 2,
          sampleOpts.circleSegments,
        );
      } else if (
        !strokeOnly &&
        (lid === SILK_LAYER_TOP || lid === SILK_LAYER_BOTTOM) &&
        typeof (img as { addFlashRect?: Function }).addFlashRect === "function"
      ) {
        // 与带段矩形同一口径：R flash，避免 G36 外缘（仅丝印 Fill）。
        (img as { addFlashRect: Function }).addFlashRect(
          dbuMm(fig.ox + fig.width / 2),
          dbuMm(fig.oy + fig.height / 2),
          dbuMm(fig.width),
          dbuMm(fig.height),
          false,
        );
        emittedFigs.add(figId);
        continue;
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
      const isMaskLid =
        lid === MASK_LAYER_TOP || lid === MASK_LAYER_BOTTOM;
      if (maskAsPoly && isMaskLid && !strokeOnly && poly.xs.length >= 3) {
        pushMaskOpening(
          lid,
          poly.xs.map((x, j) => ({
            X: Math.round(x),
            Y: Math.round(poly.ys[j]!),
          })),
          undefined,
          false,
        );
      } else {
        fillRegionWithHoles(img, poly, [], strokeOnly);
      }
      emittedFigs.add(figId);
    }
  }

  // KiCad PlotSolderMaskLayer：焊盘 + Mask 图元开窗统一膨胀-合并-收缩后写出。
  // 保留环孔与孔内岛（fillRegionWithHoles）；勿只填外环（0830 QFN 中心 EP）。
  if (maskAsPoly && maskOpenings.size) {
    for (const [maskLid, openings] of maskOpenings) {
      const merged = mergeMaskOpenings(openings);
      const img = ensure(maskLid);
      for (const poly of merged) {
        if (poly.outer.length < 3) continue;
        fillRegionWithHoles(
          img,
          {
            xs: poly.outer.map((pt) => pt.X),
            ys: poly.outer.map((pt) => pt.Y),
          },
          poly.holes.map((h) => ({
            xs: h.map((pt) => pt.X),
            ys: h.map((pt) => pt.Y),
          })),
          false,
        );
      }
    }
  }

  tBench = benchMark("area_figure", tBench);

  // 禁止 graphic_object.geom_json / raw_geom_json 几何兜底（等于用金标旁路数据）。
  // 图形一律走 area_figure / graphic_path / line_figure 段表。

  return tBench;
}
