import { zonePolygons } from "./zonePolygons";
import { CurveMath } from "../../geometry/curveMath";
import type { KicadArc, KicadBoard, KicadLine, KicadPt } from "../types";
import { decodeFillRings } from "../fillRings";
import { fractureFilledPoly } from "../fractureFilledPoly";
import { LAYER, mapKicadLayer, mmToStore } from "../layers";
import { TBL } from "./ids";
import type { WriteCtx } from "./context";

/** 只在精确拼接失败时匹配唯一近邻。原始描边仍用于 Gerber，匹配只作用于板域。 */
function joinOutlineEnds(segments: OutlineEdge[]) {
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
    const first = segments[Math.floor(points.indexOf(ends[i]) / 2)];
    const second = segments[Math.floor(points.indexOf(ends[j]) / 2)];
    if (first === second) continue;
    // 圆弧端点必须仍在支撑圆上。优先移动直线；两弧之间的小缝用短线连接。
    if (first.arc && second.arc) segments.push({ a: ends[i], b: ends[j] });
    else if (second.arc) Object.assign(ends[i], ends[j]);
    else Object.assign(ends[j], ends[i]);
  }
}

type OutlineEdge = { a: KicadPt; b: KicadPt; arc?: KicadArc };

/** 弧参数属于有向边。写出点列时才挂到终点，保证头插和反向拼接都能保留原弧。 */
function outlineEnd(edge: OutlineEdge, reverse = false): KicadPt {
  const point = reverse ? edge.a : edge.b;
  if (!edge.arc) return point;
  const { cxMm, cyMm, radiusMm, clockwise } = edge.arc;
  return { ...point, isArc: true, cxMm, cyMm, radiusMm, clockwise: reverse ? !clockwise : clockwise };
}

/** 轴向四分之一圆的中点在两条半径的角平分线上。按原文件纳米坐标验证。 */
function normalizeOutlineArc(arc: KicadArc): KicadArc {
  if (arc.mxMm == null || arc.myMm == null) return arc;
  const x1 = mmToStore(arc.x1Mm), y1 = mmToStore(arc.y1Mm);
  const x2 = mmToStore(arc.x2Mm), y2 = mmToStore(arc.y2Mm);
  const radius = Math.abs(x2 - x1);
  if (!radius || radius !== Math.abs(y2 - y1)) return arc;
  const mx = mmToStore(arc.mxMm), my = mmToStore(arc.myMm);
  for (const [x, y] of [[x1, y2], [x2, y1]]) {
    // 同时验证弧向与取整后的中点，避免把另一侧的优弧当作圆角。
    const clockwise = (x1 - x) * (y2 - y) < (y1 - y) * (x2 - x);
    if (clockwise !== arc.clockwise) continue;
    if (Math.round(x + (x1 + x2 - 2 * x) / Math.SQRT2) === mx &&
        Math.round(y + (y1 + y2 - 2 * y) / Math.SQRT2) === my)
      return { ...arc, cxMm: x / 1e6, cyMm: y / 1e6, radiusMm: radius / 1e6 };
  }
  return arc;
}

