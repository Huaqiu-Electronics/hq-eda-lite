import { fractureFilledPoly } from "../fractureFilledPoly";
import { dbu, expandZoneLayers, LayerType, mapKicadLayer } from "../layers";
import { importedZoneRules } from "./importedZoneRules";
import { zonePolygons } from "./zonePolygons";
import type { KicadPt, KicadZone } from "../types";
import { writeNonCopperZone } from "./areas";
import { TableId, WriteCtx, addChildNode, addRootNode } from "./context";

/** 去掉显式闭合终点。ACTUAL 缓存的行走顺序允许在中途重访起点。 */
function closedPts(pts: KicadPt[], preserveWalk = false): KicadPt[] {
  if (pts.length < 3) return [];
  const out = [...pts];
  const a = out[0];
  const b = out[out.length - 1];
  if (dbu(a.xMm) === dbu(b.xMm) && dbu(a.yMm) === dbu(b.yMm)) {
    // 重复尾点若携带闭合弧参数，转挂到首点供 writeRingSegments 闭合边消费。
    if (b.isArc && !a.isArc) {
      out[0] = {
        ...a,
        isArc: true,
        cxMm: b.cxMm,
        cyMm: b.cyMm,
        radiusMm: b.radiusMm,
        clockwise: b.clockwise,
      };
    }
    out.pop();
  } else if (!preserveWalk) {
    // 环中首次回到起点即闭合；其后为多余点（闭合环语义，非容差猜点）。
    for (let i = 3; i < out.length; i++) {
      const p = out[i];
      if (Math.abs(a.xMm - p.xMm) < 1e-6 && Math.abs(a.yMm - p.yMm) < 1e-6) {
        out.length = i;
        break;
      }
    }
  }
  return out.length >= 3 ? out : [];
}

/** 只消除 DBU 网格中精确共线且折返的直线尖刺，不吸附近邻点或修补交叉边。 */
function removeRetrace(ring: KicadPt[]): KicadPt[] {
  if (ring.length <= 3 || ring.some(p => p.isArc)) return ring;
  // 闭合边也可能折返。删除尖端后从前一个顶点重新检查受影响的两条边。
  let i = 0, checked = 0;
  while (ring.length > 3 && checked < ring.length) {
    const n = ring.length;
    const a = ring[(i + n - 1) % n], b = ring[i], c = ring[(i + 1) % n];
    const ux = dbu(b.xMm) - dbu(a.xMm), uy = dbu(b.yMm) - dbu(a.yMm);
    const vx = dbu(c.xMm) - dbu(b.xMm), vy = dbu(c.yMm) - dbu(b.yMm);
    if (ux * vx + uy * vy <= 0 && BigInt(ux) * BigInt(vy) === BigInt(uy) * BigInt(vx)) {
      ring.splice(i, 1);
      i = (i + ring.length - 1) % ring.length;
      checked = 0;
    } else {
      i = (i + 1) % n;
      checked++;
    }
  }
  return ring;
}

/** 末段只回到本环起点，不跨越相邻 polygon 的边界。 */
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
    // 弧参数挂在终点，拆环后必须保留原点对象及其圆心信息。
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

/** 只写入铺铜服务支持的规则。KiCad 的 hatch 描边和 fill 参数不能当作 Lite 网格填充。 */
function copperRules(zone: KicadZone, version: number, effective: Record<string, unknown>, order?: number): string {
  if (zone.isTeardrop) return JSON.stringify({ source_copper: { kind: "teardrop" } });
  const { priority, min_thickness, source_kicad } = zone.rules;
  // min_thickness 使用原始毫米参数数组，由 CopperOptions 统一校验并换算为 DBU。
  // KiCad 异网区只避让实际铜；空 ACTUAL 不能变回完整边界占位。
  // 连接规则在扫描阶段保留嵌套数字，复用既有按种类热连接合同，不在写出时猜测。
  // 保留文件版本和源表达式，重铺只读取宿主显式设置的 island_policy。
  const source = { ...(source_kicad as Record<string, unknown>), file_version: version };
  return JSON.stringify({ priority, min_thickness, source_kicad: source, ...effective,
    priority_geometry: "actual", pour_order: order });
}

