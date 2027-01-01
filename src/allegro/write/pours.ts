import { arcSweep } from "../../board/copper/fields";
import { arcCenterDbu } from "./position.js";
import { LayerType } from "../../kicad/layers.js";
import { V5_LAYER_TYPE } from "../../board/v5Layers.js";
import { copperLayerId, mmToStore } from "../layers.js";
import { resolvePourOrder } from "../pourOrder.js";
import type { AllegroPt } from "../types.js";
import { TableId, resolveNetName, type WriteCtx } from "./context.js";

const kDupMm = 1e-4;

// Allegro 的实铜和孔直接写入 ACTUAL 轮廓，基础属性不携带任何填充配方。
// 编辑源与出片结果使用独立的几何版本，避免再套宿主的成面规则。
const pourProperties = (order: number) => JSON.stringify({
  version: 1, schema: "pcb.copper.base.v1", source_kind: 2, fill_mode: 1,
  update_mode: 0, priority: 0, pour_order: order, rule_keys: "",
});

/** Peel a duplicate close point and keep the arc that arrives back at the start. */
function writeRingSegments(ctx: WriteCtx, ring: AllegroPt[], contourId: string): void {
  if (ring.length < 3) return;
  let last = ring.length - 1;
  let closeEdge: AllegroPt | null = null;
  const head = ring[0]!;
  const tail = ring[last]!;
  // 只还原未被切分的单弧 SHAPE。四条独立弧即使共圆也保留原始边界。
  if (ring.length === 5 && tail.singleCircle && head.xMm === tail.xMm && head.yMm === tail.yMm &&
      ring.slice(1).every(p => p.singleCircle && p.isArc && p.widthMm === 0 && p.clockwise === tail.clockwise &&
        p.cxMm === tail.cxMm && p.cyMm === tail.cyMm && p.radiusMm === tail.radiusMm)) {
    const cx = mmToStore(tail.cxMm), cy = mmToStore(tail.cyMm), radius = mmToStore(tail.radiusMm);
    if (radius > 0) {
      // 并集外环按最低点顺时针开始。起点用量化后的圆心和半径构造，避免重复舍入。
      const bottom = tail.clockwise && tail.xMm===tail.cxMm && tail.yMm===tail.cyMm-tail.radiusMm;
      const x = String(cx + (bottom ? 0 : radius)), y = String(cy - (bottom ? radius : 0));
      ctx.edit.table("copper_pour_segment").add({
        id: ctx.edit.nextId("copper_pour_segment", TableId.CopperPourSegment),
        contour_id: contourId, seq_no: "0", segment_type: "3",
        x1: x, y1: y, x2: x, y2: y, cx: String(cx), cy: String(cy), radius: String(radius),
        sweep_angle_deg: tail.clockwise ? "-360" : "360",
      });
      return;
    }
  }
  if (Math.abs(head.xMm - tail.xMm) < kDupMm && Math.abs(head.yMm - tail.yMm) < kDupMm) {
    closeEdge = tail;
    last--;
  }
  const count = last + 1;
  // 两个不同端点之间，弧与弦也能围成有效铜区或孔。闭合弧由末点承载。
  // 只保留源数据中已经闭合的两段环，不能用相距很近的端点拼弧。
  if (count < 2) return;
  if (count === 2) {
    const b = ring[1]!;
    if (!closeEdge || head.xMm !== tail.xMm || head.yMm !== tail.yMm) return;
    if (head.xMm === b.xMm && head.yMm === b.yMm) return;
    if (!(b.isArc && b.radiusMm > 0) && !(closeEdge.isArc && closeEdge.radiusMm > 0)) return;
  }
  // Each contour edge stores its arrival point's arc data, including a closing arc.
  for (let i = 0; i < count; i++) {
    const a = ring[i]!;
    const end = i + 1 < count ? ring[i + 1]! : head;
    const edge = i + 1 < count ? ring[i + 1]! : (closeEdge ?? head);
    const id = ctx.edit.nextId("copper_pour_segment", TableId.CopperPourSegment);
    const row: Record<string, string> = {
      id,
      contour_id: contourId,
      seq_no: String(i),
      segment_type: "1",
      x1: String(mmToStore(a.xMm)),
      y1: String(mmToStore(a.yMm)),
      x2: String(mmToStore(end.xMm)),
      y2: String(mmToStore(end.yMm)),
    };
    if (edge.isArc && edge.radiusMm > 0) {
      row.segment_type = "2";
      // 相对圆心必须使用实际段起点，闭合弧也从最后一个顶点起算。
      // 轴向直径的两端和圆心共享一个源坐标，必须共用端点的纳米值。
      const units = ctx.src.units;
      const center = (from: number, to: number, value: number) => {
        if (from === to) {
          // 原生整数与浮点圆心可分别按整值或单位步长换算，只接受完全相同的源格。
          const raw = units.mmToRaw(from);
          const exact = (mm: number) => mm === units.rawToMm(raw) || mm === raw * units.rawToMm(1);
          if (value === from || (exact(from) && exact(value))) return mmToStore(from);
        }
        return arcCenterDbu(units, from, value);
      };
      // 同一长圆两端的半圆共用源轴。相反起笔的 I/J 分别量化会把同一轴拆成两个纳米值。
      const j = (i + 2) % count;
      const opposite = j + 1 < count ? ring[j+1]! : (closeEdge ?? head);
      const caps = count === 4 && opposite.isArc && edge.radiusMm === opposite.radiusMm &&
        edge.clockwise === opposite.clockwise && !(j ? ring[j]! : closeEdge ?? head).isArc && !(i ? a : closeEdge ?? a).isArc;
      // 只复用完全相等的半圆中心轴，两端原始直径必须逐点对应。其它弧沿用原生相对量化。
      const sharedX = caps && edge.cxMm === opposite.cxMm && a.yMm === edge.cyMm && end.yMm === edge.cyMm &&
        ring[j]!.yMm === opposite.cyMm && opposite.yMm === opposite.cyMm &&
        a.xMm === opposite.xMm && end.xMm === ring[j]!.xMm;
      const sharedY = caps && edge.cyMm === opposite.cyMm && a.xMm === edge.cxMm && end.xMm === edge.cxMm &&
        ring[j]!.xMm === opposite.cxMm && opposite.xMm === opposite.cxMm &&
        a.yMm === opposite.yMm && end.yMm === ring[j]!.yMm;
      row.cx = String(sharedX ? mmToStore(edge.cxMm) : center(a.xMm, end.xMm, edge.cxMm));
      row.cy = String(sharedY ? mmToStore(edge.cyMm) : center(a.yMm, end.yMm, edge.cyMm));
      row.radius = String(mmToStore(edge.radiusMm));
      row.sweep_angle_deg = arcSweep(row, edge.clockwise);
    }
    ctx.edit.table("copper_pour_segment").add(row);
  }
}

