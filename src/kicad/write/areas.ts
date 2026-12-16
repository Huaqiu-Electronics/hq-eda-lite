import { zonePolygons } from "./zonePolygons";
import type { KicadBoard, KicadLine, KicadPt } from "../types";
import { decodeFillRings } from "../fillRings";
import { fractureFilledPoly } from "../fractureFilledPoly";
import { LAYER, mapKicadLayer, mmToStore } from "../layers";
import { TBL } from "./ids";
import type { WriteCtx } from "./context";

/** 只在精确拼接失败时匹配唯一近邻。原始描边仍用于 Gerber，匹配只作用于板域。 */
function joinOutlineEnds(segments: {a: KicadPt; b: KicadPt}[]) {
  const points = segments.flatMap(s => [s.a, s.b]);
  const groups = new Map<string, KicadPt[]>();
  for (const point of points) {
    const key = mmToStore(point.xMm) + "," + mmToStore(point.yMm);
    const group = groups.get(key) ?? [];
    group.push(point);
    groups.set(key, group);
  }
  // 已闭合的角点不参与近邻合并，防止把相邻的开槽误并到外框。
  const ends = [...groups.values()].filter(group => group.length === 1).flat();
  const candidates = ends.map(p => ends.filter(q => p !== q &&
    Math.hypot(p.xMm - q.xMm, p.yMm - q.yMm) <= 0.01));
  for (const [i, matches] of candidates.entries()) {
    if (matches.length !== 1) continue;
    const j = ends.indexOf(matches[0]);
    if (j <= i || candidates[j].length !== 1) continue;
    // 不把单独的小线段折叠为点。10 µm 是端点匹配上限，超限继续交由拓扑校验。
    if (Math.floor(points.indexOf(ends[i]) / 2) === Math.floor(points.indexOf(ends[j]) / 2)) continue;
    Object.assign(ends[j], ends[i]);
  }
}

function chainOutline(lines: KicadLine[]): KicadPt[][] {
  const unused = lines.map((l) => ({
    a: { xMm: l.x1Mm, yMm: l.y1Mm },
    b: { xMm: l.x2Mm, yMm: l.y2Mm },
  }));
  joinOutlineEnds(unused);
  const rings: KicadPt[][] = [];
  const eq = (p: KicadPt, q: KicadPt) =>
    Math.hypot(p.xMm - q.xMm, p.yMm - q.yMm) < 1e-6;

  while (unused.length) {
    const first = unused.pop()!;
    const ring: KicadPt[] = [first.a, first.b];
    let grew = true;
    while (grew) {
      grew = false;
      for (let i = 0; i < unused.length; i++) {
        const seg = unused[i];
        const head = ring[0];
        const tail = ring[ring.length - 1];
        if (eq(seg.a, tail)) {
          ring.push(seg.b);
          unused.splice(i, 1);
          grew = true;
          break;
        }
        if (eq(seg.b, tail)) {
          ring.push(seg.a);
          unused.splice(i, 1);
          grew = true;
          break;
        }
        if (eq(seg.a, head)) {
          ring.unshift(seg.b);
          unused.splice(i, 1);
          grew = true;
          break;
        }
        if (eq(seg.b, head)) {
          ring.unshift(seg.a);
          unused.splice(i, 1);
          grew = true;
          break;
        }
      }
    }
    if (ring.length >= 3) rings.push(ring);
  }
  return rings;
}

