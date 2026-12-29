import type { CurveEdge, CurveSet } from "../../geometry/curveTypes";
import type { DatabaseSync } from "node:sqlite";
import { boardError, type Row } from "../../board/boardEdit";
import { conductorLayers, copperSpan, normalizeCopperLayerId } from "../../board/layerSpan";
import { isUnplacedOwned } from "../../board/objectViews";
import { copperStacks } from "./padStacks";
import { pinGeometry } from "../../board/pinGeometry";
import type { PadShapeInput } from "../../board/copper/padShape";
import { parseNetIdFromJson } from "../../board/trackGeometry";
import { readBoardAreas } from "./areaInput";
import { DesignRuleObjectType } from "../DesignRuleService";
import { createSpacingReads, nativeKeepoutGap, spacingResolver, thermalSpacingResolver } from "./gapRules";
import { graphicStrokes } from "./graphicStrokes";
import { readViaThermalOverrides, resolveThermalOverride, type ThermalKind, type ThermalRule } from "./thermalRules";

type GeometryRow = Record<string, unknown>;
export type TrackRow = {
  graphic?: boolean;
  divider?: boolean;
  pathGroup?: string;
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
  effective_layer: number;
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

/** TraceSegment Arc 的 cx/cy 是弧上中点；量化后三点共线时不再表示有效圆弧。 */
function validTrackArc(track: Omit<TrackRow, "net_id" | "raw_geom_json" | "effective_layer">): boolean {
  if (!(Number(track.radius_mm) > 0)) return false;
  const ax = Number(track.x1_mm), ay = Number(track.y1_mm);
  const bx = Number(track.x2_mm), by = Number(track.y2_mm);
  const mx = Number(track.cx_mm), my = Number(track.cy_mm);
  if (![ax, ay, bx, by, mx, my].every(Number.isSafeInteger)) return false;
  if (ax === bx && ay === by) return ax !== mx || ay !== my;
  return (BigInt(mx) - BigInt(ax)) * (BigInt(by) - BigInt(ay)) !==
    (BigInt(my) - BigInt(ay)) * (BigInt(bx) - BigInt(ax));
}


// 本批同层共用线段校验和网络解析。预取的其它层直到真正使用时才校验。
function resolveTracks(rows: TrackRow[]) {
  return rows.flatMap(({ net_id, raw_geom_json, effective_layer, ...track }) => {
    const kind = Number(track.segment_type), width = Number(track.width_dbu);
    // 图形弧使用圆心，半圆的端点和圆心允许共线。正宽零长线在组装时转为圆盘。
    if (!(width > 0) || (kind !== 1 && kind !== 2) ||
        (kind === 2 && !track.graphic && !validTrackArc(track))) return [];
    const global = Number(effective_layer) >= 5000 && Number(effective_layer) < 6000;
    const obstacleNet = global || track.divider ? 0 : ruleNet(ruleNet(net_id ?? 0) || parseNetIdFromJson(String(raw_geom_json ?? "")));
    let pathGroup: unknown;
    try { pathGroup = JSON.parse(raw_geom_json)?.path_group; } catch {}
    const group = typeof pathGroup === "string" ? pathGroup : "";
    const key = global ? `keepout:${effective_layer}:${group}` : group;
    return [{ track: !track.graphic && key ? { ...track, pathGroup: key } : track, obstacleNet, global }];
  });
}

/**
 * 从当前 SQLite 连接读取单铜区与走线间距。保留 BASE 的原始整数线段和紧凑环，
 * 供后续 TypeScript 几何算法解码；本阶段只装配异网走线。
 */
export function prepareCopperTrackInput(db: DatabaseSync, pourId: string, options: CopperInputOpts = {},
  tracksByLayer = new Map<number, TrackRow[]>(), reads?: ReturnType<typeof createSpacingReads>, targetIds?: string[],
  resolvedTracks = new Map<number, ReturnType<typeof resolveTracks>>()) {
  if (!/^[1-9]\d*$/.test(pourId)) throw boardError(400, "请输入有效的铜区 ID");
  const pour = db.prepare(`
    SELECT layer_id, CAST(net_id AS TEXT) AS net_id, raw_geom_json FROM copper_pour WHERE id = ?
  `).get(pourId);
  if (!pour) throw boardError(404, "铜区不存在");
  const layer = Number(pour.layer_id);
  if (!Number.isSafeInteger(layer) || layer < 0) throw boardError(409, "铜区所在层无效");
  const net = ruleNet(pour.net_id);
  const { geometry, base } = readBase(db, pourId);
  const spacing = options.avoid === false ? undefined : spacingResolver(db, net, layer, options.clearance, options.values, reads);

  if (options.avoid !== false && !tracksByLayer.has(layer)) {
    const layers = new Set([layer]);
    if (!tracksByLayer.size && targetIds && targetIds.length > 1) {
      for (let i = 0; i < targetIds.length; i += 500) {
        const ids = targetIds.slice(i, i + 500);
        const rows = db.prepare(`SELECT DISTINCT layer_id FROM copper_pour WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids);
        for (const row of rows) {
          const n = Number(row.layer_id);
          if (Number.isSafeInteger(n) && n >= 0) layers.add(n);
        }
      }
    }
    readTracks(db, [...layers], tracksByLayer);
  }
  if (options.avoid !== false && !resolvedTracks.has(layer))
    resolvedTracks.set(layer, resolveTracks(tracksByLayer.get(layer)!));
  const tracks = options.avoid === false ? [] : resolvedTracks.get(layer)!;
  const trackAnchors: (ReturnType<typeof resolveTracks>[number]["track"] &
    { pathGroup?: string; clearanceDbu: number; baseClearanceDbu: number })[] = [];
  // 间距只在当前铜区的同一走线网络内共用，不跨层、跨铜区借用附加间距。
  const gaps = new Map<number, ReturnType<NonNullable<typeof spacing>>>();
  let globalGap: number | undefined;
  const trackDisks: { id: string; x: number; y: number; diameter: number; netId: number;
    clearanceDbu: number; baseClearanceDbu: number }[] = [];
  const trackObstacles = tracks.flatMap(({ track, obstacleNet, global }) => {
    const fixed = track.divider ? 0 : global ? (globalGap ??= nativeKeepoutGap(db, net, layer, options.clearance, reads)) : undefined;
    let gap = fixed === undefined ? gaps.get(obstacleNet)
      : { ruleName: "keepout", clearanceDbu: fixed, baseClearanceDbu: fixed };
    if (!gap) {
      gap = spacing!(DesignRuleObjectType.eTrack, obstacleNet, `走线 ${track.id}`);
      gaps.set(obstacleNet, gap);
    }
    if (Number(track.segment_type) === 1 && track.x1_mm === track.x2_mm && track.y1_mm === track.y2_mm) {
      trackDisks.push({ id: track.id, x: Number(track.x1_mm), y: Number(track.y1_mm),
        diameter: 2 * Math.ceil(Number(track.width_dbu) / 2), netId: obstacleNet, ...gap });
      return [];
    }
    if (net > 0 && net === obstacleNet) {
      trackAnchors.push({ ...track, ...gap });
      return [];
    }
    return [{ ...track, netId: obstacleNet, ...gap }];
  });
  return {
    pourId, layer, netId: net, sourceRevision: Number(geometry.source_rev),
    rawOptions: String(pour.raw_geom_json ?? ""), base, trackObstacles, trackAnchors, trackDisks,
  };
}

// 在首次需要走线时合并本批目标层的对象树查询。按段 ID 顺序分组，空层也要缓存。
function readTracks(db: DatabaseSync, layers: number[], cache: Map<number, TrackRow[]>) {
  for (let i = 0; i < layers.length; i += 500) {
    const group = layers.slice(i, i + 500);
    const effective = "COALESCE(NULLIF(s.layer_id, -1), NULLIF(p.layer_id, -1))";
    const rows = db.prepare(`
      SELECT CAST(s.id AS TEXT) AS id, s.segment_type, s.x1_mm, s.y1_mm, s.x2_mm, s.y2_mm,
        s.cx_mm, s.cy_mm, s.radius_mm, s.clockwise, ${effective} AS effective_layer,
        COALESCE(NULLIF(s.width_mm, 0), p.width_mm) AS width_dbu,
        CAST(p.net_id AS TEXT) AS net_id, s.raw_geom_json
      FROM trace_segment AS s
      LEFT JOIN object_node AS n ON n.object_id = s.id
      LEFT JOIN object_node AS parent ON parent.id = n.parent_node_id
      LEFT JOIN trace_path AS p ON p.id = parent.object_id
      WHERE ${effective} IN (${group.map(() => "?").join(",")})
        OR ${effective} BETWEEN 5000 AND 5999
      ORDER BY s.id
    `).all(...group) as unknown as TrackRow[];
    for (const layer of group) cache.set(layer, []);
    for (const row of rows.concat(graphicStrokes(db, group))) {
      const layer = Number(row.effective_layer);
      if (layer >= 5000 && layer < 6000) {
        for (const target of group) cache.get(target)!.push(row);
      } else cache.get(layer)!.push(row);
    }
  }
}

/** 装配单区实心铺铜的板域和异网导体输入，保留原始线弧及投影后的焊盘参数（DBU）。 */
export type CopperInputOpts = {
  clearance?: number; connection?: "solid" | "none" | "thermal"; avoid?: boolean;
  thermal?: Record<ThermalKind, ThermalRule>;
  values?: Record<string, unknown>;
};

/** 同一重铺批次共享只读表快照，批次完成或数据库变更后不得复用。 */
export function createCopperInputCache(db: DatabaseSync, targetIds?: string[]) {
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
  let layers: ReturnType<typeof conductorLayers> | undefined;
  let pins: ReturnType<typeof pinGeometry> | undefined;
  let regularPins: ReturnType<typeof pinGeometry> | undefined;
  let pinDefs: Map<string, Row> | undefined;
  let viaRules: ReturnType<typeof readViaThermalOverrides> | undefined;
  let stacks: ReturnType<typeof copperStacks> | undefined;
  const getStacks = () => stacks ??= copperStacks(project, layers ??= conductorLayers(project));
  // 缓存仅在本批次冻结输入期间有效，避让和热连接规则仍逐铜区解析。
  const projections = new Map<string, ReturnType<ReturnType<typeof pinGeometry>["projectPin"]>>();
  return { project, projections, targetIds, spacingReads: createSpacingReads(db),
    areasByLayer: new Map<string, ReturnType<typeof readBoardAreas>>(),
    limitsByLayer: new Map<number, { copperOut: CurveSet; routeOut: CurveSet; routeIn: CurveSet }>(),
    fillBodies: new Map<string, CurveSet>(),
    padBodies: new WeakMap<PadShapeInput, { curves: CurveSet; sampledPad?: boolean }>(),
    trackEdges: new Map<string, CurveEdge>(),
    trackBodies: new Map<string, CurveSet>(), tracksByLayer: new Map<number, TrackRow[]>(),
    resolvedTracks: new Map<number, ReturnType<typeof resolveTracks>>(),
    layers: () => layers ??= conductorLayers(project),
    pins: () => pins ??= pinGeometry(getStacks().pinProject, { formalPadsOnly: true }),
    regularPins: () => regularPins ??= pinGeometry(getStacks().regularPinProject, { formalPadsOnly: true }),
    pinDefs: () => pinDefs ??= new Map(project.rows("symbol_pin_def").map(row => [row.id, row])),
    viaRules: () => viaRules ??= readViaThermalOverrides(db),
    stacks: getStacks };
}

export function prepareCopperInput(db: DatabaseSync, pourId: string, options: CopperInputOpts = {},
  cache = createCopperInputCache(db)) {
  const input = prepareCopperTrackInput(db, pourId, options, cache.tracksByLayer, cache.spacingReads, cache.targetIds, cache.resolvedTracks);
  const layer = String(input.layer);
  const { project } = cache;
  const copperLayers = cache.layers();
  const areaKey = `${input.layer}:${options.avoid !== false}`;
  const areas = cache.areasByLayer.get(areaKey) ?? readBoardAreas(db, input.layer, copperLayers, options.avoid);
  cache.areasByLayer.set(areaKey, areas);
  const pins = cache.pins();
  type Anchor = { id: string; netId: number; kind: ThermalKind; thermal: ThermalRule;
    clearanceDbu: number; baseClearanceDbu: number; pad: PadShapeInput };
  const padAnchors: Anchor[] = [];
  const viaAnchors: (Anchor & { x: number; y: number; diameterDbu: number })[] = [];
  const drillObstacles: { id: string; drill: PadShapeInput; clearanceDbu: number; baseClearanceDbu: number }[] = [];
  // 非镀通孔跨越全部导体层，不能依赖当前层是否有铜焊盘来决定是否避让。
  const mechanicalHoles: (PadShapeInput & { id: string; source: "pin" | "via" })[] = [];
  if (options.avoid === false)
    return { ...input, ...areas, mechanicalHoles, drillObstacles, padObstacles: [], viaObstacles: [], padAnchors, viaAnchors };
  const spacing = spacingResolver(db, input.netId, input.layer, options.clearance, options.values, cache.spacingReads);
  // 热连接独立读取同网矩阵，铜区普通间距和导入的 pad/zone 间隙均不能覆盖它。
  const thermalSpacing = thermalSpacingResolver(db, input.netId, input.layer);
  const foreign = (net: number) => input.netId <= 0 || input.netId !== net;
  const fallback: ThermalRule = {
    pattern: options.connection === "none" ? "none" : "full", min: 2, max: 4, width: 100000, oversize: 0,
  };
  const pinDefs = cache.pinDefs();
  const viaRules = cache.viaRules();
  const stacks = cache.stacks();
  type PadObstacle = Omit<Anchor, "thermal"> & { thermal?: ThermalRule; drill?: PadShapeInput;
    holeDbu: number; holeX: number; holeY: number };
  const padObstacles: PadObstacle[] = project.rows("component_pin").flatMap(pin => {
    if (isUnplacedOwned(pins.owners, pin.id)) return [];
    const netId = ruleNet(pin.net_id);
    let projected = cache.projections.get(pin.id);
    const stack = pinDefs.get(pin.symbol_pin_def_id)?.padstack_def_id || "";
    if (!projected) {
      projected = pins.projectPin(pin);
      // AntiPad 只提供电气兼容外形，不能为 NPTH 凭空生成铜盘。
      if (!projected.plated && stacks.pinFallbacks.has(stack)) projected = cache.regularPins().projectPin(pin);
      // 铺铜轮廓和热焊盘接口均以顺时针为正。只转换本轮私有投影一次，
      // 不修改世界坐标轮廓或自定义焊盘的局部点变换。
      for (const pad of projected.pads) {
        if (pad.shape !== "custom" && !pad.outline?.length && !pad.customPts?.length)
          pad.angle = -pad.worldAngle;
      }
      cache.projections.set(pin.id, projected);
    }
    // 所有钻孔都从显式栈子对象取形，圆/槽与铜盘中心和局部角相互独立。
    const npth = !projected.plated;
    const drill = stacks.drillAt(stack, pin.id, projected.holeX, projected.holeY,
      projected.isKicad ? projected.drillAngle : -projected.drillAngle);
    if (npth) {
      if (drill) mechanicalHoles.push({ ...drill, id: pin.id, source: "pin" });
      // 仅正式铜层图元参与电气避让。机械标记不排除铜盘，非镀孔不生成同网连接。
      if (!drill || !projected.hasFormalPads || !foreign(netId)) return [];
    }
    // 先收集通孔再按铜层筛选焊盘，避免内层没有 flash 时丢失机械孔。
    const pads = projected.pads.filter(pad => {
      if (normalizeCopperLayerId(pad.layer) !== layer) return false;
      if (!npth || !drill) return true;
      if (pad.syntheticPaste) return false;
      // 与孔同心且完全被钻掉的圆盘或同向槽盘没有剩余铜。偏心盘仍须独立避让。
      if (pad.x !== drill.x || pad.y !== drill.y || pad.outline?.length || pad.customPts?.length) return true;
      if (drill.shape === "circle" && pad.shape === "circle" && pad.w === pad.h) return pad.w > drill.w;
      return !(pad.shape === drill.shape && pad.w === drill.w && pad.h === drill.h &&
        (pad.angle - drill.angle) % 180 === 0);
    });
    if (!pads.length) {
      if (!npth && drill && (drill.shape !== "circle" || !projected.hasFormalPads) &&
          copperSpan(copperLayers, pin.layer_from_id, pin.layer_to_id).includes(layer)) {
        if (!projected.hasFormalPads && netId > 0)
          throw boardError(409, `无铜引脚 ${pin.id} 具有网络`);
        drillObstacles.push({ id: pin.id, drill, ...spacing(DesignRuleObjectType.eThroughPin, netId, "槽孔 " + pin.id) });
      }
      return [];
    }
    const kind: ThermalKind = pin.layer_from_id === pin.layer_to_id ? "smd" : "through";
    // 仅同网引脚解析单焊盘连接覆盖，异网铜始终走障碍物路径。
    const thermal = foreign(netId) ? undefined : resolveThermalOverride(
      pinDefs.get(pin.symbol_pin_def_id)?.raw_pin_obj, options.thermal?.[kind] ?? fallback, kind, true);
    const type = +pin.is_test_point ? DesignRuleObjectType.eTestPin :
      pin.layer_from_id === pin.layer_to_id ? DesignRuleObjectType.eSmdPin : DesignRuleObjectType.eThroughPin;
    if (thermal?.pattern === "full") {
      const { clearanceDbu, baseClearanceDbu } = spacing(type, netId, `焊盘 ${pin.id}`);
      padAnchors.push(...pads.map(pad => ({ id: pin.id, netId, kind, thermal, clearanceDbu, baseClearanceDbu, pad })));
      return [];
    }
    const rule = thermal && thermal.pattern !== "none" ? thermalSpacing(type, `焊盘 ${pin.id}`)
      : spacing(type, netId, `焊盘 ${pin.id}`);
    // 一个物理孔只提交一次；即使引脚有多个铜外形也不能重复提交孔障碍。
    if (!npth && drill && (!thermal || thermal.pattern === "none"))
      drillObstacles.push({ id: pin.id, drill, ...rule });
    const apronDrill = !npth && options.values?.source_kicad && projected.isKicad ? drill : undefined;
    return pads.map(pad => ({
      id: pin.id, netId, kind, pad, drill: apronDrill, holeDbu: npth || !drill ? 0 : Math.max(drill.w, drill.h),
      holeX: projected.holeX, holeY: projected.holeY, thermal, ...rule,
    }));
  });
  for (const { id, pad, net } of stacks.freePads(layer)) {
    const netId = ruleNet(net), kind = "smd" as const;
    const thermal = foreign(netId) ? undefined : options.thermal?.smd ?? fallback;
    const type = DesignRuleObjectType.eSmdPin;
    const gap = thermal && thermal.pattern !== "none" && thermal.pattern !== "full"
      ? thermalSpacing(type, "独立焊盘 " + id) : spacing(type, netId, "独立焊盘 " + id);
    if (thermal?.pattern === "full") padAnchors.push({ id, pad, kind, netId, thermal, ...gap });
    else padObstacles.push({ id, pad, kind, netId, thermal, ...gap, holeDbu: 0, holeX: pad.x, holeY: pad.y });
  }
  const viaObstacles = project.rows("via").flatMap(via => {
    if (!copperSpan(copperLayers, via.layer_from_id, via.layer_to_id).includes(layer)) return [];
    const { pad, drill, kind, hasCopper } = stacks.via(via, layer);
    if (+via.is_mechanical) {
      if (drill) mechanicalHoles.push({ ...drill, id: via.id, source: "via" });
      return [];
    }
    const netId = ruleNet(via.net_id);
    const type = kind === "smd" ? DesignRuleObjectType.eSmdPin : kind === "through" ? DesignRuleObjectType.eThroughPin :
      +via.is_blind_buried ? DesignRuleObjectType.eBBVia :
      +via.is_test_point ? DesignRuleObjectType.eTestVia :
        +via.ismicro ? DesignRuleObjectType.eMicroVia : DesignRuleObjectType.eThroughVia;
    if (!pad) {
      if (kind === "smd") return [];
      if (!drill || (!hasCopper && netId > 0)) throw boardError(409, `过孔 ${via.id} 缺少目标层焊盘尺寸或有效钻孔`);
      drillObstacles.push({ id: via.id, drill, ...spacing(type, netId, "钻孔 " + via.id) });
      return [];
    }
    const thermal = foreign(netId) ? undefined : resolveThermalOverride(
      viaRules.get(via.id), options.thermal?.[kind] ?? fallback, kind);
    const diameterDbu = Math.max(pad.w, pad.h);
    if (thermal?.pattern === "full") {
      viaAnchors.push({ id: via.id, netId, thermal, kind, pad,
        ...spacing(type, netId, `过孔 ${via.id}`),
        x: pad.x, y: pad.y, diameterDbu });
      return [];
    }
    const rule = thermal && thermal.pattern !== "none" ? thermalSpacing(type, `过孔 ${via.id}`)
      : spacing(type, netId, `过孔 ${via.id}`);
    const covered = drill && pad.shape === "circle" && drill.shape === "circle" &&
      pad.x === drill.x && pad.y === drill.y && pad.w >= drill.w;
    if (drill && !covered && (!thermal || thermal.pattern === "none"))
      drillObstacles.push({ id: via.id, drill, ...rule });
    return [{ id: via.id, netId, kind, pad, drill, x: pad.x, y: pad.y, diameterDbu,
      holeDbu: drill ? Math.max(drill.w, drill.h) : 0, thermal, ...rule }];
  });
  return { ...input, ...areas, mechanicalHoles, drillObstacles, padObstacles, viaObstacles, padAnchors, viaAnchors };
}