function writeRegion(
  ctx: WriteCtx,
  pourNode: string,
  regionId: string,
  outline: AllegroPt[],
  holes: AllegroPt[][],
): void {
  // Use a separate contour identity for the outer ring and for every attached void.
  const contourId = ctx.edit.nextId("copper_pour_contour", TableId.CopperPourContour);
  ctx.edit.table("copper_pour_contour").add({
    id: contourId,
    region_id: regionId,
    contour_type: "1",
    seq_no: "0",
  });
  ctx.edit.addNode(contourId, pourNode);
  writeRingSegments(ctx, outline, contourId);
  // Hole order is local to this region and continues after the outer contour.
  let holeSeq = 0;
  for (const hole of holes) {
    if (hole.length < 3) continue;
    holeSeq++;
    const holeId = ctx.edit.nextId("copper_pour_contour", TableId.CopperPourContour);
    ctx.edit.table("copper_pour_contour").add({
      id: holeId,
      region_id: regionId,
      contour_type: "2",
      seq_no: String(holeSeq),
    });
    ctx.edit.addNode(holeId, pourNode);
    writeRingSegments(ctx, hole, holeId);
  }
}

function addGeom(
  ctx: WriteCtx,
  pourNode: string,
  pourId: string,
  role: "BASE" | "ACTUAL",
  outline: AllegroPt[],
  holes: AllegroPt[][],
): void {
  // Keep BASE and ACTUAL identities independent even when their boundaries coincide.
  const geomId = ctx.edit.nextId("copper_pour_geometry", TableId.CopperPourGeometry);
  ctx.edit.table("copper_pour_geometry").add({
    id: geomId,
    pour_id: pourId,
    geom_role: role,
    source_rev: "1",
    generation: role === "BASE" ? "0" : "1",
    fill_state: role === "BASE" ? "1" : "2",
    origin: "allegro",
  });
  ctx.edit.addNode(geomId, pourNode);
  const regionId = ctx.edit.nextId("copper_pour_region", TableId.CopperPourRegion);
  ctx.edit.table("copper_pour_region").add({
    id: regionId,
    seq_no: "0",
    geometry_id: geomId,
  });
  ctx.edit.addNode(regionId, pourNode);
  writeRegion(ctx, pourNode, regionId, outline, holes);
}