function writeContour(
  ctx: WriteCtx,
  figureId: string,
  pts: KicadPt[],
  contourType: number,
  seq: number,
) {
  const cid = ctx.board.nextId("area_figure_contour", TBL.AreaFigureContour);
  ctx.board.table("area_figure_contour").add({
    id: cid,
    area_figure_id: figureId,
    contour_type: String(contourType),
    seq_no: String(seq),
  });
  // 显式重复首点：普通环丢掉尾点；若尾点带 isArc（双弧整圆 fp_poly），
  // 闭合半圆参数在尾点上，必须保留到最后一条边（034 U1 丝印整圆曾变半圆）。
  let ring = pts;
  let closeArc: (typeof pts)[number] | null = null;
  if (ring.length >= 2) {
    const a = ring[0];
    const b = ring[ring.length - 1];
    if (Math.hypot(a.xMm - b.xMm, a.yMm - b.yMm) < 1e-6) {
      if (b.isArc) closeArc = b;
      ring = ring.slice(0, -1);
    }
  }
  // 双弧整圆去重后仅 2 顶点，仍可写两段弧；无 closeArc 时仍需 ≥3。
  if (ring.length < 2 || (ring.length < 3 && !closeArc)) return;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    // 最后一条闭合边：优先用保留的尾点弧参数。
    const edge =
      i + 1 >= ring.length && closeArc ? closeArc : b;
    const sid = ctx.board.nextId("area_figure_segment", TBL.AreaFigureSegment);
    ctx.board.table("area_figure_segment").add({
      id: sid,
      contour_id: cid,
      seq_no: String(i),
      segment_type: edge.isArc ? "2" : "1",
      x1: String(mmToStore(a.xMm)),
      y1: String(mmToStore(a.yMm)),
      x2: String(mmToStore(b.xMm)),
      y2: String(mmToStore(b.yMm)),
      cx: edge.isArc ? String(mmToStore(edge.cxMm ?? 0)) : "0",
      cy: edge.isArc ? String(mmToStore(edge.cyMm ?? 0)) : "0",
      radius: edge.isArc ? String(mmToStore(edge.radiusMm ?? 0)) : "0",
      clockwise: edge.isArc && edge.clockwise ? "1" : "0",
    });
  }
}

/** A cached, non-copper KiCad zone island is a manufacturing graphic. */
export function writeNonCopperZone(
  ctx: WriteCtx,
  layerId: number,
  sourceLayer: string,
  rings: KicadPt[][],
): void {
  for (const ring of rings) {
    // V5 KicadMaskWrite：精确往返桥 → 外环+孔（contour_type=2）。禁 Clipper/成面启发式。
    const islands = decodeFillRings(ring);
    if (!islands) {
      throw new Error(
        `KiCad non-copper zone fill-ring decode failed on ${sourceLayer}`,
      );
    }
    for (const island of islands) {
      const id = ctx.board.nextId("area_figure", TBL.AreaFigure);
      ctx.board.table("area_figure").add({
        id,
        obj_type: "2",
        figure_type: "0",
        figure_name: /paste/i.test(sourceLayer)
          ? "kicad_paste_zone"
          : /mask/i.test(sourceLayer)
            ? "kicad_mask_zone"
            : "kicad_silk_zone",
        geometry_type: "4",
        layer_id: String(layerId),
        source_shape_type: "3",
        usage_raw: sourceLayer,
        is_filled: "1",
      });
      ctx.board.addNode(id);
      writeContour(ctx, id, island.outer, 1, 0);
      island.holes.forEach((h, i) => writeContour(ctx, id, h, 2, i + 1));
      ctx.stats.filledWritten++;
    }
  }
}

