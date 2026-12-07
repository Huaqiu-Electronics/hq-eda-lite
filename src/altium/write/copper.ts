import type { AltiumPt } from "../types.js";
import { isAltiumCopperLayer, mapAltiumLayerId, mmToStore } from "../layers.js";
import { altiumAuBankersMil001 } from "../util.js";
import { TableId, WriteCtx, resolveNetName } from "./context.js";

/** 长轴对齐半 mil 边才 bankers（AD003 In* 竖边）；短弦保持裸 AU。 */
const POUR_HALF_MIL_MIN_RUN_MM = 1.0;

function closedPts(pts: AltiumPt[]): AltiumPt[] {
  if (pts.length < 3) return [];
  const out = [...pts];
  const a = out[0]!;
  const b = out[out.length - 1]!;
  // Duplicate close point: keep end-arc on the kept first vertex (segment last→first).
  if (Math.hypot(a.xMm - b.xMm, a.yMm - b.yMm) < 1e-6) {
    out.pop();
    if (out.length < 3) return [];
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
  return out;
}

function mmToAu(mm: number): number {
  return (mm / 0.0254) * 10000;
}

function auToMmRaw(au: number): number {
  return (au / 10000.0) * 0.0254;
}

/** Snap half-mil AU on long axis-aligned runs to Altium Gerber bankers 0.001 mil. */
function snapPourRingLongHalfMil(ring: AltiumPt[]): AltiumPt[] {
  const n = ring.length;
  if (n < 2) return ring;
  const minLenAu = (POUR_HALF_MIL_MIN_RUN_MM / 0.0254) * 10000;
  const au = ring.map((p) => ({ x: mmToAu(p.xMm), y: mmToAu(p.yMm) }));
  return ring.map((p, i) => {
    let xAu = au[i]!.x;
    let yAu = au[i]!.y;
    const rx = Math.round(xAu);
    const ry = Math.round(yAu);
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
    if (Math.abs(ry % 10) === 5) {
      let a = i;
      let b = i;
      while (Math.round(au[(a - 1 + n) % n]!.y) === ry) {
        a = (a - 1 + n) % n;
        if (a === i) break;
      }
      while (Math.round(au[(b + 1) % n]!.y) === ry) {
        b = (b + 1) % n;
        if (b === i) break;
      }
      const xSpan = Math.max(au[a]!.x, au[b]!.x, xAu) - Math.min(au[a]!.x, au[b]!.x, xAu);
      if (xSpan >= minLenAu) yAu = altiumAuBankersMil001(ry);
    }
    if (xAu === au[i]!.x && yAu === au[i]!.y) return p;
    return { ...p, xMm: auToMmRaw(xAu), yMm: auToMmRaw(yAu) };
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
): void {
  const { edit } = ctx;
  const fGeomId = edit.nextId("copper_pour_geometry", TableId.CopperPourGeometry);
  edit.table("copper_pour_geometry").add({
    id: fGeomId,
    pour_id: pourId,
    geom_role: "ACTUAL",
    fill_state: "2",
    origin,
  });
  edit.addNode(fGeomId, pourNode);
  const fRegionId = edit.nextId("copper_pour_region", TableId.CopperPourRegion);
  edit.table("copper_pour_region").add({
    id: fRegionId,
    seq_no: String(seqNo),
    geometry_id: fGeomId,
  });
  edit.addNode(fRegionId, pourNode);
  writeRegionRings(ctx, pourNode, fRegionId, outline, holes);
}

export function writeCopper(ctx: WriteCtx): void {
  const { src: board, edit, copper, nets, stats } = ctx;
  let pourWritten = 0;
  let holeContours = 0;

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
    writeRegionRings(ctx, pourNode, regionId, outline, poly.holes);
    holeContours += poly.holes.filter((h) => closedPts(h).length >= 3).length;

    let islandSeq = 0;
    for (const island of poly.islands) {
      const ring = closedPts(island.pts);
      if (ring.length < 3) continue;
      islandSeq++;
      writeActualIsland(ctx, pourNode, pourId, islandSeq, ring, island.holes, "altium_island");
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
