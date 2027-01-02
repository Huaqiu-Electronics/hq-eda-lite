import type { DatabaseSync } from "node:sqlite";
import { boardError } from "../../board/boardEdit";
import { expandZoneLayers, LayerType, mapKicadLayer } from "../../kicad/layers";
import { engineeringRound } from "../../geometry/engineeringPrecision";

/** 保留区域孔和层作用域；普通铜与热桥路由用途独立读取，不从 BASE 推断路由许可。 */
export function readBoardAreas(db: DatabaseSync, layer: number, copperLayers: string[], avoid = true) {
  // 正式图形父对象给出网络及实际作用层。固定 Fill 与禁铺区共用面积段，不读取几何载荷。
  const owned = db.prepare(`
    SELECT CAST(a.id AS TEXT) AS id, a.layer_id, g.net_name, c.id AS net_id
    FROM graphic_object g JOIN object_node p ON p.object_id=g.id
    JOIN object_node n ON n.parent_node_id=p.id JOIN area_figure a ON a.id=n.object_id
    LEFT JOIN constraint_net c ON c.netname=g.net_name AND g.net_name <> ''
    WHERE g.layer_id=? AND a.layer_id IN (?, ?) AND COALESCE(a.figure_type,0)=0 AND a.is_filled=1
  `).all(layer, layer, LayerType.Keepout1);
  const areas = db.prepare(`
    SELECT CAST(id AS TEXT) AS id, layer_id, usage_raw, raw_geom_json, figure_type, geometry_type, is_filled,
      origin_x_mm, origin_y_mm, width_mm, height_mm, diameter_mm, rotation_deg FROM area_figure
    WHERE layer_id IN (?, ?) OR layer_id BETWEEN ? AND ?
      OR raw_geom_json LIKE '%"keepoutRect"%'
    ORDER BY id
  `).all(LayerType.Outline, LayerType.RouteKeepin, LayerType.Keepout1, LayerType.Keepout1 + 999);
  const contours = db.prepare(`
    SELECT CAST(id AS TEXT) AS id, contour_type FROM area_figure_contour
    WHERE area_figure_id = ? ORDER BY seq_no, id
  `);
  const segments = db.prepare(`
    SELECT segment_type, x1, y1, x2, y2, cx, cy, radius, clockwise
    FROM area_figure_segment WHERE contour_id = ? ORDER BY seq_no, id
  `);
  const read = (id: string, preserveShortEdges = false, allowMissing = false) => {
    const rings = contours.all(id).map(contour => ({
      area: true, role: Number(contour.contour_type), segments: segments.all(String(contour.id)), preserveShortEdges,
    }));
    if (allowMissing && !rings.length) return { id, rings };
    if (!rings.some(ring => ring.role === 1) ||
        rings.some(ring => !ring.segments.length || (ring.role !== 1 && ring.role !== 2)))
      throw boardError(409, `铺铜区域 ${id} 缺少完整轮廓`);
    return { id, rings };
  };
  const boardOutlines = [];
  const fixedFills: (ReturnType<typeof read> & { netId: number })[] = [];
  const keepouts = [];
  const nativeKeepouts = [];
  const routeOut = [];
  const routeIn = [];
  const exclusions = new Set<string>();
  for (const owner of owned) {
    const id = String(owner.id);
    if (Number(owner.layer_id) === LayerType.Keepout1) {
      exclusions.add(id);
      continue;
    }
    if (owner.net_name && owner.net_id == null) throw boardError(409, `固定铜块 ${id} 的网络不存在`);
    fixedFills.push({ ...read(id), netId: Number(owner.net_id ?? 0) });
  }
  let placedAreas: Set<string> | undefined;
  for (const area of areas) {
    const id = String(area.id);
    let meta: Record<string, unknown> | undefined;
    if (String(area.raw_geom_json).includes('"keepoutRect"')) {
      try { meta = JSON.parse(String(area.raw_geom_json)); }
      catch { throw boardError(409, `禁铺区 ${id} 的原生矩形规则无效`); }
    }
    if (meta && Object.hasOwn(meta, "keepoutRect")) {
      // V5 只将正式数字层上的 Copper 位送入重铺障碍，不回退成旧禁布或热桥路由规则。
      const rule = meta.keepoutRect as { version?: unknown; layer?: unknown; copper?: unknown } | null;
      if (!avoid || ![2, 5].includes(Number(area.figure_type)) || rule?.version !== 1 ||
          rule.layer !== layer || layer < 0 || layer > 999 || rule.copper !== true) continue;
      if (Number(area.figure_type) === 5) {
        // 封装局部图形只能来自已放置器件子树，或作为独立板级根存在。
        placedAreas ??= new Set(db.prepare(`WITH RECURSIVE placed(id, object_id) AS (
          SELECT n.id, n.object_id FROM object_node n JOIN component_instance c
            ON c.id=n.object_id AND c.placed_flag=1
          UNION
          SELECT n.id, n.object_id FROM object_node n JOIN placed p ON n.parent_node_id=p.id
        )
        SELECT CAST(a.id AS TEXT) AS id FROM area_figure a JOIN placed p ON p.object_id=a.id WHERE a.figure_type=5
        UNION
        SELECT CAST(a.id AS TEXT) FROM area_figure a JOIN object_node n ON n.object_id=a.id
          WHERE a.figure_type=5 AND COALESCE(n.parent_node_id,0)=0`).all().map(row => String(row.id)));
        if (!placedAreas.has(id)) continue;
      }
      const x = Number(area.origin_x_mm), y = Number(area.origin_y_mm);
      const geometry = Number(area.geometry_type) === 2 ? { id, rings: [] as ReturnType<typeof read>["rings"] } : read(id, false, true);
      if (!geometry.rings.length) {
        const radius = Math.trunc(Number(area.diameter_mm) / 2);
        const w = Math.trunc(Number(area.width_mm) / 2), h = Math.trunc(Number(area.height_mm) / 2);
        if (Number(area.geometry_type) === 2 && radius > 0) geometry.rings.push({ area: true, role: 1, preserveShortEdges: false, segments: [
          { segment_type: 2, x1: x + radius, y1: y, x2: x - radius, y2: y, cx: x, cy: y, radius, clockwise: 0 },
          { segment_type: 2, x1: x - radius, y1: y, x2: x + radius, y2: y, cx: x, cy: y, radius, clockwise: 0 },
        ] });
        else if (Number(area.geometry_type) !== 2 && w > 0 && h > 0) {
          const corners = [[x - w, y - h], [x + w, y - h], [x + w, y + h], [x - w, y + h]];
          geometry.rings.push({ area: true, role: 1, preserveShortEdges: false, segments: corners.map(([x1, y1], i) => {
            const [x2, y2] = corners[(i + 1) % corners.length];
            return { segment_type: 1, x1, y1, x2, y2 };
          }) });
        } else throw boardError(409, `原生禁铺区 ${id} 缺少有效轮廓`);
      } else if (Number(area.figure_type) === 5) {
        // 只有封装局部段需要刚性变换；板级 Keepout 段早已是世界坐标。
        const angle = Number(area.rotation_deg) * Math.PI / 180, c = Math.cos(angle), s = Math.sin(angle);
        const world = (px: unknown, py: unknown) => [x + engineeringRound(Number(px) * c - Number(py) * s),
          y + engineeringRound(Number(px) * s + Number(py) * c)];
        for (const ring of geometry.rings) ring.segments = ring.segments.map(segment => {
          const [x1, y1] = world(segment.x1, segment.y1), [x2, y2] = world(segment.x2, segment.y2);
          const [cx, cy] = Number(segment.segment_type) === 2 ? world(segment.cx, segment.cy) : [0, 0];
          return { ...segment, x1, y1, x2, y2, cx, cy };
        });
      }
      nativeKeepouts.push(geometry);
      continue;
    }
    if (Number(area.layer_id) === LayerType.Outline) {
      boardOutlines.push(read(id));
      continue;
    }
    // Route Keepin 是跨导体层的专用区域；usage_raw 不按 KiCad 层名解释。
    // 坐标与其它非封装区域一样已在板坐标系中，不再叠加 origin/rotation。
    if (Number(area.layer_id) === LayerType.RouteKeepin) {
      routeIn.push(read(id));
      continue;
    }
    const layers = String(area.usage_raw ?? "").split(",").map(value => value.trim()).filter(Boolean);
    const concreteLayers = expandZoneLayers(layers, copperLayers.length);
    if (layers.length && !concreteLayers.some(name =>
        mapKicadLayer(name, copperLayers.length) === layer)) continue;
    // 禁铺层上的普通实心面只裁铺铜。图形父对象或直接声明的物理铜层限定作用域。
    // 禁走线区域的 figure_type 为 2。旧工程的显式分项许可仍交给下方解析。
    const scopedFill = Number(area.layer_id) === LayerType.Keepout1 && Number(area.figure_type) === 0 &&
      Number(area.is_filled) === 1 && layers.length === 1 &&
      mapKicadLayer(layers[0]!, copperLayers.length) === layer;
    if (exclusions.has(id)) {
      keepouts.push(read(id, true));
      continue;
    }
    let rules: unknown;
    try {
      rules = JSON.parse(String(area.raw_geom_json || "{}"))?.keepoutRules;
    } catch {
      throw boardError(409, `禁铺区 ${id} 的用途规则无效`);
    }
    // 两种用途分别解释；显式仅禁过孔的区域不能误裁铜或热桥。
    const legacy = rules == null || rules === "";
    if (rules != null && typeof rules !== "string") throw boardError(409, `禁铺区 ${id} 的用途规则无效`);
    const uses = new Map<string, string>();
    if (!legacy) for (const token of String(rules).split(";")) {
      const pair = /^\s*([a-z_]+)\s*=\s*(allowed|not_allowed)\s*$/i.exec(token);
      if (!pair || uses.has(pair[1].toLowerCase())) throw boardError(409, `禁铺区 ${id} 的用途规则无效`);
      uses.set(pair[1].toLowerCase(), pair[2].toLowerCase());
    }
    const copper = legacy || uses.get("copperpour") === "not_allowed";
    const route = legacy ? !scopedFill : uses.get("tracks") === "not_allowed";
    if (!copper && !route) continue;
    const geometry = read(id, copper && !route);
    if (copper) keepouts.push(geometry);
    if (route) routeOut.push(geometry);
  }
  return { boardOutlines, keepouts, nativeKeepouts, routeOut, routeIn, fixedFills };
}