export function writeAreas(ctx: WriteCtx, src: KicadBoard) {
  // Board outline from Edge.Cuts lines (+ arcs as lines approx via endpoints).
  // 跳过 isTarget（curve 折线）；保留 outlineOnly 端点拓扑边（与 V5 KicadOutline 一致）。
  const edgeLines = src.graphics.filter(
    (l) => /edge\.cuts/i.test(l.layer) && !l.isTarget,
  );
  for (const arc of src.arcs) {
    if (/edge\.cuts/i.test(arc.layer)) {
      edgeLines.push({
        x1Mm: arc.x1Mm,
        y1Mm: arc.y1Mm,
        x2Mm: arc.x2Mm,
        y2Mm: arc.y2Mm,
        widthMm: arc.widthMm,
        layer: arc.layer,
        ownerRef: "",
      });
    }
  }
  const rings = chainOutline(edgeLines);
  // 未填充的 Edge.Cuts 矩形与折线是闭合板界，不能只把封装开槽当作主板框。
  for (const poly of src.polys) {
    if (!poly.filled && !poly.isRenderCache && /^Edge\.Cuts$/i.test(poly.layer) && poly.pts.length >= 3)
      rings.push(poly.pts);
  }
  if (rings.length) {
    // largest ring by bbox area as outer
    const scored = rings.map((r) => {
      let minX = Infinity,
        minY = Infinity,
        maxX = -Infinity,
        maxY = -Infinity;
      for (const p of r) {
        minX = Math.min(minX, p.xMm);
        minY = Math.min(minY, p.yMm);
        maxX = Math.max(maxX, p.xMm);
        maxY = Math.max(maxY, p.yMm);
      }
      return { r, area: (maxX - minX) * (maxY - minY), minX, minY, maxX, maxY };
    });
    scored.sort((a, b) => b.area - a.area);
    const figId = ctx.board.nextId("area_figure", TBL.AreaFigure);
    const outer = scored[0];
    ctx.board.table("area_figure").add({
      id: figId,
      owner_type: "0",
      obj_type: "2",
      figure_type: "3",
      figure_name: "BoardOutline",
      geometry_type: "4",
      layer_id: String(LAYER.BoardOutline),
      source_shape_type: "3",
      usage_raw: "Edge.Cuts",
      origin_x_mm: String(mmToStore(outer.minX)),
      origin_y_mm: String(mmToStore(outer.minY)),
      width_mm: String(mmToStore(outer.maxX - outer.minX)),
      height_mm: String(mmToStore(outer.maxY - outer.minY)),
      is_filled: "0",
    });
    ctx.board.addNode(figId);
    writeContour(ctx, figId, outer.r, 1, 0);
    scored.slice(1).forEach((h, i) => writeContour(ctx, figId, h.r, 2, i + 1));
    ctx.stats.outlineWritten++;
  }

  // Keepouts
  for (const zone of src.zones) {
    if (!zone.isKeepout) continue;
    const pts = zone.outline;
    if (pts.length < 3) continue;
    const figId = ctx.board.nextId("area_figure", TBL.AreaFigure);
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (const p of pts) {
      minX = Math.min(minX, p.xMm);
      minY = Math.min(minY, p.yMm);
      maxX = Math.max(maxX, p.xMm);
      maxY = Math.max(maxY, p.yMm);
    }
    ctx.board.table("area_figure").add({
      id: figId,
      owner_type: "0",
      obj_type: "2",
      figure_type: "2",
      figure_name: "Keepout",
      geometry_type: "4",
      layer_id: String(LAYER.Keepout1),
      source_shape_type: "3",
      usage_raw: (zone.layers.length ? zone.layers : [zone.layer]).join(","),
      origin_x_mm: String(mmToStore(minX)),
      origin_y_mm: String(mmToStore(minY)),
      width_mm: String(mmToStore(maxX - minX)),
      height_mm: String(mmToStore(maxY - minY)),
      is_filled: "1",
      raw_geom_json: JSON.stringify({
        keepoutRules: zone.keepoutRules || "",
      }),
    });
    ctx.board.addNode(figId);
    // 禁布区同样遵守 zone 的多环语义，孔洞内部允许铺铜。
    zonePolygons(zone).forEach((ring, index) =>
      writeContour(ctx, figId, ring, index === 0 ? 1 : 2, index));
    ctx.stats.keepoutWritten++;
  }

  // filled polys → area（含 Edge.Cuts 上 fill yes 的开槽/切口，须 G36 实心而非描边环）。
  // 丝印/铜自交 poly：金标 Fracture 为多外环或外环+孔（048 logo:trnx_logo F.Cu）；
  // Edge/cache 不拆。孔走 contour_type=2 → %LPC*%。
  for (const poly of src.polys) {
    if (!poly.filled || poly.pts.length < 3) continue;
    const onEdge = /edge\.cuts/i.test(poly.layer);
    const layerId = onEdge
      ? LAYER.BoardOutline
      : mapKicadLayer(poly.layer, ctx.copper, ctx.copperNames);
    if (layerId == null) continue;
    const onSilk = /silk/i.test(poly.layer);
    const onCu = /(^|[.])Cu$/i.test(poly.layer);
    // 非 cache 丝印/铜：bowtie→多 island；outer+hole→同 figure 的孔轮廓。
    const islands =
      (onSilk || onCu) && !poly.isRenderCache && !onEdge
        ? fractureFilledPoly(poly.pts)
        : null;
    const chunks: { outer: KicadPt[]; holes: KicadPt[][] }[] = islands?.length
      ? islands
      : [{ outer: poly.pts, holes: [] }];
    for (const chunk of chunks) {
      const figId = ctx.board.nextId("area_figure", TBL.AreaFigure);
      // EdgeCutout / render_cache / 普通填充共用 area_figure 段表。
      ctx.board.table("area_figure").add({
        id: figId,
        owner_type: "0",
        obj_type: "2",
        figure_type: onEdge ? "3" : "0",
        figure_name: onEdge
          ? "EdgeCutout"
          : poly.isRenderCache
            ? "kicad_text_render_cache"
            : "kicad_filled_poly",
        geometry_type: "4",
        layer_id: String(layerId),
        source_shape_type: "3",
        usage_raw: poly.layer,
        is_filled: "1",
        raw_geom_json: poly.isRenderCache
          ? JSON.stringify({
              sourceRole: "text_render_cache",
              fontFace: poly.renderCacheFont,
            })
          : "",
      });
      ctx.board.addNode(figId);
      writeContour(ctx, figId, chunk.outer, 1, 0);
      // 孔序号从 1 起，与板框 appendOutline 约定一致。
      chunk.holes.forEach((h, i) => writeContour(ctx, figId, h, 2, i + 1));
      ctx.stats.filledWritten++;
    }
  }

  // 填充圆：参数化直径（geometry_type=2）。
  // KiCad fill+stroke：实心圆半径 = r + stroke/2（Gerber 厚笔半圆弧同效）；
  // 勿再走 graphic_path 描边环，否则 Mask 成细环 XOR。
  for (const circle of src.circles) {
    if (!circle.filled || !(circle.radiusMm > 0)) continue;
    const onEdge = /edge\.cuts/i.test(circle.layer);
    const layerId = onEdge
      ? LAYER.BoardOutline
      : mapKicadLayer(circle.layer, ctx.copper, ctx.copperNames);
    if (layerId == null) continue;
    const figId = ctx.board.nextId("area_figure", TBL.AreaFigure);
    const paintR =
      circle.radiusMm + (circle.widthMm > 0 ? circle.widthMm * 0.5 : 0);
    const dia = mmToStore(paintR * 2);
    ctx.board.table("area_figure").add({
      id: figId,
      owner_type: "0",
      obj_type: "1",
      figure_type: onEdge ? "3" : "0",
      figure_name: onEdge ? "EdgeCutoutCircle" : "kicad_filled_circle",
      geometry_type: "2",
      layer_id: String(layerId),
      source_shape_type: "4",
      usage_raw: circle.layer,
      origin_x_mm: String(mmToStore(circle.cxMm)),
      origin_y_mm: String(mmToStore(circle.cyMm)),
      width_mm: String(dia),
      height_mm: String(dia),
      diameter_mm: String(dia),
      is_filled: "1",
    });
    ctx.board.addNode(figId);
    ctx.stats.filledWritten++;
  }
}
