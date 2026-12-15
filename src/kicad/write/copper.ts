import { dbu, expandZoneLayers, LayerType, mapKicadLayer } from "../layers";
import type { KicadPt } from "../types";
import { writeNonCopperZone } from "./areas";
import { TableId, WriteCtx, addChildNode, addRootNode } from "./context";

function closedPts(pts: KicadPt[]): KicadPt[] {
  if (pts.length < 3) return [];
  const out = [...pts];
  const a = out[0];
  const b = out[out.length - 1];
  if (Math.abs(a.xMm - b.xMm) < 1e-6 && Math.abs(a.yMm - b.yMm) < 1e-6) {
    out.pop();
  }
  return out.length >= 3 ? out : [];
}

function writeRingSegments(
  ctx: WriteCtx,
  ring: KicadPt[],
  contourId: string,
): void {
  const n = ring.length;
  for (let i = 0; i < n; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    const id = ctx.edit.nextId(
      "copper_pour_segment",
      TableId.CopperPourSegment,
    );
    const row: Record<string, string> = {
      id,
      contour_id: contourId,
      seq_no: String(i),
      segment_type: "1",
      x1: String(dbu(a.xMm)),
      y1: String(dbu(a.yMm)),
      x2: String(dbu(b.xMm)),
      y2: String(dbu(b.yMm)),
    };
    if (b.isArc && b.radiusMm > 0) {
      row.segment_type = "2";
      row.cx = String(dbu(b.cxMm));
      row.cy = String(dbu(b.cyMm));
      row.radius = String(dbu(b.radiusMm));
      row.clockwise = b.clockwise ? "1" : "0";
    }
    ctx.edit.table("copper_pour_segment").add(row);
  }
}

