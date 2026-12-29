import { ClipRegionBool } from "../../geometry/clipRegionBool";
import { CurveHits } from "../../geometry/curveHits";
import type { CurveRing } from "../../geometry/curveTypes";
import { assembleBaseRingsMm, splitCrossedBase } from "../fillRings";
import { parseSections } from "../../board/sections";
import { CurveMath } from "../../geometry/curveMath";
import { kicadUnionMm } from "../kicadClipperSync";
import { fractureFilledPoly } from "../fractureFilledPoly";
import { dbu, expandZoneLayers, LayerType, mapKicadLayer } from "../layers";
import { importedZoneRules } from "./importedZoneRules";
import { zonePolygons } from "./zonePolygons";
import type { KicadPt, KicadZone } from "../types";
import { writeNonCopperZone } from "./areas";
import { TableId, WriteCtx, addChildNode, addRootNode } from "./context";

/** 只投影空模板的制造铜表。已有数据绝不能通过改表头迁移。 */
export function manufacturingSections(template: string) {
  const sections = parseSections(template);
  // CPR1 用有符号圆弧扫角表示方向。各列的类型和默认值沿用模板字典。
  const schema = {
    copper_pour: "id owner_type obj_type shape_type figure_name geometry_type layer_id net_id is_locked is_highlighted min_x min_y max_x max_y is_teardrop",
    copper_pour_contour: "id region_id contour_type seq_no",
    copper_pour_segment: "id contour_id seq_no segment_type x1 y1 x2 y2 cx cy radius sweep_angle_deg extra_json",
  };
  for (const [name, fields] of Object.entries(schema)) {
    const table = sections.tables.get(name);
    if (!table || table.rows.length) throw new Error("Expected empty " + name);
    const specs = new Map(table.header.split("|").slice(1).map(spec => [spec.split(":")[0], spec]));
    const columns = fields.split(" ").map(field => {
      const spec = specs.get(field);
      if (!spec) throw new Error("Missing " + name + "." + field);
      return spec;
    });
    // 主表仅存版本、来源和显示属性，所有轮廓、热桥和孔都由正式段承载。
    if (name === "copper_pour") columns.push("properties_json:TEXT:''");
    table.header = ["begin:" + name, ...columns].join("|");
  }
  return sections;
}

/** 与 V5 CopperSourceKind、CopperFillMode 一致。只认填充模式，不认边界 hatch。 */
function manufacturingProperties(zone: KicadZone) {
  const source = zone.rules.source_kicad as { fill?: unknown[] } | undefined;
  const hatch = source?.fill?.some(v => Array.isArray(v) && v[0] === "mode" && v[1] === "hatch");
  return JSON.stringify({ version: 1, source_kind: zone.isTeardrop ? 3 : 2,
    fill_mode: hatch ? 2 : 1, priority: zone.rules.priority ?? 0 });
}

/** 去掉显式闭合终点。边界和填充均读完整个 pts，中途重访起点可能连接另一岛。 */
function closedPts(pts: KicadPt[]): KicadPt[] {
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
  }
  return out.length >= 3 ? out : [];
}

