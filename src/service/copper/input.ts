import type { DatabaseSync } from "node:sqlite";
import { boardError, dbu, type Row } from "../../board/boardEdit";
import { conductorLayers, copperSpan, normalizeCopperLayerId } from "../../board/layerSpan";
import { isUnplacedOwned, viaDrillDiameters, viaPadDiametersByLayer } from "../../board/objectViews";
import { pinGeometry } from "../../board/pinGeometry";
import { parseNetIdFromJson } from "../../board/trackGeometry";
import { LayerType, mapKicadLayer } from "../../kicad/layers";
import { ConstraintsService } from "../ConstraintsService";
import { DesignRuleObjectType, DesignRuleService } from "../DesignRuleService";
import { ObjectRuleService } from "../ObjectRuleService";

type GeometryRow = Record<string, unknown>;
type TrackRow = {
  id: string;
  segment_type: number;
  x1_mm: number;
  y1_mm: number;
  x2_mm: number;
  y2_mm: number;
  cx_mm: number;
  cy_mm: number;
  radius_mm: number;
  clockwise: number;
  width_dbu: number | null;
  net_id: string | null;
  raw_geom_json: string;
};
type CopperContour = {
  role: number;
  ringData: Uint8Array | string | null;
  segments: GeometryRow[];
};

function readBase(db: DatabaseSync, pourId: string) {
  const geometry = db.prepare(`
    SELECT CAST(id AS TEXT) AS id, source_rev FROM copper_pour_geometry
    WHERE pour_id = ? AND geom_role = 'BASE'
  `).get(pourId);
  if (!geometry) throw boardError(409, "铜区缺少 BASE 几何");

  const regions = db.prepare(`
    SELECT CAST(id AS TEXT) AS id FROM copper_pour_region
    WHERE geometry_id = ? ORDER BY seq_no, id
  `).all(String(geometry.id));
  const hasRingData = db.prepare("PRAGMA table_info(copper_pour_contour)").all()
    .some(column => column.name === "ring_data");
  const contours = db.prepare(`
    SELECT CAST(id AS TEXT) AS id, contour_type, ${hasRingData ? "ring_data" : "NULL AS ring_data"} FROM copper_pour_contour
    WHERE region_id = ? ORDER BY seq_no, id
  `);
  const segments = db.prepare(`
    SELECT * FROM copper_pour_segment WHERE contour_id = ? ORDER BY seq_no, id
  `);
  const base = regions.map((region) => contours.all(String(region.id)).map((contour): CopperContour => ({
    role: Number(contour.contour_type),
    ringData: contour.ring_data as CopperContour["ringData"],
    segments: segments.all(String(contour.id)),
  })));
  if (!base.length || base.some((region) =>
    region.filter((contour) => contour.role === 1).length !== 1 ||
    region.some((contour) => !contour.segments.length && contour.ringData == null)))
    throw boardError(409, "铜区 BASE 缺少完整的轮廓记录");
  return { geometry, base };
}

function ruleNet(value: unknown): number {
  const id = Number(value);
  if (!Number.isSafeInteger(id)) throw boardError(409, "铺铜对象的网络 ID 无效");
  return Math.max(0, id);
}

export function spacingResolver(db: DatabaseSync, net: number, layer: number, override?: number) {
  const rules = new ObjectRuleService({
    db, constraintsService: new ConstraintsService(db), designRuleService: new DesignRuleService(db),
  });
  return (objectType: number, obstacleNet: number, label: string) => {
    if (override != null) return { ruleName: "explicit", clearanceDbu: override };
    // 无网对象之间使用异网规则，避免触发相同网络 ID 的分支。
    const spacing = rules.getRuleSpaceOfConductors(
      DesignRuleObjectType.eCopper, net, layer,
      objectType, obstacleNet || (net === 0 ? -1 : 0), layer, db,
    );
    if (!Number.isFinite(spacing.space) || spacing.space < 0)
      throw boardError(409, `${label} 缺少适用的铜区间距规则`);
    return { ruleName: spacing.ruleName, clearanceDbu: dbu(spacing.space) };
  };
}

