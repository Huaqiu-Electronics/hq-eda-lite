import { TableId } from "../kicad/write/ids";
import { BoardEdit, Row, boardError } from "./boardEdit";
import {
  createBoardClearanceResolver,
  DEFAULT_CLEARANCE_MM,
  pinRuleObjectType,
  RuleObjectType,
  viaRuleObjectType,
} from "./boardRules";
import { conductorLayers, copperSpan } from "./layerSpan";
import { isUnplacedOwned } from "./objectViews";
import { pinGeometry } from "./pinGeometry";
import { trackPourClearance } from "./trackPourClearance";
import {
  Point, distPointToPad, distPointToSegment, distPointToTraceSegment,
  distSegmentToAabb, distSegmentToPad, distSegmentToTraceSegment, ends, parseNetIdFromJson,
} from "./trackGeometry";

export const DEFAULT_TRACK_CLEARANCE_MM = DEFAULT_CLEARANCE_MM;

/** 空间索引只排除无关对象，尚未提交到索引的脏行仍需参与精检。 */
export function spatialCandidates(
  board: BoardEdit,
  tableName: string,
  hitIds?: ReadonlySet<string>,
): Row[] {
  if (!hitIds) return board.rows(tableName);
  if (!board.hasTable(tableName)) return [];
  const dirty = board.spatialDirtyIds(tableName);
  if (!hitIds.size && !dirty.size) return [];
  const table = board.table(tableName);
  const seen = new Set<string>();
  const out: Row[] = [];
  for (const id of hitIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    for (const row of table.lookup("id", id)) out.push(row);
  }
  for (const id of dirty) {
    if (seen.has(id)) continue;
    seen.add(id);
    for (const row of table.lookup("id", id)) out.push(row);
  }
  return out;
}

/** 未分网或悬空网络 ID 之间不能套用同网接触豁免。 */
export function createDefinedNetHelper(board: BoardEdit) {
  const definedNets = new Set(
    board
      .rows("constraint_net")
      .map((r) => String(r.id || "").trim())
      .filter((id) => id && id !== "0"),
  );
  const isKnownNet = (id: string) =>
    Boolean(id && id !== "0" && definedNets.has(id));
  const isSameKnownNet = (a: string, b: string) =>
    isKnownNet(a) && isKnownNet(b) && a === b;
  return { definedNets, isKnownNet, isSameKnownNet };
}

/** 从对象树还原线段所属走线，优先沿用父路径的网络身份。 */
export function buildTraceParentLookup(board: Pick<BoardEdit, "rows">) {
  const nodes = board.rows("object_node");
  const objByNode = new Map(nodes.map((n) => [n.id, n.object_id]));
  const parentObjOf = new Map(
    nodes.map((n) => [n.object_id, objByNode.get(n.parent_node_id)]),
  );
  const routesById = new Map(board.rows("trace_path").map((r) => [r.id, r]));
  return { parentObjOf, routesById };
}