/** 只消除 DBU 网格中精确共线且折返的直线尖刺，不吸附近邻点或修补交叉边。 */
function removeRetrace(ring: KicadPt[]): KicadPt[] {
  if (ring.length <= 3) return ring;
  // 闭合边也可能折返。删除尖端后从前一个顶点重新检查受影响的两条边。
  let i = 0, checked = 0;
  while (ring.length > 3 && checked < ring.length) {
    const n = ring.length;
    const a = ring[(i + n - 1) % n], b = ring[i], c = ring[(i + 1) % n];
    const ux = dbu(b.xMm) - dbu(a.xMm), uy = dbu(b.yMm) - dbu(a.yMm);
    const vx = dbu(c.xMm) - dbu(b.xMm), vy = dbu(c.yMm) - dbu(b.yMm);
    // 弧参数挂在终点。A→B→A 折返消去后只删零长入边，保留下一条原生弧。
    const zeroLine = !b.isArc && ux === 0 && uy === 0;
    if (zeroLine || (!b.isArc && !c.isArc && ux * vx + uy * vy < 0 &&
        BigInt(ux) * BigInt(vy) === BigInt(uy) * BigInt(vx))) {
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

/** 原生曲边在 DBU 上做相交检查和方向判定。 */
function baseEdges(ring: KicadPt[]): CurveRing {
  const point = (p: KicadPt) => ({ x: dbu(p.xMm), y: dbu(p.yMm) });
  return ring.map((start, i) => {
    const end = ring[(i + 1) % ring.length];
    const a = point(start), b = point(end);
    // 有向面积计入圆弧与弦之间的面积。仅按端点判断会丢掉大弧的方向。
    return end.isArc ? { a, b, center: { x: dbu(end.cxMm!), y: dbu(end.cyMm!) },
      radius: dbu(end.radiusMm!), clockwise: end.clockwise } : { a, b };
  });
}

/** 简单含弧面保留正式弧段，外环逆时针、孔顺时针。 */
function orientBase(ring: KicadPt[], hole: boolean, edges: CurveRing): KicadPt[] {
  const area = new CurveMath().area(edges);
  if (area === 0 || (area < 0) === hole) return ring;
  // 原边的终点携带弧参数，反向后挂到原起点，闭合边与普通边处理相同。
  return ring.map((start, i) => {
    const end = ring[(i + 1) % ring.length];
    const { xMm, yMm } = start;
    return end.isArc ? { ...end, xMm, yMm, clockwise: !end.clockwise } : { xMm, yMm };
  }).reverse();
}

/** 非相邻边相交时无法直接保存为简单面。相邻边的公共端点属于合法接缝。 */
function crossedBase(rings: CurveRing[]): boolean {
  const math = new CurveMath(), hits = new CurveHits();
  const items = rings.flatMap(ring => ring.map((edge, i) => ({ edge, i, ring, box: math.box(edge) })));
  items.sort((a, b) => a.box.minX - b.box.minX);
  for (let i = 0; i < items.length; i++) {
    const a = items[i];
    for (let j = i + 1; j < items.length && items[j].box.minX <= a.box.maxX; j++) {
      const b = items[j], gap = Math.abs(a.i - b.i);
      if (a.ring === b.ring && (gap === 1 || gap === a.ring.length - 1)) continue;
      if (math.overlap(a.box, b.box) && hits.run(a.edge, b.edge).length) return true;
    }
  }
  return false;
}

/** 制造 BASE 同 V5 的 KicadNonzero。只处理源边界，不重组 ACTUAL 的热桥和岛。 */
function manufacturingBase(rings: KicadPt[][]): KicadPt[][][] {
  if (rings.some(r => r.some(p => p.isArc))) {
    const edges = rings.map(baseEdges);
    if (!crossedBase(edges)) return [rings.map((r, i) => orientBase(r, i > 0, edges[i]))];
    // EngRegion 按 GeomTol::curveTol 的 100 DBU 弦高离散非简单曲边。
    const [face] = new ClipRegionBool(100).contactPolygon([{ outer: edges[0], holes: edges.slice(1) }]);
    rings = [face.outer, ...face.holes].map(r => r.map(({ a }) => ({ xMm: a.x / 1e6, yMm: a.y / 1e6 })));
    const split = rings.length === 1 && splitCrossedBase(rings[0]);
    if (split) return split.map(part => [part.outer, ...part.holes]);
  }
  const path = (r: KicadPt[]) => r.map(p => ({ x: p.xMm, y: p.yMm }));
  const paths = kicadUnionMm(path(rings[0]), rings.slice(1).map(path));
  const parts = assembleBaseRingsMm(paths.map(r => r.map(p => ({ xMm: p.x, yMm: p.y }))));
  if (!parts?.length) throw new Error("KiCad BASE 非零绕数成面失败");
  return parts.map(part => [part.outer, ...part.holes]);
}

/** 末段只回到本环起点，不跨越相邻 polygon 的边界。 */
function writeRingSegments(
  ctx: WriteCtx,
  ring: KicadPt[],
  contourId: string,
  manufacturing: boolean,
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
      if (manufacturing) {
        // 先量化圆心与端点，再取有向夹角，避免圆心落在坐标轴上时丢失零值。
        const x = Number(row.x1) - Number(row.cx), y = Number(row.y1) - Number(row.cy);
        const u = Number(row.x2) - Number(row.cx), v = Number(row.y2) - Number(row.cy);
        const cross = BigInt(x) * BigInt(v) - BigInt(y) * BigInt(u);
        const dot = BigInt(x) * BigInt(u) + BigInt(y) * BigInt(v);
        let angle = Math.atan2(Number(cross), Number(dot)) * 180 / Math.PI;
        if (b.clockwise && angle > 0) angle -= 360;
        if (!b.clockwise && angle < 0) angle += 360;
        // 整圆须是专用单段。普通多段环中的零扫角不是可用的圆弧。
        if (!angle || Math.abs(angle) >= 360) throw new Error("Invalid copper arc sweep");
        row.sweep_angle_deg = String(angle);
      } else row.clockwise = b.clockwise ? "1" : "0";
    }
    ctx.edit.table("copper_pour_segment").add(row);
  }
}

/** 只写入铺铜服务支持的规则。KiCad 的 hatch 描边和 fill 参数不能当作 Lite 网格填充。 */
function copperRules(zone: KicadZone, version: number, effective: Record<string, unknown>, order?: number): string {
  if (zone.isTeardrop) return JSON.stringify({ source_copper: { kind: "teardrop" } });
  const { priority, min_thickness, source_kicad } = zone.rules;
  // min_thickness 使用原始毫米参数数组，由 CopperOptions 统一校验并换算为 DBU。
  // 高区 BASE 保留优先级占位；来源 ACTUAL 在准备阶段只提供已证明的重叠许可范围。
  // 连接规则在扫描阶段保留嵌套数字，复用既有按种类热连接合同，不在写出时猜测。
  // 保留文件版本和源表达式，重铺只读取宿主显式设置的 island_policy。
  const source = { ...(source_kicad as Record<string, unknown>), file_version: version };
  return JSON.stringify({ priority, min_thickness, source_kicad: source, ...effective,
    priority_geometry: "base", pour_order: order });
}

/** 仅编辑导入需要按网和焊盘类型解析后续重铺的参数。 */
function editorRules(ctx: WriteCtx) {
  const board = ctx.src;
  const effectiveRules = importedZoneRules(ctx);
  // UUID 降序与 KiCad HigherPriority 一致；用既有次序字段传入统一批次排序。
  const orders = new Map(board.zones.filter(zone => zone.uuid)
    .sort((a, b) => a.uuid! < b.uuid! ? 1 : a.uuid! > b.uuid! ? -1 : 0)
    .map((zone, order) => [zone, order]));
  return (zone: KicadZone, netId: number, layerId: number) =>
    copperRules(zone, board.version, effectiveRules(zone, netId, layerId), orders.get(zone));
}

/** 按目标铜层分别建立铜区，BASE 保存可编辑边界，ACTUAL 保存已有填充。 */
export function writeCopper(ctx: WriteCtx, purpose: "edit" | "gerber" = "edit"): void {
  const { src: board, edit, copper, nets, stats } = ctx;
  const rules = purpose === "edit" ? editorRules(ctx) : undefined;
  let pourWritten = 0;
  let zoneFound = 0;

  for (const zone of board.zones) {
    if (zone.isKeepout) continue;
    zoneFound++;
    const [outerPoints, ...holePoints] = zonePolygons(zone);
    const boundary = removeRetrace(closedPts(outerPoints));
    if (holePoints.length && !boundary.length)
      throw new Error("KiCad zone outer polygon has fewer than three points");
    const holes: KicadPt[][] = [];
    for (const points of holePoints) {
      const ring = removeRetrace(closedPts(points));
      if (ring.length) holes.push(ring);
      // 不足三点的纯直线孔精确为零面积；带弧的退化孔可能仍有面积。
      else if (points.some(point => point.isArc))
        throw new Error("KiCad zone curved hole has fewer than three points");
    }
    const outline = boundary;
    if (outline.length < 3) {
      // 缓存只描述实际铜，不能从某一个岛推测整块可编辑边界。
      if (zone.fills.length) throw new Error("KiCad 填充岛缺少显式源 BASE");
      stats.notes.push("跳过没有有效边界和缓存的空 zone");
      continue;
    }
    // 同一多层 zone 复用边界，各层缓存岛只归属其声明的层。
    const layers = expandZoneLayers(zone.layers.length ? zone.layers : [zone.layer], copper);
    // 两层板没有内层。仅声明内层集合的铜区不能回落到顶铜或底铜。
    if (!layers.length && copper === 2 && zone.layer.toLowerCase() === "*in.cu") continue;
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

    // 多层铜区只计算一次源 BASE，实际填充仍按层逐岛写入。
    let sourceBases = [[outline, ...holes]];
    if (purpose === "gerber") {
      sourceBases = manufacturingBase(sourceBases[0]);
    } else if (purpose === "edit" && !zone.isTeardrop && !holes.length && !outline.some(p => p.isArc)) {
      const parts = fractureFilledPoly(outline);
      if (parts) sourceBases = parts.map(part => [part.outer, ...part.holes]);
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
      // 制造导入的 BASE 始终使用源 polygon。泪滴身份由正式字段表达，
      // 不能让填充岛数量改变源边界。编辑导入仍为固定导体建立可编辑曲线。
      const bases = purpose === "edit" && zone.isTeardrop && rings.length
        ? rings.map(ring => [removeRetrace([...ring])])
        : sourceBases;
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
        // 编辑态的后续重铺规则和旧版尺寸只属于编辑模板。
        ...(rules ? {
          is_filled: "1", width_mm: String(dbu(maxX - minX)), height_mm: String(dbu(maxY - minY)),
          raw_geom_json: rules(zone, netId, layerId), zone_row_id: "", island_index: "0",
        } : { properties_json: manufacturingProperties(zone) }),
        is_teardrop: zone.isTeardrop ? "1" : "0",
        net_id: netId > 0 ? String(netId) : "",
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
            ...(rules ? { is_closed: "1" } : {}),
          });
          addChildNode(edit, contourId, pourNode);
          writeRingSegments(ctx, ring, contourId, !rules);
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
          ...(rules ? { is_closed: "1" } : {}),
        });
        addChildNode(edit, fContourId, pourNode);
        writeRingSegments(ctx, ring, fContourId, !rules);
      }
      pourWritten++;
    }
  }

  stats.pourWritten = pourWritten;
  stats.notes.push(`源 zone ${zoneFound}，主铜区 ${pourWritten}；BASE 与缓存分离`);
}