export function writePours(ctx: WriteCtx): void {
  const { src: board, edit, copper, nets, stats } = ctx;
  const orders = resolvePourOrder(board);
  let pourWritten = 0;

  for (let i = 0; i < board.pours.length; i++) {
    const pour = board.pours[i]!;
    if (pour.pts.length < 3 || pour.layerIndex < 0 || pour.layerIndex >= copper) continue;
    const layerId = copperLayerId(pour.layerIndex, copper);
    // Persist only deliberate conductor-layer mappings from the imported source stack.
    if (layerId < 0) continue;
    const net = resolveNetName(nets, pour.netName);
    const base = pour.sourceOuter ?? pour.pts;
    let minX = base[0]!.xMm;
    let minY = base[0]!.yMm;
    let maxX = minX;
    let maxY = minY;
    for (const p of base) {
      minX = Math.min(minX, p.xMm);
      minY = Math.min(minY, p.yMm);
      maxX = Math.max(maxX, p.xMm);
      maxY = Math.max(maxY, p.yMm);
    }
    const pourId = edit.nextId("copper_pour", TableId.CopperPour);
    edit.table("copper_pour").add({
      id: pourId,
      obj_type: "2",
      shape_type: "3",
      figure_name: `al_pour_${pourWritten}`,
      geometry_type: "4",
      layer_id: String(layerId),
      properties_json: pourProperties(orders[i]!),
      net_id: net.id > 0 ? String(net.id) : "",
      min_x: String(mmToStore(minX)),
      min_y: String(mmToStore(minY)),
      max_x: String(mmToStore(maxX)),
      max_y: String(mmToStore(maxY)),
    });
    const pourNode = edit.addNode(pourId);
    const holes = pour.holes ?? [];
    addGeom(ctx, pourNode, pourId, "BASE", base, pour.sourceHoles ?? holes);
    addGeom(ctx, pourNode, pourId, "ACTUAL", pour.pts, holes);
    pourWritten++;
  }

  stats.pourWritten = pourWritten;
  stats.notes.push(`铜区 pours: ${pourWritten}`);

  // Board Outline → area_figure（PlotNeg LPD 外框；对齐 V5 AllegroAreaJob::outlines）
  let outlineWritten = 0;
  for (let i = 0; i < board.outlines.length; i++) {
    const poly = board.outlines[i]!;
    if (poly.pts.length < 2) continue;
    let minX = poly.pts[0]!.xMm;
    let minY = poly.pts[0]!.yMm;
    let maxX = minX;
    let maxY = minY;
    for (const p of poly.pts) {
      minX = Math.min(minX, p.xMm);
      minY = Math.min(minY, p.yMm);
      maxX = Math.max(maxX, p.xMm);
      maxY = Math.max(maxY, p.yMm);
    }
    const figId = edit.nextId("area_figure", TableId.AreaFigure);
    edit.table("area_figure").add({
      id: figId,
      obj_type: "2",
      figure_type: "3",
      figure_name: `allegro_board_outline_${i}`,
      geometry_type: "4",
      layer_id: String(LayerType.Outline),
      source_shape_type: "3",
      usage_raw: "BOARD_GEOMETRY",
      is_filled: "0",
      origin_x_mm: String(mmToStore(minX)),
      origin_y_mm: String(mmToStore(minY)),
      width_mm: String(mmToStore(maxX - minX)),
      height_mm: String(mmToStore(maxY - minY)),
    });
    edit.addNode(figId);
    const contourId = edit.nextId("area_figure_contour", TableId.AreaFigureContour);
    edit.table("area_figure_contour").add({
      id: contourId,
      area_figure_id: figId,
      contour_type: "1",
      seq_no: "0",
    });
    writeRingSegmentsArea(ctx, poly.pts, contourId);
    outlineWritten++;
  }
  if (outlineWritten) stats.notes.push(`board outlines: ${outlineWritten}`);

  // 铜胶片 OUTLINE 描边源：独立命名，导出只对 film_outline 铜层取用。
  let filmWritten = 0;
  for (let i = 0; i < board.filmOutlines.length; i++) {
    const poly = board.filmOutlines[i]!;
    if (poly.pts.length < 2) continue;
    let minX = poly.pts[0]!.xMm;
    let minY = poly.pts[0]!.yMm;
    let maxX = minX;
    let maxY = minY;
    for (const p of poly.pts) {
      minX = Math.min(minX, p.xMm);
      minY = Math.min(minY, p.yMm);
      maxX = Math.max(maxX, p.xMm);
      maxY = Math.max(maxY, p.yMm);
    }
    // 同起终点的外包范围来自圆弧本身，不能用单个端点生成零尺寸索引。
    if (singleAreaCircle(poly.pts)) {
      const {cxMm,cyMm,radiusMm} = poly.pts[1]!;
      minX = cxMm-radiusMm; maxX = cxMm+radiusMm;
      minY = cyMm-radiusMm; maxY = cyMm+radiusMm;
    }
    const figId = edit.nextId("area_figure", TableId.AreaFigure);
    edit.table("area_figure").add({
      id: figId,
      obj_type: "2",
      figure_type: "3",
      figure_name: `allegro_film_outline_${i}`,
      geometry_type: "4",
      layer_id: String(LayerType.Outline),
      source_shape_type: "3",
      usage_raw: "BOARD_GEOMETRY",
      is_filled: "0",
      origin_x_mm: String(mmToStore(minX)),
      origin_y_mm: String(mmToStore(minY)),
      width_mm: String(mmToStore(maxX - minX)),
      height_mm: String(mmToStore(maxY - minY)),
      // film 描边源线宽（mm）；0 = 源未定义宽。
      diameter_mm: String(mmToStore(poly.lineWidthMm ?? 0)),
    });
    edit.addNode(figId);
    const contourId = edit.nextId("area_figure_contour", TableId.AreaFigureContour);
    edit.table("area_figure_contour").add({
      id: contourId,
      area_figure_id: figId,
      contour_type: "1",
      seq_no: "0",
    });
    writeRingSegmentsArea(ctx, poly.pts, contourId);
    filmWritten++;
  }
  if (filmWritten) stats.notes.push(`film outlines: ${filmWritten}`);
  // The source photoplot rectangle is independent of the per-copper-layer outline strokes.
  if (board.photoplotOutline) writePhotoplotOutline(ctx, board.photoplotOutline);
}

