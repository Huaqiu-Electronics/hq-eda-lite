import type { AltiumPt, AltiumStackCu } from "../types.js";
import { isAltiumCopperLayer, mapAltiumLayerId, mmToStore } from "../layers.js";
import { altiumAuBankersMil001 } from "../util.js";
import { TableId, WriteCtx, resolveNetName } from "./context.js";

/** 长竖边（≥1mm、X 半 mil）才 bankers；横边保持裸 AU（见 snap 注释）。 */
const POUR_HALF_MIL_MIN_RUN_MM = 1.0;

function closedPts(pts: AltiumPt[]): AltiumPt[] {
  if (pts.length < 3) return [];
  const out = [...pts];
  const a = out[0]!;
  const b = out[out.length - 1]!;
  // Duplicate close point: keep end-arc on the kept first vertex (segment last→first).
  if (Math.hypot(a.xMm - b.xMm, a.yMm - b.yMm) < 1e-6) {
    out.pop();
    if (b.isArc && b.radiusMm > 0) {
      out[0] = {
        ...a,
        isArc: true,
        cxMm: b.cxMm,
        cyMm: b.cyMm,
        radiusMm: b.radiusMm,
        clockwise: b.clockwise,
      };
    }
  }
  // A circular segment can close with only an arc and a chord. Split the
  // chord without changing the exact arc so the three-vertex writer accepts it.
  if (out.length === 2 && out[0]!.isArc !== out[1]!.isArc) {
    const [start, end] = [out[0]!, out[1]!];
    if (Math.hypot(start.xMm - end.xMm, start.yMm - end.yMm) < 1e-6) return [];
    const chordEnd = start.isArc ? 1 : 0;
    out.splice(chordEnd, 0, {
      ...out[chordEnd]!,
      xMm: (start.xMm + end.xMm) / 2,
      yMm: (start.yMm + end.yMm) / 2,
    });
  }
  return out.length >= 3 ? out : [];
}

function mmToAu(mm: number): number {
  return (mm / 0.0254) * 10000;
}

function auToMmRaw(au: number): number {
  return (au / 10000.0) * 0.0254;
}

/**
 * 长竖边（常数 X、AU≡5 mod 10）bankers 0.001 mil — AD003 In* 竖边需要。
 * 不 snap 横边（常数 Y）：AD004 VDD_5V 底边绝对 AU 半 mil，bankers→even
 * 会从 43.3249959 推到 43.324983，−ORIGIN 后成 17.92498，金标 17.925 → 1px 条。
 */
function snapPourRingLongHalfMil(ring: AltiumPt[]): AltiumPt[] {
  const n = ring.length;
  if (n < 2) return ring;
  const minLenAu = (POUR_HALF_MIL_MIN_RUN_MM / 0.0254) * 10000;
  const au = ring.map((p) => ({ x: mmToAu(p.xMm), y: mmToAu(p.yMm) }));
  return ring.map((p, i) => {
    let xAu = au[i]!.x;
    const yAu = au[i]!.y;
    const rx = Math.round(xAu);
    if (Math.abs(rx % 10) === 5) {
      let a = i;
      let b = i;
      while (Math.round(au[(a - 1 + n) % n]!.x) === rx) {
        a = (a - 1 + n) % n;
        if (a === i) break;
      }
      while (Math.round(au[(b + 1) % n]!.x) === rx) {
        b = (b + 1) % n;
        if (b === i) break;
      }
      const ySpan = Math.max(au[a]!.y, au[b]!.y, yAu) - Math.min(au[a]!.y, au[b]!.y, yAu);
      if (ySpan >= minLenAu) xAu = altiumAuBankersMil001(rx);
    }
    if (xAu === au[i]!.x) return p;
    return { ...p, xMm: auToMmRaw(xAu) };
  });
}

function writeRingSegments(
  ctx: WriteCtx,
  ring: AltiumPt[],
  contourId: string,
): void {
  const snapped = snapPourRingLongHalfMil(ring);
  const n = snapped.length;
  for (let i = 0; i < n; i++) {
    const a = snapped[i]!;
    const b = snapped[(i + 1) % n]!;
    const id = ctx.edit.nextId("copper_pour_segment", TableId.CopperPourSegment);
    const row: Record<string, string> = {
      id,
      contour_id: contourId,
      seq_no: String(i),
      segment_type: "1",
      x1: String(mmToStore(a.xMm)),
      y1: String(mmToStore(a.yMm)),
      x2: String(mmToStore(b.xMm)),
      y2: String(mmToStore(b.yMm)),
    };
    if (b.isArc && b.radiusMm > 0) {
      row.segment_type = "2";
      row.cx = String(mmToStore(b.cxMm));
      row.cy = String(mmToStore(b.cyMm));
      row.radius = String(mmToStore(b.radiusMm));
      row.clockwise = b.clockwise ? "1" : "0";
    }
    ctx.edit.table("copper_pour_segment").add(row);
  }
}

