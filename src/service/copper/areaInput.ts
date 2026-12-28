import type { DatabaseSync } from "node:sqlite";
import { boardError } from "../../board/boardEdit";
import { expandZoneLayers, LayerType, mapKicadLayer } from "../../kicad/layers";

/** 保留区域孔和层作用域；普通铜与热桥路由用途独立读取，不从 BASE 推断路由许可。 */
export function readBoardAreas(db: DatabaseSync, layer: number, copperLayers: string[]) {
  const areas = db.prepare(`
    SELECT CAST(id AS TEXT) AS id, layer_id, usage_raw, raw_geom_json FROM area_figure
    WHERE layer_id IN (?, ?) OR layer_id BETWEEN ? AND ?
      OR (layer_id = ? AND raw_geom_json LIKE '%"source_copper"%') ORDER BY id
  `).all(LayerType.Outline, LayerType.RouteKeepin, LayerType.Keepout1, LayerType.Keepout1 + 999, layer);
  const contours = db.prepare(`
    SELECT CAST(id AS TEXT) AS id, contour_type FROM area_figure_contour
    WHERE area_figure_id = ? ORDER BY seq_no, id
  `);
  const segments = db.prepare(`
    SELECT segment_type, x1, y1, x2, y2, cx, cy, radius, clockwise
    FROM area_figure_segment WHERE contour_id = ? ORDER BY seq_no, id
  `);
  const read = (id: string, preserveShortEdges = false) => {
    const rings = contours.all(id).map(contour => ({
      role: Number(contour.contour_type), segments: segments.all(String(contour.id)), preserveShortEdges,
    }));
    if (!rings.some(ring => ring.role === 1) ||
        rings.some(ring => !ring.segments.length || (ring.role !== 1 && ring.role !== 2)))
      throw boardError(409, `铺铜区域 ${id} 缺少完整轮廓`);
    return { id, rings };
  };
  const boardOutlines = [];
  const fixedFills: (ReturnType<typeof read> & { netId: number })[] = [];
  const keepouts = [];
  const routeOut = [];
  const routeIn = [];
  for (const area of areas) {
    const id = String(area.id);
    if (Number(area.layer_id) === layer) {
      let meta;
      try { meta = JSON.parse(String(area.raw_geom_json)); }
      catch { throw boardError(409, `固定铜块 ${id} 的来源无效`); }
      if (meta?.source_copper?.format !== "altium" || meta.source_copper.kind !== "fill") continue;
      if (!Number.isSafeInteger(meta.netId) || meta.netId < 0)
        throw boardError(409, `固定铜块 ${id} 的网络 ID 无效`);
      fixedFills.push({ ...read(id), netId: meta.netId });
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
    const route = legacy || uses.get("tracks") === "not_allowed";
    if (!copper && !route) continue;
    const geometry = read(id, copper && !route);
    if (copper) keepouts.push(geometry);
    if (route) routeOut.push(geometry);
  }
  return { boardOutlines, keepouts, routeOut, routeIn, fixedFills };
}