function chainOutline(lines: (KicadLine | KicadArc)[]): KicadPt[][] {
  const unused: OutlineEdge[] = [];
  const rings: KicadPt[][] = [];
  for (const line of lines) {
    const a = { xMm: line.x1Mm, yMm: line.y1Mm };
    const b = { xMm: line.x2Mm, yMm: line.y2Mm };
    const arc = "radiusMm" in line ? normalizeOutlineArc(line) : undefined;
    if (arc && arc.radiusMm > 0 && (arc.fullCircle || Math.hypot(a.xMm - b.xMm, a.yMm - b.yMm) < 1e-9)) {
      // 整圆分为两条半圆，避免零长边参与其它轮廓的端点匹配。
      const opposite = { xMm: 2 * arc.cxMm - a.xMm, yMm: 2 * arc.cyMm - a.yMm };
      rings.push([a, outlineEnd({ a, b: opposite, arc }), outlineEnd({ a: opposite, b: a, arc })]);
    } else unused.push({ a, b, arc });
  }
  joinOutlineEnds(unused);
  const eq = (p: KicadPt, q: KicadPt) =>
    mmToStore(p.xMm) === mmToStore(q.xMm) && mmToStore(p.yMm) === mmToStore(q.yMm);

  while (unused.length) {
    const first = unused.pop()!;
    const ring = [first.a, outlineEnd(first)];
    while (!eq(ring[0], ring[ring.length - 1])) {
      const head = ring[0], tail = ring[ring.length - 1];
      const index = unused.findIndex(s => eq(s.a, tail) || eq(s.b, tail) || eq(s.a, head) || eq(s.b, head));
      if (index < 0) break;
      const [seg] = unused.splice(index, 1);
      if (eq(seg.a, tail)) ring.push(outlineEnd(seg));
      else if (eq(seg.b, tail)) ring.push(outlineEnd(seg, true));
      else {
        // 头插时原首点变成新边的终点；新首点尚无入边。
        const reverse = eq(seg.a, head);
        ring[0] = outlineEnd(seg, reverse);
        ring.unshift(reverse ? seg.b : seg.a);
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
  // 半圆和直径围成的闭环允许直线作为闭合边。
  if (ring.length < 2 || (ring.length === 2 && !closeArc && !ring[1].isArc)) return;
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
    // 丝印：KiCad PlotGerberRegion 按 filled_polygon 自接触割线整环 G36（0972 hatch）。
    // 拆成外环+LPC 孔会在笔画之后清墨，且孔数>32 必走 LPC。Mask/Paste 仍拆桥。
    if (/silk/i.test(sourceLayer)) {
      const id = ctx.board.nextId("area_figure", TBL.AreaFigure);
      ctx.board.table("area_figure").add({
        id,
        obj_type: "2",
        figure_type: "0",
        figure_name: "kicad_silk_zone",
        geometry_type: "4",
        layer_id: String(layerId),
        source_shape_type: "3",
        usage_raw: sourceLayer,
        is_filled: "1",
      });
      ctx.board.addNode(id);
      writeContour(ctx, id, ring, 1, 0);
      ctx.stats.filledWritten++;
      continue;
    }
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

export function writeAreas(ctx: WriteCtx, src: KicadBoard, purpose: "edit" | "gerber" = "edit") {
  // Edge.Cuts 已在扫描后完成 Y 翻转，保留原始圆心和方向供板域及重铺共用。
  const rings = chainOutline([
    ...src.graphics.filter(l => /^Edge\.Cuts$/i.test(l.layer) && !l.isTarget),
    ...src.arcs.filter(a => /^Edge\.Cuts$/i.test(a.layer) && a.radiusMm > 0),
    // 未填充圆的中心线就是板界；笔宽只供制造描边，不能扩大实体孔径。
    // 复用整圆弧的双半圆写法，同时支持圆形外框与封装圆孔。
    ...src.circles.filter(c => !c.filled && /^Edge\.Cuts$/i.test(c.layer) && c.radiusMm > 0)
      .map(c => ({ ...c, x1Mm: c.cxMm + c.radiusMm, y1Mm: c.cyMm,
        x2Mm: c.cxMm + c.radiusMm, y2Mm: c.cyMm, clockwise: false, fullCircle: true })),
  ]);
  // 未填充的 Edge.Cuts 矩形与折线是闭合板界，不能只把封装开槽当作主板框。
  for (const poly of src.polys) {
    if (!poly.filled && !poly.isRenderCache && /^Edge\.Cuts$/i.test(poly.layer) && poly.pts.length >= 3)
      rings.push(poly.pts);
  }
  if (rings.length) {
    // 板框尺寸与主环选择都要计入弧段经过的极值点。
    const math = new CurveMath();
    const scored = rings.map((r) => {
      let minX = Infinity,
        minY = Infinity,
        maxX = -Infinity,
        maxY = -Infinity;
      for (const [i, p] of r.entries()) {
        if (p.isArc && p.radiusMm > 0) {
          const start = r[(i + r.length - 1) % r.length];
          const box = math.box({ a: { x: start.xMm, y: start.yMm }, b: { x: p.xMm, y: p.yMm },
            center: { x: p.cxMm, y: p.cyMm }, radius: p.radiusMm, clockwise: p.clockwise });
          minX = Math.min(minX, box.minX);
          minY = Math.min(minY, box.minY);
          maxX = Math.max(maxX, box.maxX);
          maxY = Math.max(maxY, box.maxY);
          continue;
        }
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
      // 只有编辑用途保留源属性，制造路径直接消费正式几何。
      raw_geom_json: purpose === "edit" ? JSON.stringify({
        keepoutRules: zone.keepoutRules || "",
      }) : "",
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
    const onMask = /mask/i.test(poly.layer);
    const onPaste = /paste/i.test(poly.layer);
    // 非 cache 填充 poly：KiCad PlotShape 一律 Fracture。自交环拆成多岛；弧边先离散再判交。
    const islands =
      (onSilk || onCu || onMask || onPaste) && !poly.isRenderCache && !onEdge && !poly.holes?.length
        ? fractureFilledPoly(poly.pts)
        : null;
    const chunks: { outer: KicadPt[]; holes: KicadPt[][] }[] = islands?.length
      ? islands
      : [{ outer: poly.pts, holes: poly.holes || [] }];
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