export function writeCopper(ctx: WriteCtx): void {
  const { src: board, edit, copper, nets, stats } = ctx;
  let pourWritten = 0;
  let zoneFound = 0;

  for (const zone of board.zones) {
    if (zone.isKeepout) continue;
    zoneFound++;
    let outline = closedPts(zone.outline);
    if (outline.length < 3) {
      // Some KiCad boards only ship filled_polygon islands; use first island as BASE.
      const firstFill = zone.fills.find((f) => closedPts(f.pts).length >= 3);
      if (firstFill) {
        outline = closedPts(firstFill.pts);
        stats.notes.push("zone BASE 由 filled_polygon 回退");
      } else {
        stats.notes.push("跳过没有有效边界和缓存的空 zone");
        continue;
      }
    }
    const layers = expandZoneLayers(zone.layers.length ? zone.layers : [zone.layer], copper);
    if (!layers.length) throw new Error("KiCad zone missing target layer");

    let name = zone.netName.trim();
    if (!name && zone.netId > 0) {
      name = (nets.nameByKicadId.get(zone.netId) ?? "").trim();
    }
    const netId = name ? nets.netIdByName.get(name) ?? 0 : 0;
    if ((name || zone.netId > 0) && netId <= 0) {
      // 部分板 nets 表未齐时仍写出 pour（net=0），避免整板导入中断。
      stats.notes.push("zone net unmapped → 0: " + (name || zone.netId));
    }

    for (const target of layers) {
      const layerId = mapKicadLayer(target, copper, ctx.copperNames);
      if (layerId === undefined) {
        stats.notes.push("跳过未映射 zone 层: " + target);
        continue;
      }
      const targetName = target.toLowerCase();
      const rings = zone.fills.filter((fill) => {
        return fill.layer
          ? fill.layer.trim().toLowerCase() === targetName
          : layers.length === 1;
      }).map((fill) => closedPts(fill.pts)).filter((ring) => ring.length >= 3);
      if (layerId >= copper) {
        // Mask / Silk / Paste zone：照 filled_polygon 写 area_figure，不进 copper_pour。
        if (
          layerId === LayerType.SoldermaskTop ||
          layerId === LayerType.SoldermaskBottom ||
          layerId === LayerType.SilkTop ||
          layerId === LayerType.SilkBottom ||
          layerId === LayerType.PastemaskTop ||
          layerId === LayerType.PastemaskBottom
        ) {
          writeNonCopperZone(ctx, layerId, target, rings);
        }
        continue;
      }
      let minX = outline[0].xMm;
      let minY = outline[0].yMm;
      let maxX = minX;
      let maxY = minY;
      for (const p of outline) {
        minX = Math.min(minX, p.xMm);
        minY = Math.min(minY, p.yMm);
        maxX = Math.max(maxX, p.xMm);
        maxY = Math.max(maxY, p.yMm);
      }
      const pourId = edit.nextId("copper_pour", TableId.CopperPour);
      edit.table("copper_pour").add({
        id: pourId,
        owner_type: "",
        obj_type: "2",
        shape_type: "3",
        figure_name: `kicad_zone_${pourWritten}`,
        geometry_type: "4",
        layer_id: String(layerId),
        is_filled: "1",
        width_mm: String(dbu(maxX - minX)),
        height_mm: String(dbu(maxY - minY)),
        // 禁止 raw_geom_json / fill_options 旁路：成面/多岛/热连通不进旁路字段。
        raw_geom_json: "",
        net_id: netId > 0 ? String(netId) : "",
        zone_row_id: "",
        island_index: "0",
        min_x: String(dbu(minX)),
        min_y: String(dbu(minY)),
        max_x: String(dbu(maxX)),
        max_y: String(dbu(maxY)),
      });
      const pourNode = addRootNode(edit, pourId);
      const geomId = edit.nextId(
        "copper_pour_geometry",
        TableId.CopperPourGeometry,
      );
      edit.table("copper_pour_geometry").add({
        id: geomId,
        pour_id: pourId,
        geom_role: "BASE",
        fill_state: rings.length ? "2" : "0",
        origin: "kicad",
      });
      addChildNode(edit, geomId, pourNode);
      const regionId = edit.nextId(
        "copper_pour_region",
        TableId.CopperPourRegion,
      );
      edit.table("copper_pour_region").add({
        id: regionId,
        seq_no: "0",
        geometry_id: geomId,
      });
      addChildNode(edit, regionId, pourNode);
      const contourId = edit.nextId(
        "copper_pour_contour",
        TableId.CopperPourContour,
      );
      edit.table("copper_pour_contour").add({
        id: contourId,
        region_id: regionId,
        contour_type: "1",
        seq_no: "0",
        is_closed: "1",
      });
      addChildNode(edit, contourId, pourNode);
      writeRingSegments(ctx, outline, contourId);

      // 每个铜区仅有一条 ACTUAL，所有缓存铜岛共用该几何槽位；无缓存不创建空槽位。
      const fGeomId = rings.length ? edit.nextId(
          "copper_pour_geometry",
          TableId.CopperPourGeometry,
        ) : undefined;
      if (fGeomId) {
        edit.table("copper_pour_geometry").add({
          id: fGeomId,
          pour_id: pourId,
          geom_role: "ACTUAL",
          fill_state: "2",
          origin: "kicad_filled_polygon",
        });
        addChildNode(edit, fGeomId, pourNode);
      }
      for (const [island, ring] of rings.entries()) {
        const fRegionId = edit.nextId(
          "copper_pour_region",
          TableId.CopperPourRegion,
        );
        edit.table("copper_pour_region").add({
          id: fRegionId,
          seq_no: String(island),
          geometry_id: fGeomId!,
        });
        addChildNode(edit, fRegionId, pourNode);
        const fContourId = edit.nextId(
          "copper_pour_contour",
          TableId.CopperPourContour,
        );
        edit.table("copper_pour_contour").add({
          id: fContourId,
          region_id: fRegionId,
          contour_type: "1",
          seq_no: "0",
          is_closed: "1",
        });
        addChildNode(edit, fContourId, pourNode);
        writeRingSegments(ctx, ring, fContourId);
      }
      pourWritten++;
    }
  }

  stats.pourWritten = pourWritten;
  stats.notes.push(`源 zone ${zoneFound}，主铜区 ${pourWritten}；BASE 与缓存分离`);
}