function readBoardAreas(db: DatabaseSync, layer: number, copperLayers: string[]) {
  const areas = db.prepare(`
    SELECT CAST(id AS TEXT) AS id, layer_id, usage_raw, raw_geom_json FROM area_figure
    WHERE layer_id = ? OR layer_id BETWEEN ? AND ? ORDER BY id
  `).all(LayerType.Outline, LayerType.Keepout1, LayerType.Keepout1 + 999);
  const contours = db.prepare(`
    SELECT CAST(id AS TEXT) AS id, contour_type FROM area_figure_contour
    WHERE area_figure_id = ? ORDER BY seq_no, id
  `);
  const segments = db.prepare(`
    SELECT segment_type, x1, y1, x2, y2, cx, cy, radius, clockwise
    FROM area_figure_segment WHERE contour_id = ? ORDER BY seq_no, id
  `);
  const read = (id: string) => {
    const rings = contours.all(id).map(contour => ({
      role: Number(contour.contour_type), segments: segments.all(String(contour.id)),
    }));
    if (!rings.some(ring => ring.role === 1) ||
        rings.some(ring => !ring.segments.length || (ring.role !== 1 && ring.role !== 2)))
      throw boardError(409, `铺铜区域 ${id} 缺少完整轮廓`);
    return { id, rings };
  };
  const boardOutlines = [];
  const keepouts = [];
  for (const area of areas) {
    const id = String(area.id);
    if (Number(area.layer_id) === LayerType.Outline) {
      boardOutlines.push(read(id));
      continue;
    }
    const layers = String(area.usage_raw ?? "").split(",").map(value => value.trim()).filter(Boolean);
    if (layers.length && !layers.some(name => name.toLowerCase() === "*.cu" ||
        mapKicadLayer(name, copperLayers.length) === layer)) continue;
    let rules: unknown;
    try {
      rules = JSON.parse(String(area.raw_geom_json || "{}"))?.keepoutRules;
    } catch {
      throw boardError(409, `禁铺区 ${id} 的用途规则无效`);
    }
    // KiCad 区域可以只禁止走线、过孔等对象，按 copperpour 子规则判断。
    if (typeof rules === "string" && rules !== "" &&
        !/(?:^|;)copperpour=not_allowed(?:;|$)/i.test(rules)) continue;
    keepouts.push(read(id));
  }
  return { boardOutlines, keepouts };
}

/**
 * 从当前 SQLite 连接读取单铜区与走线间距。保留 BASE 的原始整数线段和紧凑环，
 * 供后续 TypeScript 几何算法解码；本阶段只装配异网走线。
 */
export function prepareCopperTrackInput(db: DatabaseSync, pourId: string, options: CopperInputOpts = {}) {
  if (!/^[1-9]\d*$/.test(pourId)) throw boardError(400, "请输入有效的铜区 ID");
  const pour = db.prepare(`
    SELECT layer_id, CAST(net_id AS TEXT) AS net_id, raw_geom_json FROM copper_pour WHERE id = ?
  `).get(pourId);
  if (!pour) throw boardError(404, "铜区不存在");
  const layer = Number(pour.layer_id);
  if (!Number.isSafeInteger(layer) || layer < 0) throw boardError(409, "铜区所在层无效");
  const net = ruleNet(pour.net_id);
  const { geometry, base } = readBase(db, pourId);
  const spacing = spacingResolver(db, net, layer, options.clearance);

  const tracks = options.avoid === false ? [] : db.prepare(`
    SELECT CAST(s.id AS TEXT) AS id, s.segment_type, s.x1_mm, s.y1_mm, s.x2_mm, s.y2_mm,
      s.cx_mm, s.cy_mm, s.radius_mm, s.clockwise,
      COALESCE(NULLIF(s.width_mm, 0), p.width_mm) AS width_dbu,
      CAST(p.net_id AS TEXT) AS net_id, s.raw_geom_json
    FROM trace_segment AS s
    LEFT JOIN object_node AS n ON n.object_id = s.id
    LEFT JOIN object_node AS parent ON parent.id = n.parent_node_id
    LEFT JOIN trace_path AS p ON p.id = parent.object_id
    WHERE COALESCE(NULLIF(s.layer_id, -1), NULLIF(p.layer_id, -1)) = ?
    ORDER BY s.id
  `).all(layer) as TrackRow[];
  const trackObstacles = tracks.flatMap(({ net_id, raw_geom_json, ...track }) => {
    const obstacleNet = ruleNet(ruleNet(net_id ?? 0) || parseNetIdFromJson(String(raw_geom_json ?? "")));
    if (net > 0 && net === obstacleNet) return [];
    if (Number(track.width_dbu) <= 0) throw boardError(409, `走线 ${track.id} 缺少有效线宽`);
    return [{ ...track, netId: obstacleNet, ...spacing(DesignRuleObjectType.eTrack, obstacleNet, `走线 ${track.id}`) }];
  });
  return {
    pourId, layer, netId: net, sourceRevision: Number(geometry.source_rev),
    rawOptions: String(pour.raw_geom_json ?? ""), base, trackObstacles,
  };
}