/** Outer contour_type=1 (seq 0) + holes contour_type=2 (seq 1..); mirrors CopperDtoWrite::shape. */
function writeRegionRings(
  ctx: WriteCtx,
  pourNode: string,
  regionId: string,
  outline: AltiumPt[],
  holes: AltiumPt[][],
): void {
  const { edit } = ctx;
  const contourId = edit.nextId("copper_pour_contour", TableId.CopperPourContour);
  edit.table("copper_pour_contour").add({
    id: contourId,
    region_id: regionId,
    contour_type: "1",
    seq_no: "0",
    is_closed: "1",
  });
  edit.addNode(contourId, pourNode);
  writeRingSegments(ctx, outline, contourId);

  let holeSeq = 0;
  for (const holePts of holes) {
    const hole = closedPts(holePts);
    if (hole.length < 3) continue;
    holeSeq++;
    const holeContourId = edit.nextId("copper_pour_contour", TableId.CopperPourContour);
    edit.table("copper_pour_contour").add({
      id: holeContourId,
      region_id: regionId,
      contour_type: "2",
      seq_no: String(holeSeq),
      is_closed: "1",
    });
    edit.addNode(holeContourId, pourNode);
    writeRingSegments(ctx, hole, holeContourId);
  }
}

function writeActualIsland(
  ctx: WriteCtx,
  pourNode: string,
  pourId: string,
  seqNo: number,
  outline: AltiumPt[],
  holes: AltiumPt[][],
  origin: string,
  geometryId?: string,
): string {
  const { edit } = ctx;
  const fGeomId = geometryId ?? edit.nextId("copper_pour_geometry", TableId.CopperPourGeometry);
  if (!geometryId) {
    edit.table("copper_pour_geometry").add({
      id: fGeomId,
      pour_id: pourId,
      geom_role: "ACTUAL",
      fill_state: "2",
      origin,
    });
    edit.addNode(fGeomId, pourNode);
  }
  const fRegionId = edit.nextId("copper_pour_region", TableId.CopperPourRegion);
  edit.table("copper_pour_region").add({
    id: fRegionId,
    seq_no: String(seqNo),
    geometry_id: fGeomId,
  });
  edit.addNode(fRegionId, pourNode);
  writeRegionRings(ctx, pourNode, fRegionId, outline, holes);
  return fGeomId;
}

/** Internal Plane：导入侧屏蔽成面/多岛（金标 InP 仅负片开窗）。 */
function isAltiumPlaneStackLayer(
  altiumLayer: number,
  stackCu: readonly AltiumStackCu[],
): boolean {
  if (altiumLayer >= 39 && altiumLayer <= 54) {
    const idx = stackCu.findIndex((c) => c.altiumIndex === altiumLayer);
    if (idx >= 0) return !!stackCu[idx]!.isPlane;
    return true;
  }
  const idx = stackCu.findIndex((c) => c.altiumIndex === altiumLayer);
  return idx >= 0 && !!stackCu[idx]!.isPlane;
}

