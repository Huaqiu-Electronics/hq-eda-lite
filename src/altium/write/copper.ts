import type { AltiumPt } from "../types.js";
import { isAltiumCopperLayer, mapAltiumLayerId, mmToStore } from "../layers.js";
import { TableId, WriteCtx, resolveNetName } from "./context.js";

function closedPts(pts: AltiumPt[]): AltiumPt[] {
  if (pts.length < 3) return [];
  const out = [...pts];
  const a = out[0]!;
  const b = out[out.length - 1]!;
  if (Math.hypot(a.xMm - b.xMm, a.yMm - b.yMm) < 1e-6) out.pop();
  return out.length >= 3 ? out : [];
}

function writeRingSegments(
  ctx: WriteCtx,
  ring: AltiumPt[],
  contourId: string,
): void {
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % n]!;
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

export function writeCopper(ctx: WriteCtx): void {
  const { src: board, edit, copper, nets, stats } = ctx;
  let pourWritten = 0;

  for (let polyIndex = 0; polyIndex < board.polys.length; polyIndex++) {
    const poly = board.polys[polyIndex]!;
    if (!isAltiumCopperLayer(poly.altiumLayer)) continue;
    const outline = closedPts(poly.pts);
    if (outline.length < 3) {
      stats.notes.push(`跳过退化 Polygon BASE poly[${polyIndex}]`);
      continue;
    }
    const layerId = mapAltiumLayerId(poly.altiumLayer, copper);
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

    let islandSeq = 0;
    for (const island of poly.islands) {
      const ring = closedPts(island.pts);
      if (ring.length < 3) continue;
      islandSeq++;
      const fGeomId = edit.nextId("copper_pour_geometry", TableId.CopperPourGeometry);
      edit.table("copper_pour_geometry").add({
        id: fGeomId,
        pour_id: pourId,
        geom_role: "ACTUAL",
        fill_state: "2",
        origin: "altium_island",
      });
      edit.addNode(fGeomId, pourNode);
      const fRegionId = edit.nextId("copper_pour_region", TableId.CopperPourRegion);
      edit.table("copper_pour_region").add({
        id: fRegionId,
        seq_no: String(islandSeq),
        geometry_id: fGeomId,
      });
      edit.addNode(fRegionId, pourNode);
      const fContourId = edit.nextId("copper_pour_contour", TableId.CopperPourContour);
      edit.table("copper_pour_contour").add({
        id: fContourId,
        region_id: fRegionId,
        contour_type: "1",
        seq_no: "0",
        is_closed: "1",
      });
      edit.addNode(fContourId, pourNode);
      writeRingSegments(ctx, ring, fContourId);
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
    if (!isAltiumCopperLayer(region.altiumLayer)) continue;
    const outline = closedPts(region.pts);
    if (outline.length < 3) continue;
    const layerId = mapAltiumLayerId(region.altiumLayer, copper);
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
    pourWritten++;
  }

  stats.pourWritten = pourWritten;
  stats.notes.push(`铜区 pours: ${pourWritten}`);
}