/** 装配单区实心铺铜的板域和异网导体输入，保留原始线弧及投影后的焊盘参数（DBU）。 */
export type CopperInputOpts = { clearance?: number; connection?: "solid" | "none"; avoid?: boolean };

export function prepareCopperInput(db: DatabaseSync, pourId: string, options: CopperInputOpts = {}) {
  const input = prepareCopperTrackInput(db, pourId, options);
  const layer = String(input.layer);
  const tables = new Map<string, Row[]>();
  // 草稿只装载交换文件中存在的表；缺失的空表与 ProjectTables.rows 一样返回空数组。
  const present = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()
    .map(row => String(row.name)));
  const project = {
    rows(name: string): Row[] {
      let rows = tables.get(name);
      if (!rows) {
        if (!present.has(name)) {
          tables.set(name, []);
          return [];
        }
        const stmt = db.prepare(`SELECT * FROM "${name}"`);
        stmt.setReadBigInts(true);
        rows = stmt.all().map(row => Object.fromEntries(
          Object.entries(row).map(([key, value]) => [key, value == null ? "" : String(value)]),
        ));
        tables.set(name, rows);
      }
      return rows;
    },
  };
  const copperLayers = conductorLayers(project);
  const areas = readBoardAreas(db, input.layer, copperLayers);
  if (options.avoid === false) return { ...input, ...areas, keepouts: [], padObstacles: [], viaObstacles: [] };
  const spacing = spacingResolver(db, input.netId, input.layer, options.clearance);
  const foreign = (net: number) => options.connection === "none" || input.netId <= 0 || input.netId !== net;
  const pins = pinGeometry(project);
  const padObstacles = project.rows("component_pin").flatMap(pin => {
    if (+pin.is_mechanical || isUnplacedOwned(pins.owners, pin.id)) return [];
    const netId = ruleNet(pin.net_id);
    if (!foreign(netId)) return [];
    const projected = pins.projectPin(pin);
    const pads = projected.pads.filter(pad => normalizeCopperLayerId(pad.layer) === layer);
    if (!pads.length) return [];
    const type = +pin.is_test_point ? DesignRuleObjectType.eTestPin :
      pin.layer_from_id === pin.layer_to_id ? DesignRuleObjectType.eSmdPin : DesignRuleObjectType.eThroughPin;
    const rule = spacing(type, netId, `焊盘 ${pin.id}`);
    return pads.map(pad => ({
      id: pin.id, netId, pad, holeDbu: projected.hole,
      holeX: projected.holeX, holeY: projected.holeY, ...rule,
    }));
  });
  const viaDiameters = viaPadDiametersByLayer(project);
  const drills = viaDrillDiameters(project);
  const viaObstacles = project.rows("via").flatMap(via => {
    if (+via.is_mechanical || !copperSpan(copperLayers, via.layer_from_id, via.layer_to_id).includes(layer)) return [];
    const netId = ruleNet(via.net_id);
    if (!foreign(netId)) return [];
    const diameterDbu = viaDiameters.get(via.padstackdef_id)?.get(layer);
    if (!diameterDbu) throw boardError(409, `过孔 ${via.id} 缺少目标层焊盘尺寸`);
    const type = +via.is_blind_buried ? DesignRuleObjectType.eBBVia :
      +via.is_test_point ? DesignRuleObjectType.eTestVia :
        +via.ismicro ? DesignRuleObjectType.eMicroVia : DesignRuleObjectType.eThroughVia;
    return [{
      id: via.id, netId, x: Number(via.x_mm), y: Number(via.y_mm), diameterDbu,
      holeDbu: dbu(drills.get(via.padstackdef_id) ?? 0), ...spacing(type, netId, `过孔 ${via.id}`),
    }];
  });
  return { ...input, ...areas, padObstacles, viaObstacles };
}
