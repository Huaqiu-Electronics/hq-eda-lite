import type { AltiumBoard, AltiumPt } from "../types.js";
import {
  altiumCopperIndex,
  isAltiumCopperLayer,
  isAltiumPlaneStackLayer,
  LayerType,
  mapAltiumLayerId,
  mapKeepoutLayer,
  mmToStore,
} from "../layers.js";
import { resolveNetName, TableId, WriteCtx } from "./context.js";
import { boardSolderExpandMm, ruleExpandMm } from "./pads.js";
import { plotIslandRing } from "./copper.js";
import { projectPlotSettings } from "../plot.js";
import { maskContour } from "./maskContour.js";
import { cleanAltiumRing } from "../ringClean.js";
import { maskEdgeSweep, offsetLinearMaskRegion, splitMaskBridge } from "./regionMask.js";
import Clipper from "../../kicadToVenus/vendor/clipper.cjs";

import { SOURCE_CIRCLE, SOURCE_PATH, fillCorners, closeRing, writeLine, writeAreaRing } from "./graphics.js";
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

/** 直线环沿用铜区的回折清理。弧入口与前一顶点分离时保留显式接缝，避免改变支撑圆。 */
function cutoutRing(points: AltiumPt[]): AltiumPt[] {
  if (!points.some(p => p.isArc)) return cleanAltiumRing(points);
  const closed = closeRing(points);
  if (closed.length < 3) return points;
  return closed.flatMap((p, i, ring) => {
    if (!p.isArc || p.entryDeg == null || !p.sweepDeg || !(p.radiusMm > 0)) return [p];
    const prev = ring[(i + ring.length - 1) % ring.length]!;
    const angle = p.entryDeg * Math.PI / 180;
    const xMm = p.cxMm + p.radiusMm * Math.cos(angle), yMm = p.cyMm + p.radiusMm * Math.sin(angle);
    if (Math.hypot(xMm - prev.xMm, yMm - prev.yMm) <= 0.001) return [p];
    return [{ xMm, yMm, isArc: false, cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false }, p];
  });
}