export function writeCopper(ctx: WriteCtx): void {
  const { src: board, edit, copper, nets, stats } = ctx;
  const stackCu = board.stack.copper;
  let pourWritten = 0;
  let holeContours = 0;

  for (let polyIndex = 0; polyIndex < board.polys.length; polyIndex++) {
    const poly = board.polys[polyIndex]!;
    if (!isAltiumCopperLayer(poly.altiumLayer, stackCu)) continue;
    // 屏蔽 Internal Plane 成面/多岛分组（勿写 pour → 负片 Gerber 无实心岛）。
    if (isAltiumPlaneStackLayer(poly.altiumLayer, stackCu)) continue;
    const outline = closedPts(poly.pts);
    if (outline.length < 3) {
      stats.notes.push(`跳过退化 Polygon BASE poly[${polyIndex}]`);
      continue;
    }
    const layerId = mapAltiumLayerId(poly.altiumLayer, copper, stackCu);
    if (layerId == null) continue;
    const net = resolveNetName(nets, poly.netName);

    let minX = outline[0]!.xMm;
    let minY = outline[0]!.yMm;
    let maxX = minX;
    let maxY = minY;
    for (const p of outline) {
      minX = Math.min(minX, p.xMm);
      minY = Math.min(minY, p.yMm);
      maxX = Math.max(maxX, p.xMm);
      maxY = Math.max(maxY, p.yMm);
    }
    const pourId = edit.nextId("copper_pour", TableId.CopperPour);
    const hasIslands = poly.islands.some((i) => closedPts(i.pts).length >= 3);
    edit.table("copper_pour").add({
      id: pourId,
      owner_type: "",
      obj_type: "2",
      shape_type: "3",
      figure_name: poly.name || `ad_poly_${pourWritten}`,
      geometry_type: "4",
      layer_id: String(layerId),
      is_filled: hasIslands ? "1" : "0",
      width_mm: String(mmToStore(maxX - minX)),
      height_mm: String(mmToStore(maxY - minY)),
      raw_geom_json: "",
      net_id: net.id > 0 ? String(net.id) : "",
      zone_row_id: "",
      island_index: "0",
      min_x: String(mmToStore(minX)),
      min_y: String(mmToStore(minY)),
      max_x: String(mmToStore(maxX)),
      max_y: String(mmToStore(maxY)),
    });
    const pourNode = edit.addNode(pourId);
    const geomId = edit.nextId("copper_pour_geometry", TableId.CopperPourGeometry);
    edit.table("copper_pour_geometry").add({
      id: geomId,
      pour_id: pourId,
      geom_role: "BASE",
      fill_state: hasIslands ? "2" : "0",
      origin: "altium",
    });
    edit.addNode(geomId, pourNode);
    const regionId = edit.nextId("copper_pour_region", TableId.CopperPourRegion);
    edit.table("copper_pour_region").add({
      id: regionId,
      seq_no: "0",
      geometry_id: geomId,
    });
    edit.addNode(regionId, pourNode);
    writeRegionRings(ctx, pourNode, regionId, outline, poly.holes);
    holeContours += poly.holes.filter((h) => closedPts(h).length >= 3).length;

    // All regions of a revision must share one ACTUAL geometry.
    let actualId: string | undefined;
    let islandSeq = 0;
    for (const island of poly.islands) {
      const ring = closedPts(island.pts);
      if (ring.length < 3) continue;
      islandSeq++;
      actualId = writeActualIsland(ctx, pourNode, pourId, islandSeq, ring, island.holes, "altium_island", actualId);
      holeContours += island.holes.filter((h) => closedPts(h).length >= 3).length;
    }
    pourWritten++;
  }

  for (const region of board.regions) {
    if (
      region.keepout ||
      region.boardCutout ||
      region.kind !== 0 ||
      region.polyIndex >= 0
    )
      continue;
    if (!isAltiumCopperLayer(region.altiumLayer, stackCu)) continue;
    if (isAltiumPlaneStackLayer(region.altiumLayer, stackCu)) continue;
    const outline = closedPts(region.pts);
    if (outline.length < 3) continue;
    const layerId = mapAltiumLayerId(region.altiumLayer, copper, stackCu);
    if (layerId == null) continue;
    const net = resolveNetName(nets, region.netName);
    const pourId = edit.nextId("copper_pour", TableId.CopperPour);
    edit.table("copper_pour").add({
      id: pourId,
      figure_name: region.name || "ad_region",
      geometry_type: "4",
      layer_id: String(layerId),
      is_filled: "1",
      net_id: net.id > 0 ? String(net.id) : "",
      obj_type: "2",
      shape_type: "3",
    });
    const pourNode = edit.addNode(pourId);
    const geomId = edit.nextId("copper_pour_geometry", TableId.CopperPourGeometry);
    edit.table("copper_pour_geometry").add({
      id: geomId,
      pour_id: pourId,
      geom_role: "BASE",
      fill_state: "2",
      origin: "altium_region",
    });
    edit.addNode(geomId, pourNode);
    const regionId = edit.nextId("copper_pour_region", TableId.CopperPourRegion);
    edit.table("copper_pour_region").add({ id: regionId, seq_no: "0", geometry_id: geomId });
    edit.addNode(regionId, pourNode);
    writeRegionRings(ctx, pourNode, regionId, outline, region.holes);
    holeContours += region.holes.filter((h) => closedPts(h).length >= 3).length;
    // C++ append(base,{base}): free copper must publish ACTUAL or Gerber skips BASE
    // when any other pour already has ACTUAL geometry.
    writeActualIsland(ctx, pourNode, pourId, 1, outline, region.holes, "altium_region");
    holeContours += region.holes.filter((h) => closedPts(h).length >= 3).length;
    pourWritten++;
  }

  stats.pourWritten = pourWritten;
  stats.notes.push(`铜区 pours: ${pourWritten}，孔环: ${holeContours}`);
}