/** 走线新增、滑动与推挤复用同一份规则。每次几何改变后重新索引路径和焊盘。 */
export function copperClearance(
  board: BoardEdit,
  gap: number | undefined,
  radiusLookup: { layerRadius(via: Row, layer: string): number },
  rules = createBoardClearanceResolver(board, gap),
) {
  const copper = conductorLayers(board);
  const pins = pinGeometry(board);
  const { isSameKnownNet } = createDefinedNetHelper(board);
  const { parentObjOf, routesById } = buildTraceParentLookup(board);
  // 正式铜岛可能带孔或彼此分离。仅在包围盒命中时展开对应 ACTUAL。
  const trackClearsPour = trackPourClearance(board);

  function canPlaceVia(via: Row, p: Point): boolean {
    const layers = copperSpan(copper, via.layer_from_id, via.layer_to_id);
    const spanLayers = new Set(layers);
    const viaNet = String(via.net_id || "").trim();
    const viaType = viaRuleObjectType(via);
    const maxViaR = Math.max(0, ...layers.map((lid) => radiusLookup.layerRadius(via, lid)));
    // 粗筛窗口覆盖规则表中的最大间距，精检按实际层和对象对取值。
    const expand = maxViaR + rules.maxGapDbu;
    const hitIds = board.spatial
      ? board.spatial.queryBox(
          p.x - expand,
          p.y - expand,
          p.x + expand,
          p.y + expand,
          [TableId.Via, TableId.ComponentPin, TableId.TraceSegment, TableId.CopperPour],
        )
      : undefined;

    for (const other of spatialCandidates(board, "via", hitIds)) {
      if (other.id === via.id) continue;
      const otherNet = String(other.net_id || "").trim();
      const sameNet = isSameKnownNet(otherNet, viaNet);
      const otherSpan = copperSpan(copper, other.layer_from_id, other.layer_to_id);
      const shared = otherSpan.filter((lid) => spanLayers.has(lid));
      if (!shared.length) continue;
      const ox = Number(other.x_mm);
      const oy = Number(other.y_mm);
      const dist = Math.hypot(p.x - ox, p.y - oy);
      const otherType = viaRuleObjectType(other);
      for (const lid of shared) {
        // Same-net copper may join, but repeated stitching must not stack drill holes.
        const pairGap = sameNet ? 0 : rules.pairGap(viaType, viaNet, lid, otherType, otherNet).gapDbu;
        const limit =
          radiusLookup.layerRadius(via, lid) +
          pairGap +
          radiusLookup.layerRadius(other, lid);
        if (dist < limit) return false;
      }
    }

    // 通孔钻孔和各层焊盘分别判定，避免只检查某一个表面。
    for (const pin of spatialCandidates(board, "component_pin", hitIds)) {
      if (isUnplacedOwned(pins.owners, pin.id)) continue;
      const pinNet = String(pin.net_id || "").trim();
      if (isSameKnownNet(pinNet, viaNet)) continue;
      const { pads, hole } = pins.projectPin(pin);
      const pinType = pinRuleObjectType(pin);
      const pinLayers = copperSpan(copper, pin.layer_from_id, pin.layer_to_id);
      const sharedPinLayers = pinLayers.filter((lid) => spanLayers.has(lid));
      if (hole > 0 && sharedPinLayers.length) {
        const distHole = Math.hypot(
          p.x - Number(pin.abs_x_mm),
          p.y - Number(pin.abs_y_mm),
        );
        for (const lid of sharedPinLayers) {
          const pairGap = rules.pairGap(viaType, viaNet, lid, pinType, pinNet).gapDbu;
          if (distHole < radiusLookup.layerRadius(via, lid) + pairGap + hole / 2) {
            return false;
          }
        }
      }
      for (const pad of pads) {
        const lid = String(pad.layer);
        if (!spanLayers.has(lid)) continue;
        const pairGap = rules.pairGap(viaType, viaNet, lid, pinType, pinNet).gapDbu;
        if (
          distPointToPad(p.x, p.y, pad) <
          radiusLookup.layerRadius(via, lid) + pairGap
        ) {
          return false;
        }
      }
    }

    // 旧板可能只在线段原始数据里记录网络号。
    for (const seg of spatialCandidates(board, "trace_segment", hitIds)) {
      const routeId = parentObjOf.get(seg.id);
      const route = routeId ? routesById.get(routeId) : undefined;
      const segNet =
        (route?.net_id && route.net_id !== "0" ? route.net_id : "") ||
        parseNetIdFromJson(seg.raw_geom_json);
      if (isSameKnownNet(segNet, viaNet)) continue;
      const segLayer = seg.layer_id || route?.layer_id || "";
      if (!spanLayers.has(segLayer)) continue;
      const segW = Number(seg.width_mm) || Number(route?.width_mm) || 0;
      const dist = distPointToTraceSegment(p.x, p.y, seg);
      const pairGap = rules.pairGap(viaType, viaNet, segLayer, RuleObjectType.eTrack, segNet).gapDbu;
      const limit = radiusLookup.layerRadius(via, segLayer) + pairGap + segW / 2;
      if (dist === null || dist < limit) return false;
    }

    // 过孔只检查其实际跨越的铜层。
    for (const pour of spatialCandidates(board, "copper_pour", hitIds)) {
      if (!spanLayers.has(pour.layer_id)) continue;
      const pourNet =
        (pour.net_id && pour.net_id !== "0" ? pour.net_id : "") ||
        parseNetIdFromJson(pour.raw_geom_json);
      if (isSameKnownNet(pourNet, viaNet)) continue;
      const minX = Number(pour.min_x);
      const minY = Number(pour.min_y);
      const maxX = Number(pour.max_x);
      const maxY = Number(pour.max_y);
      if (!(maxX > minX && maxY > minY)) return false;
      const pairGap = rules.pairGap(viaType, viaNet, pour.layer_id, RuleObjectType.eCopper, pourNet).gapDbu;
      const margin = radiusLookup.layerRadius(via, pour.layer_id) + pairGap;
      if (
        p.x + margin > minX &&
        p.x - margin < maxX &&
        p.y + margin > minY &&
        p.y - margin < maxY
      ) {
        return false;
      }
    }

    return true;
  }

  /** 检查一笔操作生成的全部直线段，任一冲突抛错，由上层事务整体回滚。 */
  function checkTracks(changed: Map<Row, Row>) {
    for (const [leg, route] of changed) {
      const [start, end] = ends(leg);
      const legLayer = leg.layer_id || route.layer_id || "0";
      const legNet =
        (route.net_id && route.net_id !== "0" ? route.net_id : "") ||
        parseNetIdFromJson(leg.raw_geom_json);
      const legW = Number(leg.width_mm) || Number(route.width_mm) || 0;
      const halfLeg = legW / 2;
      // 候选线段尚未写库时也可使用这条查询路径。
      const queryMargin = halfLeg + rules.maxGapDbu;
      const hitIds = board.spatial
        ? board.spatial.queryBox(
            Math.min(start.x, end.x) - queryMargin,
            Math.min(start.y, end.y) - queryMargin,
            Math.max(start.x, end.x) + queryMargin,
            Math.max(start.y, end.y) + queryMargin,
            [TableId.Via, TableId.ComponentPin, TableId.TraceSegment, TableId.CopperPour],
          )
        : undefined;

      for (const obstacle of spatialCandidates(board, "trace_segment", hitIds)) {
        const obsRouteId = parentObjOf.get(obstacle.id);
        const obsRoute = obsRouteId
          ? routesById.get(obsRouteId)
          : undefined;
        // 允许同一路径相邻线段共享拐点。
        if (obsRoute && obsRoute.id === route.id) continue;
        const obsNet =
          (obsRoute?.net_id && obsRoute.net_id !== "0" ? obsRoute.net_id : "") ||
          parseNetIdFromJson(obstacle.raw_geom_json);
        if (isSameKnownNet(obsNet, legNet)) continue;
        const obsLayer = obstacle.layer_id || obsRoute?.layer_id || "";
        if (obsLayer !== legLayer) continue;
        const obsW = Number(obstacle.width_mm) || Number(obsRoute?.width_mm) || 0;
        const pairGap = rules.pairGap(RuleObjectType.eTrack, legNet, legLayer, RuleObjectType.eTrack, obsNet).gapDbu;
        // 规则是边缘间距，几何函数给出中心线距离。
        const limit = halfLeg + pairGap + obsW / 2;
        const dist = distSegmentToTraceSegment(start, end, obstacle);
        const obsSt = Number(obstacle.segment_type || 1);
        const label = obsRoute?.id ?? obstacle.id;
        // 无法可靠求距的曲线保守拒绝，禁止按直线弦放行。
        if (dist === null) {
          throw boardError(409, "curved track obstructs track: " + label);
        }
        if (dist < limit) {
          throw boardError(
            409,
            (obsSt === 0 || obsSt === 1
              ? "foreign track obstructs track: "
              : "curved track obstructs track: ") + label,
          );
        }
      }

      for (const pin of spatialCandidates(board, "component_pin", hitIds)) {
        if (isUnplacedOwned(pins.owners, pin.id)) continue;
        const pinNet = String(pin.net_id || "").trim();
        if (isSameKnownNet(pinNet, legNet)) continue;
        const { pads, hole } = pins.projectPin(pin);
        const pinType = pinRuleObjectType(pin);
        const pairGap = rules.pairGap(RuleObjectType.eTrack, legNet, legLayer, pinType, pinNet).gapDbu;
        // 点到孔心需再加孔半径，焊盘距离函数已包含铜形边界。
        const margin = halfLeg + pairGap;
        const pinLayers = copperSpan(copper, pin.layer_from_id, pin.layer_to_id);
        if (hole > 0 && pinLayers.includes(legLayer)) {
          if (
            distPointToSegment(
              Number(pin.abs_x_mm),
              Number(pin.abs_y_mm),
              start.x,
              start.y,
              end.x,
              end.y,
            ) <
            margin + hole / 2
          ) {
            throw boardError(409, "pad obstructs track: " + pin.id);
          }
        }
        for (const pad of pads) {
          if (String(pad.layer) !== legLayer) continue;
          if (distSegmentToPad(start, end, pad) < margin) {
            throw boardError(409, "pad obstructs track: " + pin.id);
          }
        }
      }

      for (const via of spatialCandidates(board, "via", hitIds)) {
        const viaNet = String(via.net_id || "").trim();
        if (isSameKnownNet(viaNet, legNet)) continue;
        if (
          !copperSpan(copper, via.layer_from_id, via.layer_to_id).includes(
            legLayer,
          )
        ) {
          continue;
        }
        const pairGap = rules.pairGap(RuleObjectType.eTrack, legNet, legLayer, viaRuleObjectType(via), viaNet).gapDbu;
        const margin = halfLeg + pairGap;
        const dist = distPointToSegment(
          Number(via.x_mm),
          Number(via.y_mm),
          start.x,
          start.y,
          end.x,
          end.y,
        );
        // 堆叠焊盘直径可能逐层不同，使用本段所在层的实际半径。
        if (dist < margin + radiusLookup.layerRadius(via, legLayer)) {
          throw boardError(409, "via obstructs rerouted track: " + via.id);
        }
      }

      for (const pour of spatialCandidates(board, "copper_pour", hitIds)) {
        if (pour.layer_id !== legLayer) continue;
        const pourNet =
          (pour.net_id && pour.net_id !== "0" ? pour.net_id : "") ||
          parseNetIdFromJson(pour.raw_geom_json);
        if (isSameKnownNet(pourNet, legNet)) continue;
        const minX = Number(pour.min_x);
        const minY = Number(pour.min_y);
        const maxX = Number(pour.max_x);
        const maxY = Number(pour.max_y);
        const pairGap = rules.pairGap(RuleObjectType.eTrack, legNet, legLayer, RuleObjectType.eCopper, pourNet).gapDbu;
        const margin = halfLeg + pairGap;
        // 无有效包围盒时仍可能是合法空 Ready，由版本槽位和正式岛决定。
        if (maxX > minX && maxY > minY &&
            distSegmentToAabb(start, end, minX, minY, maxX, maxY) >= margin) continue;
        if (!trackClearsPour(pour, start, end, margin)) {
          throw boardError(409, "copper pour obstructs track: " + pour.id);
        }
      }
    }
  }

  return { canPlaceVia, checkTracks };
}
