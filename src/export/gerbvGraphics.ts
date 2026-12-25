import { LayerType } from "../kicad/layers";
import { fractureIsland } from "../kicad/fractureRing";
import { cellInt, cellNum } from "../../orm";
import { isUnplacedOwned } from "../board/objectViews";
import {
  chainSegments,
  circlePoly,
  ellipsePoly,
  kicadMaskCirclePoly,
  rectPoly,
  regularPolygon,
  roundRectPoly,
  type Polyline,
  type SegInput,
} from "./geomSample";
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
  SILK_LAYER_TOP,
  SILK_LAYER_BOTTOM,
} from "./gerbvCommon";
import {
  segFromRow,
  axisAlignedRectMmFromSegs,
  fillRegionWithHoleSegs,
  strokeSegs,
  plotRectOrderSegs,
  fillRegionWithHoles,
} from "./gerbvShapeGeometry";
import type { GerbvSession } from "./gerbvSession";
import { isAllegroPhotoplotOutline } from "./gerbvPhotoplot";
import type { GerbvCopperState } from "./gerbvCopperPours";
import type { GerbvPadState } from "./gerbvPadState";

import { PATH_SHAPE_CIRCLE, renderGraphicPaths } from "./gerbvGraphicPaths";
import { maskTextIslands } from "./maskTextPoly";