/** Keepouts + non-copper free regions + fills → area_figure (mirrors AltiumGfxWrite). */
export function writeKeepoutAreas(ctx: WriteCtx, src: AltiumBoard): void {
  const copper = ctx.copper;
  const stackCu = src.stack.copper;
  // 负片层显式无底网且没有分割面时，整个板域都是开窗。无网的分割面也有
  // 自己的边界，不能因缺 NET 字段就吞掉。只采用源板形，不代入图纸大小。
  for (const cu of stackCu) {
    if (!cu.isPlane || cu.netName?.trim().toUpperCase() !== "(NO NET)") continue;
    const onPlane = (item: { altiumLayer: number }) => item.altiumLayer === cu.altiumIndex;
    if (src.polys.some(onPlane) || src.regions.some(onPlane) || src.fills.some(onPlane)) continue;
    const lid = mapAltiumLayerId(cu.altiumIndex, copper, stackCu);
    if (lid == null) continue;
    for (const region of src.regions) {
      if (!region.boardOutline || region.pts.length < 3) continue;
      const id = writeAreaRing(ctx, region.pts, lid, "plane_clear", {
        figureType: 0, isFilled: true, holes: region.holes,
      });
      if (id) ctx.stats.areaWritten = (ctx.stats.areaWritten || 0) + 1;
    }
  }
  // Keepout1 只表示用途。导体层上的禁区还要保留物理层，专用 Keep-Out 和 MultiLayer 才跨层。
  const usage = (layer: number) => {
    if (layer === 56 || layer === 74) return undefined;
    const index = altiumCopperIndex(layer, copper, stackCu);
    if (index < 0 || index >= copper) return undefined;
    return index === 0 ? "F.Cu" : index === copper - 1 ? "B.Cu" : `In${index}.Cu`;
  };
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
    // 独立 Polygon Cutout 只禁止本物理层铺铜。缓存岛仍由 writeCopper 原样写入 ACTUAL。
    if (!region.keepout && region.kind === 1 && region.polyIndex < 0 && !onPlane) {
      const usageRaw = usage(region.altiumLayer);
      const layer = mapAltiumLayerId(region.altiumLayer, copper, stackCu);
      if (usageRaw && layer != null) {
        // 存为禁铺层上的普通区域，不能用 Route Keepout (2) 限制固定实铜。
        const id = writeAreaRing(ctx, cutoutRing(region.pts), LayerType.Keepout1, `altium_polygon_cutout_${i}`, {
          figureType: 0, isFilled: true, holes: region.holes.map(cutoutRing), usageRaw,
          copperOwner: { layer, net: "" },
        });
        if (id) ctx.stats.areaWritten = (ctx.stats.areaWritten || 0) + 1;
        continue;
      }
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
      // 自由阻焊 Polygon Cutout 只约束铺面，开窗来自下方 Polygon 的实际岛和孔。
      // 保留封装所属的阻焊图元及显式锡膏图元，独立 Fill 也不受挖空区影响。
      if (region.kind !== 0) {
        // 只有 KIND=1 适用封装开窗分支，KIND=2 轮廓不生成正片。
        if (region.kind !== 1) continue;
        const al = region.altiumLayer;
        const componentMask = (al === 37 || al === 38) && (region.compIndex ?? -1) >= 0;
        if (al !== 35 && al !== 36 && !componentMask) continue;
      }
      ctx.stats.areaWritten = (ctx.stats.areaWritten || 0) + 1;
    }
    // 显式丝印、锡膏和阻焊正区域共用相对图纸的制造网格。铺面实际岛、挖空区和禁布轮廓保留各自路径。
    const plotRegion = !region.keepout && region.kind === 0 && region.polyIndex < 0 &&
      region.altiumLayer >= 33 && region.altiumLayer <= 38;
    const resolution = region.arcResolutionMm ?? 0.0127;
    const outer = plotRegion ? maskContour(region.pts, resolution, src.sheet) : region.pts;
    const holes = plotRegion ? region.holes.map(h => maskContour(h, resolution, src.sheet, true)) : region.holes;
    writeAreaRing(ctx, outer, layerId, name, { figureType, isFilled: true, holes,
      usageRaw: region.keepout ? usage(region.altiumLayer) : undefined });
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
    const corners = fillCorners(fill.x1Mm, fill.y1Mm, fill.x2Mm, fill.y2Mm, fill.angleDeg);
    // 固定 Fill 保留原图形和制造层，不再复制成另一个可重铺铜区。
    const conductive = !fill.keepout && isAltiumCopperLayer(fill.altiumLayer, stackCu) &&
      !isAltiumPlaneStackLayer(fill.altiumLayer, stackCu);
    writeAreaRing(ctx, corners, layerId, `altium_fill_${i}`, {
      usageRaw: fill.keepout ? usage(fill.altiumLayer) : undefined,
      copperOwner: conductive ? { layer: layerId, net: resolveNetName(ctx.nets, fill.netName).name } : undefined,
      sourceShapeType: 1,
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
          // 已成面的制造层岛和内孔共用铜岛的相对原点网格。
          plotIslandRing(isl.pts, src.sheet),
          layerId,
          isl.name || poly.name || `altium_poly_${i}_isl_${j}`,
          { isFilled: true, holes: isl.holes.map(hole => plotIslandRing(hole, src.sheet)) },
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

/** 锡膏以原铜面为基准整体偏移。内外环反向，窄颈断开时返回全部实心岛。 */
export function pasteIslands(pts: AltiumPt[], holes: AltiumPt[][], gap: number) {
  if (!gap) return [{ pts, holes }];
  const scale = 1e6;
  const paths = [pts, ...holes].map((ring, i) => {
    const path = tessellateAltiumRing(ring).map(p => ({
      X: Math.round(p.x * scale), Y: Math.round(p.y * scale),
    }));
    if (Clipper.Clipper.Orientation(path) !== (i === 0)) path.reverse();
    return path;
  });
  // 与阻焊偏移使用相同的纳米坐标和 1 微米圆弧误差。
  const offset = new Clipper.ClipperOffset(2, 1000);
  offset.AddPaths(paths, Clipper.JoinType.jtRound, Clipper.EndType.etClosedPolygon);
  const tree = new Clipper.PolyTree();
  offset.Execute(tree, gap * scale);
  const islands: { pts: AltiumPt[]; holes: AltiumPt[][] }[] = [];
  for (let node = tree.GetFirst(); node; node = node.GetNext()) {
    if (node.IsHole()) continue;
    islands.push({ pts: polyToAltiumPts(node.Contour(), scale),
      holes: node.Childs().map(h => polyToAltiumPts(h.Contour(), scale)) });
  }
  return islands;
}

/** 外层铜的开窗模式属于源对象，手绘工艺层不能取消另一图元的曝光。 */
export function writeComponentCopperOpenings(ctx: WriteCtx, src: AltiumBoard): void {
  const copper = ctx.copper;
  const maskExp = boardSolderExpandMm(src);
  const gridNm = projectPlotSettings(src.sourcePath).gridNm;
  const pasteExp = ruleExpandMm(src.rules, "PASTEMASKEXPANSION", "PasteMaskExpansion");
  const sideLayers = (altiumLayer: number) =>
    altiumLayer === 1
      ? { mask: mapAltiumLayerId(37, copper), paste: mapAltiumLayerId(35, copper) }
      : altiumLayer === 32
        ? { mask: mapAltiumLayerId(38, copper), paste: mapAltiumLayerId(36, copper) }
        : null;
  for (let i = 0; i < src.fills.length; i++) {
    const fill = src.fills[i]!;
    if (fill.keepout) continue;
    const side = sideLayers(fill.altiumLayer);
    if (!side) continue;
    // 在原始局部坐标中分别扩边，完全收缩的开窗不产生反向矩形。
    for (const [kind, mode, manual, rule] of [
      ["mask", fill.solderMaskExpMode, fill.solderMaskExpMm, maskExp],
      ["paste", fill.pasteMaskExpMode, fill.pasteMaskExpMm, pasteExp],
    ] as const) {
      const layer = side[kind];
      if (!layer || !mode) continue;
      const gap = mode === 2 ? manual ?? 0 : rule;
      const x1 = Math.min(fill.x1Mm, fill.x2Mm) - gap;
      const x2 = Math.max(fill.x1Mm, fill.x2Mm) + gap;
      const y1 = Math.min(fill.y1Mm, fill.y2Mm) - gap;
      const y2 = Math.max(fill.y1Mm, fill.y2Mm) + gap;
      if (x2 <= x1 || y2 <= y1) continue;
      writeAreaRing(ctx, fillCorners(x1, y1, x2, y2, fill.angleDeg), layer,
        `altium_fill_${kind}_${i}`, { isFilled: true });
    }
  }

  for (let i = 0; i < src.regions.length; i++) {
    const region = src.regions[i]!;
    if (region.keepout || region.boardCutout || region.kind !== 0) continue;
    if (region.polyIndex >= 0) continue;
    // PADINDEX 是正式所属关系。两种开窗分别取值，显式 None 不继承。
    const owner = region.padIndex == null ? undefined : src.pads[region.padIndex];
    const sameLayer = owner?.altiumLayer === region.altiumLayer;
    const padPaste = region.pasteMaskExpMode == null && sameLayer ? owner.pasteExpMm : undefined;
    const bottom = region.altiumLayer === 32;
    // 以孔边为基准的开窗由钻孔对象负责，盖油面不重复生成铜区开窗。
    const padMask = region.solderMaskExpMode == null && sameLayer && !owner.solderFromHoleEdge &&
      !owner.tentSolder && !(bottom && owner.tentSolderBot)
      ? (bottom && owner.solderBotFromCuse ? owner.solderExpBotMm : owner.solderExpMm) : undefined;
    const maskMode = region.solderMaskExpMode ?? (padMask == null ? 0 : 2);
    if (!maskMode && !region.pasteMaskExpMode && padPaste == null) continue;
    const regionMaskExp = maskMode === 2 ? region.solderMaskExpMm ?? padMask ?? 0 : maskExp;
    const side = sideLayers(region.altiumLayer);
    if (!side || region.pts.length < 3) continue;
    // 先按原始角区间离散外环。凹弧属于同一条连续边界，只有源内环才是孔。
    const resolution = region.arcResolutionMm ?? 0.0127;
    const boundary = maskContour(region.pts, resolution, src.sheet, false, gridNm);
    const inner = region.holes.map(h => maskContour(h, resolution, src.sheet, true, gridNm));
    // 两面均按区域本身的开窗模式处理，器件内其他焊盘的类型不参与。
    const openMask = maskMode && side.mask;
    if (openMask && regionMaskExp < 0) {
      // 负值内缩会分裂或完全消去开窗，不能在空结果时重新绘制原始轮廓。
      for (const [j, island] of pasteIslands(boundary, inner, regionMaskExp).entries()) {
        writeAreaRing(ctx, island.pts, side.mask, `altium_region_mask_${i}_${j}`,
          { isFilled: true, holes: island.holes });
      }
    } else if (openMask) {
      // 切口连接的内环应独立内缩，不能让外扩描边穿过孔。锡膏沿用原始开口。
      const split = regionMaskExp > 0 && inner.length === 0
        ? splitMaskBridge(region.pts, (ring, hole) => maskContour(ring, resolution, src.sheet, hole, gridNm))
        : undefined;
      const expanded = offsetLinearMaskRegion(split?.boundary ?? boundary, regionMaskExp, resolution);
      const holes = (split && expanded ? [split.hole] : inner)
        .map(h => regionMaskExp > 0 ? insetAltiumRing(h, regionMaskExp) : h);
      writeAreaRing(ctx, expanded ?? boundary, side.mask, `altium_region_mask_${i}`, {
        isFilled: true, holes,
      });
      if (!expanded && regionMaskExp > 0 && !boundary.some(p => p.isArc)) {
        for (let k = 0; k < boundary.length; k++) {
          const a = boundary[k]!;
          const b = boundary[(k + 1) % boundary.length]!;
          if (a.xMm === b.xMm && a.yMm === b.yMm) continue;
          // 自交时保留全部边的正片，原面的内孔不向各边重复分配。
          const sweep = maskEdgeSweep(a, b, regionMaskExp, resolution);
          if (sweep) {
            writeAreaRing(ctx, sweep, side.mask, `altium_mask_edge_${i}_${k}`, { isFilled: true });
          } else {
            // 缺少有效分辨率时保留连续圆头描边。
            writeLine(ctx, a.xMm, a.yMm, b.xMm, b.yMm, 2 * regionMaskExp, side.mask);
          }
        }
      }
    }
    // 未声明且没有所属焊盘时，不由阻焊或其他焊盘推断锡膏模式。
    const pasteMode = region.pasteMaskExpMode ?? (padPaste != null ? 2 : 0);
    if (!side.paste || !pasteMode) continue;
    const gap = pasteMode === 2 ? region.pasteMaskExpMm ?? padPaste ?? 0 : pasteExp;
    for (const [j, island] of pasteIslands(boundary, inner, gap).entries()) {
      const name = `altium_region_paste_${i}` + (j ? `_${j}` : "");
      writeAreaRing(ctx, island.pts, side.paste, name, { isFilled: true, holes: island.holes });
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