/** Store the film input as ordinary geometry on the manufacturing Plot Outline layer. */
function writePhotoplotOutline(ctx: WriteCtx, ring: AllegroPt[]): void {
  const edit = ctx.edit;
  const figId = edit.nextId("area_figure", TableId.AreaFigure);
  const xs = ring.map((p) => mmToStore(p.xMm));
  const ys = ring.map((p) => mmToStore(p.yMm));
  // The display bounds are in DBU; Gerber reads the actual edge sequence below.
  edit.table("area_figure").add({
    id: figId,
    obj_type: "2",
    figure_type: "2",
    figure_name: "allegro_photoplot_outline",
    geometry_type: "4",
    layer_id: String(V5_LAYER_TYPE.PlotOutline),
    source_shape_type: "3",
    usage_raw: "ALLEGRO_PHOTOPLOT_OUTLINE",
    is_filled: "0",
    origin_x_mm: String(Math.min(...xs)),
    origin_y_mm: String(Math.min(...ys)),
    width_mm: String(Math.max(...xs) - Math.min(...xs)),
    height_mm: String(Math.max(...ys) - Math.min(...ys)),
  });
  edit.addNode(figId);
  // The verified source chain is already closed; reuse the common area edge writer.
  const contourId = edit.nextId("area_figure_contour", TableId.AreaFigureContour);
  edit.table("area_figure_contour").add({
    id: contourId,
    area_figure_id: figId,
    contour_type: "1",
    seq_no: "0",
  });
  writeRingSegmentsArea(ctx, ring, contourId);
}