/** 绘制线型图元与区域，并发布合并后的阻焊开窗。 */
export function renderGerbvGraphics(context: GerbvSession & GerbvCopperState & GerbvPadState) {
  const {
    altiumNegPlaneIds,
    altiumPlanePullbackMm,
    proj,
    ensure,
    sampleOpts,
    isCopperKeepoutPlot,
    pins,
    maskAsPoly,
    planeNegLayerIds,
    exportProfile,
    fromKicad,
    pushMaskOpening,
    pushMaskArea,
    pushMaskPaths,
    fromAltiumVendor,
    maskOpenings,
    mergeMaskOpenings,
    maskHalfNm,
    maskMaxErrDbu,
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

  // Cadence 贴装/装配/丝印胶片先画区域，再描边。丝印金标在 G36/LPC 之后才走线；
  // 先描边再 LPC 会清掉落在开窗里的丝印笔画。
  const allegroArtworkLayers =
    exportProfile.vendor === "allegro"
      ? new Set([
          SILK_LAYER_TOP,
          SILK_LAYER_BOTTOM,
          LayerType.AssemblyTop,
          LayerType.AssemblyBottom,
          LayerType.PlacementTop,
          LayerType.PlacementBottom,
          LayerType.PlacementAll,
          2100,
          2101,
          2102,
        ])
      : null;
  const { pathMeta, strokeCirclePath, hasProfileStrokes } = renderGraphicPaths(
    context,
    allegroArtworkLayers ? { skipLayers: allegroArtworkLayers } : undefined,
  );
  tBench = benchMark("graphic_path+line", tBench);

  // —— area_figure：多轮廓（外环+孔），边=直线/弧/贝塞尔 ——
  type AreaFig = {
    figure_type: number;
    geometry_type: number;
    source_shape_type: number;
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
  };
  const areaFigs = new Map<string, AreaFig>();
  for (const row of proj.rows("area_figure")) {
    // Plot Outline is consumed by negative copper films rather than exported as a separate artwork file.
    if (isAllegroPhotoplotOutline(row)) continue;
    const fid = String(row.id || "").trim();
    if (!fid || fid === "0" || isUnplacedOwned(pins.owners, fid)) continue;
    const rawLid = String(row.layer_id ?? "").trim();
    const parsedLid = rawLid === "" ? null : Number(rawLid);
    areaFigs.set(fid, {
      figure_type: cellInt(row, "figure_type", -1),
      geometry_type: cellInt(row, "geometry_type"),
      source_shape_type: cellInt(row, "source_shape_type"),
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
  const figSortArea = (id: string, fig: { width: number; height: number }) => {
    const stored = Math.abs(fig.width / MM_TO_DBU) * Math.abs(fig.height / MM_TO_DBU);
    if (stored > 0) return stored;
    // Allegro 丝印框宽高常为 0。后画的 LPC 孔会清掉已落入框内的小岛（33 TSLK）。
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const contour of contoursByFig.get(id) || []) {
      if (isHoleContour(contour.type)) continue;
      for (const seg of contour.segs) {
        minX = Math.min(minX, seg.x1, seg.x2);
        minY = Math.min(minY, seg.y1, seg.y2);
        maxX = Math.max(maxX, seg.x1, seg.x2);
        maxY = Math.max(maxY, seg.y1, seg.y2);
      }
    }
    if (!Number.isFinite(minX) || !Number.isFinite(minY)) return 0;
    return Math.abs(maxX - minX) * Math.abs(maxY - minY) / (MM_TO_DBU * MM_TO_DBU);
  };
  const areaFigOrder = [...areaFigs.entries()].sort(([idA, a], [idB, b]) => {
    const listA = contoursByFig.get(idA) || [];
    const listB = contoursByFig.get(idB) || [];
    const holesA = listA.some((c) => isHoleContour(c.type)) ? 1 : 0;
    const holesB = listB.some((c) => isHoleContour(c.type)) ? 1 : 0;
    if (holesA !== holesB) return holesB - holesA;
    return figSortArea(idB, b) - figSortArea(idA, a);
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
    // 板框源笔画携带实际线宽。负片暗底的辅助外框不再重复画到独立板框片上。
    const boardProfile = lid === 3000 && fig.usage === "board_geometry";
    if ((kicadProfile || boardProfile) && hasProfileStrokes && !fig.is_filled) continue;
    const img = ensure(lid);
    let strokeOnly = !fig.is_filled || fig.figure_type === 3;
    let strokeMm = 0.1;
    if (kicadProfile) {
      // 拼装外框：有源笔画时已跳过；无源笔画时描边。开槽 fill → G36。
      strokeOnly = !fig.is_filled;
    } else if (lid === 3000 && fromAltiumVendor) {
      // AD 外框和槽分别以描边和填充保存，尺寸不影响制版方式。
      strokeOnly = !fig.is_filled;
      strokeMm = 0.0254;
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
        const kicadArtworkZone = /^kicad_(mask|silk|paste)_zone$/.test(fig.name);
        // Altium 阻焊/丝印带孔 area_figure：金标用同轮廓挖空（非层全局 %LPC*%）。
        // LPC 会清掉先画的焊盘开窗（AD004 安装孔旁 Logo：中心 3.1 孔误清 4.1 flash → ~7.5）。
        // KiCad Mask zone 亦走 localHoles（cut-in/keyhole）；勿 LPC（0242 大假孔误清）。
        // 中等孔数 earcut 碎三角由 js-gerbv CUTIN_HOLE_LIMIT 抬高修复（0519）。
        // Altium 阻焊/丝印带孔 area_figure：金标用同轮廓挖空（非层全局 %LPC*%）。
        // LPC 会清掉先画的焊盘开窗（AD004 安装孔旁 Logo；pads 在 area_figure 之前）。
        // Mask/Silk 默认 cut-in（保先画焊盘 flash）。名含 `_lpc` 时走 %LPC*%
        //（AD071 无通孔盘 ShapeBased：cut-in 桥留左侧条带；金标清圆心无盘可 LPC）。
        // A closed single ARC is a native circle. Flash the clear aperture after its
        // own outer contour, before later artwork can draw inside the hole.
        const artworkShape = exportProfile.vendor === "allegro" && fig.source_shape_type === 3 && (
          (fig.usage === "allegro_silk" && (lid === SILK_LAYER_TOP || lid === SILK_LAYER_BOTTOM)) ||
          (fig.usage === "allegro_placement" && lid === LayerType.PlacementTop));
        const clearCircles = artworkShape && !strokeOnly && outers.length === 1 && holes.length > 0 &&
          typeof img.addFlashCircle === "function" && holes.every(([s, ...tail]) =>
            !tail.length && s?.st === 2 && (s.rad ?? 0) > 0 && s.cx != null && s.cy != null &&
            s.x1 === s.x2 && s.y1 === s.y2);
        // Allegro 丝印金标把 VOID 写成独立 LPC G36，不用 cut-in 并进外环。
        // 09/32 底丝印的弓形开窗与同目录金标差在这一步。
        const allegroSilkLpc =
          exportProfile.vendor === "allegro" &&
          (lid === SILK_LAYER_TOP || lid === SILK_LAYER_BOTTOM);
        const altiumArtworkLocalHole =
          !allegroSilkLpc &&
          !clearCircles && holes.length > 0 &&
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
        // AD 丝印路径保留 G36 轮廓，矩形 Fill 才能使用矩形光圈。名称和长宽不决定图元类型。
        const silkAaRect =
          !artworkShape && !fromKicad && (!fromAltiumVendor || fig.source_shape_type === 1) &&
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
        // 实心多边形已在导入时拆为每岛一面。孔与所属外环一起参与最小阻焊桥合并。
        // 有孔的源 zone 仍按其分层填充直接出图，不能用图元规则重算。
        const maskPolygon = fromKicad && fig.name === "kicad_filled_poly";
        if (maskAsPoly && isMaskLayer && !strokeOnly && (!holes.length || maskPolygon)) {
          const contour = (segs: SegInput[]) => {
            const poly = chainSegments(segs, sampleOpts);
            return poly.xs.map((x, j) => ({
              X: Math.round(x), Y: Math.round(poly.ys[j]!),
            }));
          };
          const inner = holes.map(contour);
          for (const outer of outers) {
            const ordered = lid === 1001 ? plotRectOrderSegs(outer) : outer;
            pushMaskArea(lid, contour(ordered), inner);
          }
          emittedFigs.add(figId);
          continue;
        }
        // 底阻焊填充 AA 矩形：PlotRect 角序（V5；054）。顶阻焊勿改。
        const outer0 =
          !strokeOnly && lid === 1001
            ? plotRectOrderSegs(outers[0])
            : outers[0]!;
        fillRegionWithHoleSegs(
          img,
          outer0,
          clearCircles ? [] : holes,
          strokeOnly,
          strokeMm,
          kicadArtworkZone || altiumArtworkLocalHole,
          figLpc,
        );
        if (clearCircles) {
          for (const [s] of holes) {
            img.addFlashCircle!(dbuMm(s!.cx!), dbuMm(s!.cy!), dbuMm(2 * s!.rad!), true);
          }
        }
        for (let i = 1; i < outers.length; i++) {
          const oi =
            !strokeOnly && lid === 1001
              ? plotRectOrderSegs(outers[i])
              : outers[i]!;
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
              const oi = outers[i]!;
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
        // PlotSolderMaskLayer / GenerateLayerPoly：min_width>0 时填充圆走
        // TransformCircleToPolygon，半径 = r + stroke/2，再与其它开窗胀缩合并。
        const isMaskLid =
          lid === MASK_LAYER_TOP || lid === MASK_LAYER_BOTTOM;
        if (maskAsPoly && isMaskLid) {
          const radius = Math.trunc(fig.diameter / 2);
          const circle = (extra: number) => {
            const ring = kicadMaskCirclePoly(
              fig.ox,
              fig.oy,
              radius + extra,
              maskMaxErrDbu,
            );
            return ring.xs.map((x, j) => ({
              X: Math.round(x),
              Y: Math.round(ring.ys[j]!),
            }));
          };
          const exact = circle(0);
          pushMaskOpening(
            lid,
            exact,
            maskHalfNm > 0 ? circle(maskHalfNm) : exact,
          );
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

  // 笔画字在 min_width 合并前收成开窗。孔径描边不进入 GenerateLayerPoly。
  if (maskAsPoly && fromKicad) {
    for (const row of proj.rows("graphic_label")) {
      const lid = cellInt(row, "layer_id");
      if (lid !== MASK_LAYER_TOP && lid !== MASK_LAYER_BOTTOM) continue;
      const text = String(row.text || "");
      if (!text || isUnplacedOwned(pins.owners, String(row.id || "").trim())) continue;
      let props: Record<string, unknown> | null = null;
      try {
        props = JSON.parse(String(row.properties_json || "{}"));
      } catch {}
      if (props?.kicadRenderCache === true) continue;
      const fontType = String(row.font_type || "").toLowerCase();
      if (fontType.includes("true") || cellInt(row, "is_use_ttfonts")) continue;
      if (cellInt(row, "is_inverted") || cellInt(row, "is_inverted_rect")) continue;
      const heightMm = Math.max(mm(cellNum(row, "font_size_mm")), mm(cellNum(row, "text_height_mm")));
      const sizeMm = heightMm > 0 ? heightMm : 0.4;
      let strokeMm = mm(cellNum(row, "stroke_width_mm"));
      let charWidthMm = Number(props?.charWidthMm) > 0 ? Number(props?.charWidthMm) : sizeMm;
      if (!(strokeMm > 0) && Number(props?.thicknessMm) > 0) strokeMm = Number(props?.thicknessMm);
      if (!(strokeMm > 0)) strokeMm = sizeMm * 0.12;
      const maxPen = 0.25 * Math.min(Math.abs(sizeMm), Math.abs(charWidthMm));
      if (maxPen > 0 && strokeMm > maxPen) strokeMm = maxPen;
      const alignRaw = String(row.text_align || "left").toLowerCase();
      const align: "left" | "center" | "right" =
        alignRaw === "center" || alignRaw === "middle" ? "center" : alignRaw === "right" ? "right" : "left";
      const baseline = String(row.text_baseline || row.origin_type || "").toLowerCase();
      let valign: "baseline" | "bottom" | "center" | "top" = "baseline";
      if (baseline.includes("top")) valign = "top";
      else if (baseline.includes("bottom")) valign = "bottom";
      else if (baseline.includes("center") || baseline.includes("middle")) valign = "center";
      let angle = ((Number(row.rotation_deg) || 0) % 360 + 360) % 360;
      const mirrored = cellInt(row, "is_mirrored") !== 0 || props?.kicadMirror === true;
      if (props?.kicadMirror === true && cellInt(row, "is_mirrored") === 0) {
        angle = ((angle - 180) % 360 + 360) % 360;
      }
      const islands = maskTextIslands(
        mm(cellNum(row, "origin_x_mm")),
        mm(cellNum(row, "origin_y_mm")),
        text,
        {
          height: sizeMm,
          charWidth: charWidthMm,
          strokeWidth: strokeMm,
          align,
          valign,
          angle,
          italic: cellInt(row, "is_italic") !== 0,
          mirrorX: mirrored,
          layout: "kicad",
        },
        maskHalfNm,
        maskMaxErrDbu,
      );
      const toNm = (p: { x: number; y: number }) => ({
        X: Math.round(p.x * 1e6),
        Y: Math.round(p.y * 1e6),
      });
      const orient = (ring: { X: number; Y: number }[], ccw: boolean) => {
        let area = 0;
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
          area += ring[j]!.X * ring[i]!.Y - ring[i]!.X * ring[j]!.Y;
        }
        if ((ccw && area < 0) || (!ccw && area > 0)) return ring.slice().reverse();
        return ring;
      };
      const pathsOf = (island: { outer: { x: number; y: number }[]; holes: { x: number; y: number }[][] }) => [
        orient(island.outer.map(toNm), true),
        ...island.holes.map((hole) => orient(hole.map(toNm), false)),
      ];
      const count = Math.max(islands.exact.length, islands.inflated.length);
      for (let i = 0; i < count; i++) {
        const exact = islands.exact[i];
        const inflated = islands.inflated[i] ?? exact;
        if (!exact || exact.outer.length < 3) continue;
        pushMaskPaths(lid, pathsOf(exact), inflated ? pathsOf(inflated) : undefined);
      }
    }
  }

  // 最小阻焊桥布尔运算已经确定每个岛及其直接孔。KiCad 在出图前
  // 按岛连接这些孔，同层的其他开窗不能被全局清除极性覆盖。
  if (maskAsPoly && maskOpenings.size) {
    for (const [maskLid, openings] of maskOpenings) {
      const merged = mergeMaskOpenings(openings);
      const img = ensure(maskLid);
      for (const poly of merged) {
        if (poly.outer.length < 3) continue;
        if (fromKicad && poly.holes.length) {
          // Fracture 在 Y 向下的整数网格运行。恢复原绕向后再排序、求交。
          const source = (ring: typeof poly.outer) => ring.map(({ X, Y }) => ({ x: X, y: -Y })).reverse();
          const ring = fractureIsland(source(poly.outer), poly.holes.map(source));
          if (!ring) throw new Error("KiCad 阻焊开窗的孔无法连接到所属外环");
          fillRegionWithHoles(img, { xs: ring.map(p => p.x), ys: ring.map(p => -p.y) }, [], false);
          continue;
        }
        const line = (path: typeof poly.outer) => ({ xs: path.map(p => p.X), ys: path.map(p => p.Y) });
        fillRegionWithHoles(img, line(poly.outer), poly.holes.map(line), false);
      }
    }
  }

  tBench = benchMark("area_figure", tBench);

  if (allegroArtworkLayers) {
    renderGraphicPaths(context, {
      onlyLayers: allegroArtworkLayers,
      skipDrillSymbols: true,
    });
  }

  // 禁止 graphic_object.geom_json / raw_geom_json 几何兜底（等于用金标旁路数据）。
  // 图形一律走 area_figure / graphic_path / line_figure 段表。

  return tBench;
}