/** 按目标铜层分别建立铜区，BASE 保存可编辑边界，ACTUAL 保存已有填充。 */
export function writeCopper(ctx: WriteCtx): void {
  const { src: board, edit, copper, nets, stats } = ctx;
  const effectiveRules = importedZoneRules(ctx);
  let pourWritten = 0;
  let zoneFound = 0;
  // UUID 降序与 KiCad HigherPriority 一致；用既有次序字段传入统一批次排序。
  const orders = new Map(board.zones.filter(zone => zone.uuid)
    .sort((a, b) => a.uuid! < b.uuid! ? 1 : a.uuid! > b.uuid! ? -1 : 0)
    .map((zone, order) => [zone, order]));

  for (const zone of board.zones) {
    if (zone.isKeepout) continue;
    zoneFound++;
    const [boundary, ...holes] = zonePolygons(zone).map(points => removeRetrace(closedPts(points)));
    // 多环中不能跳过退化的孔洞，否则会在挖空位置生成铜皮。
    if (holes.length && [boundary, ...holes].some(ring => !ring.length))
      throw new Error("KiCad zone polygon has fewer than three points");
    let outline = boundary;
    if (outline.length < 3) {
      // 缺失外边界时沿用单环导入策略，仅用首个有效填充岛回退。
      const firstFill = zone.fills.find((f) => closedPts(f.pts).length >= 3);
      if (firstFill) {
        outline = closedPts(firstFill.pts);
        stats.notes.push("zone BASE 由 filled_polygon 回退");
      } else {
        stats.notes.push("跳过没有有效边界和缓存的空 zone");
        continue;
      }
    }
    // 同一多层 zone 复用边界，各层缓存岛只归属其声明的层。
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
      }).map((fill) => closedPts(fill.pts, true)).filter((ring) => ring.length >= 3);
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
      // KiCad 生成的泪滴以其实际铜岛作为固定导体。普通动态铜区永远使用源边界。
      // 无弧单环发生真交叉时，沿用 KiCad 填充多边形的非零绕数拆岛。
      // 多环及含弧边界不能按普通折线拆分，保留原始轮廓供严格校验。
      const islands = !zone.isTeardrop && !holes.length && !outline.some(p => p.isArc)
        ? fractureFilledPoly(outline) : null;
      if (islands) stats.notes.push("KiCad 自交铜区按非零绕数拆分为 " + islands.length + " 个岛");
      const bases = zone.isTeardrop && rings.length
        ? rings.map(ring => [removeRetrace([...ring])])
        : islands?.map(part => [part.outer, ...part.holes]) ?? [[outline, ...holes]];
      // 固定铜形可能分成多个岛，包围框包含每个岛的外环。
      let minX = bases[0][0][0].xMm;
      let minY = bases[0][0][0].yMm;
      let maxX = minX;
      let maxY = minY;
      for (const [outer] of bases) for (const p of outer) {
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
        raw_geom_json: copperRules(zone, board.version, effectiveRules(zone, netId, layerId), orders.get(zone)),
        is_teardrop: zone.isTeardrop ? "1" : "0",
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
        // 首次导入即为有效的第 1 版边界。版本 0 表示未建立修订，不能作为有效填充依据。
        source_rev: "1",
        fill_state: rings.length ? "2" : "0",
        origin: "kicad",
      });
      addChildNode(edit, geomId, pourNode);
      for (const [island, contours] of bases.entries()) {
        const regionId = edit.nextId(
          "copper_pour_region",
          TableId.CopperPourRegion,
        );
        edit.table("copper_pour_region").add({
          id: regionId,
          seq_no: String(island),
          geometry_id: geomId,
        });
        addChildNode(edit, regionId, pourNode);
        // 外环与孔洞共享一个 BASE region，角色由顺序确定，不依赖 Y 翻转后的绕向。
        for (const [index, ring] of contours.entries()) {
          const contourId = edit.nextId(
            "copper_pour_contour",
            TableId.CopperPourContour,
          );
          edit.table("copper_pour_contour").add({
            id: contourId,
            region_id: regionId,
            contour_type: index === 0 ? "1" : "2",
            seq_no: String(index),
            is_closed: "1",
          });
          addChildNode(edit, contourId, pourNode);
          writeRingSegments(ctx, ring, contourId);
        }
      }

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
          // KiCad 源填充与同次写入的 BASE 对应，DRC 只读取匹配当前版本的铜岛。
          source_rev: "1",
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