/** area_figure_segment 环：保留源弧，与 copper_pour_segment / V5 AllegroAreaJob 同口径。 */
/** 制片 LINE 允许一段原生整圆。只认源端点严格相等的到达弧，近邻开弧不能合圆。 */
function singleAreaCircle(ring: AllegroPt[]): boolean {
  if (ring.length !== 2) return false;
  const [a,b] = [ring[0]!,ring[1]!];
  return b.isArc && b.radiusMm > 0 && a.xMm === b.xMm && a.yMm === b.yMm &&
    (b.cxMm !== a.xMm || b.cyMm !== a.yMm);
}

function writeRingSegmentsArea(
  ctx: WriteCtx,
  ring: AllegroPt[],
  contourId: string,
): void {
  if (ring.length < 2) return;
  let last = ring.length - 1;
  let closeEdge: AllegroPt | null = null;
  const head = ring[0]!;
  const tail = ring[last]!;
  const closed =
    Math.abs(head.xMm - tail.xMm) < kDupMm && Math.abs(head.yMm - tail.yMm) < kDupMm;
  if (closed) {
    // Drop the repeated vertex while retaining its metadata for the returning edge.
    closeEdge = tail;
    last--;
  }
  const count = last + 1;
  // 剥掉尾点后整圆只有一个顶点，保留尾点携带的圆心、方向和半径。
  if (count < 2 && !singleAreaCircle(ring)) return;
  const edgeCount = closed ? count : count - 1;
  // Open drafting chains must remain open when written on a manufacturing layer.
  if (edgeCount < 1) return;
  for (let i = 0; i < edgeCount; i++) {
    const a = ring[i]!;
    const end = i + 1 < count ? ring[i + 1]! : head;
    const edge = i + 1 < count ? ring[i + 1]! : (closeEdge ?? head);
    const id = ctx.edit.nextId("area_figure_segment", TableId.AreaFigureSegment);
    const row: Record<string, string> = {
      id,
      contour_id: contourId,
      seq_no: String(i),
      segment_type: "1",
      x1: String(mmToStore(a.xMm)),
      y1: String(mmToStore(a.yMm)),
      x2: String(mmToStore(end.xMm)),
      y2: String(mmToStore(end.yMm)),
      cx: "0",
      cy: "0",
      radius: "0",
      clockwise: "0",
    };
    if (edge.isArc && edge.radiusMm > 0) {
      // Circle center and direction stay in the formal segment row for artwork generation.
      row.segment_type = "2";
      row.cx = String(mmToStore(edge.cxMm));
      row.cy = String(mmToStore(edge.cyMm));
      row.radius = String(mmToStore(edge.radiusMm));
      row.clockwise = edge.clockwise ? "1" : "0";
    }
    ctx.edit.table("area_figure_segment").add(row);
  }
}
