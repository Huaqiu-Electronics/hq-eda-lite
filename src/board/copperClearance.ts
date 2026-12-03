import { BoardEdit, Row, boardError } from "./boardEdit";
import { conductorLayers, copperSpan } from "./layerSpan";
import { isUnplacedOwned } from "./objectViews";
import { pinGeometry } from "./pinGeometry";
import {
  Point, distPointToPad, distPointToSegment, distPointToTraceSegment,
  distSegmentToAabb, distSegmentToPad, distSegmentToTraceSegment, ends, parseNetIdFromJson,
} from "./trackGeometry";

export const DEFAULT_TRACK_CLEARANCE_MM = 0.2;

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

export function buildTraceParentLookup(board: BoardEdit) {
  const nodes = board.rows("object_node");
  const objByNode = new Map(nodes.map((n) => [n.id, n.object_id]));
  const parentObjOf = new Map(
    nodes.map((n) => [n.object_id, objByNode.get(n.parent_node_id)]),
  );
  const routesById = new Map(board.rows("trace_path").map((r) => [r.id, r]));
  return { parentObjOf, routesById };
}

export function copperClearance(
  board: BoardEdit,
  gap: number,
  radiusLookup: { layerRadius(via: Row, layer: string): number },
) {
  const copper = conductorLayers(board);
  const pins = pinGeometry(board);
  const { isSameKnownNet } = createDefinedNetHelper(board);
  const { parentObjOf, routesById } = buildTraceParentLookup(board);

  function canPlaceVia(via: Row, p: Point): boolean {
    const layers = copperSpan(copper, via.layer_from_id, via.layer_to_id);
    const spanLayers = new Set(layers);
    const viaNet = String(via.net_id || "").trim();

    for (const other of board.rows("via")) {
      if (other.id === via.id) continue;
      const otherNet = String(other.net_id || "").trim();
      if (isSameKnownNet(otherNet, viaNet)) continue;
      const otherSpan = copperSpan(copper, other.layer_from_id, other.layer_to_id);
      const shared = otherSpan.filter((lid) => spanLayers.has(lid));
      if (!shared.length) continue;
      const ox = Number(other.x_mm);
      const oy = Number(other.y_mm);
      const dist = Math.hypot(p.x - ox, p.y - oy);
      for (const lid of shared) {
        const limit =
          radiusLookup.layerRadius(via, lid) +
          gap +
          radiusLookup.layerRadius(other, lid);
        if (dist < limit) return false;
      }
    }

    for (const pin of board.rows("component_pin")) {
      if (isUnplacedOwned(pins.owners, pin.id)) continue;
      const pinNet = String(pin.net_id || "").trim();
      if (isSameKnownNet(pinNet, viaNet)) continue;
      const { pads, hole } = pins.projectPin(pin);
      const pinLayers = copperSpan(copper, pin.layer_from_id, pin.layer_to_id);
      const sharedPinLayers = pinLayers.filter((lid) => spanLayers.has(lid));
      if (hole > 0 && sharedPinLayers.length) {
        const distHole = Math.hypot(
          p.x - Number(pin.abs_x_mm),
          p.y - Number(pin.abs_y_mm),
        );
        for (const lid of sharedPinLayers) {
          if (distHole < radiusLookup.layerRadius(via, lid) + gap + hole / 2) {
            return false;
          }
        }
      }
      for (const pad of pads) {
        const lid = String(pad.layer);
        if (!spanLayers.has(lid)) continue;
        if (
          distPointToPad(p.x, p.y, pad) <
          radiusLookup.layerRadius(via, lid) + gap
        ) {
          return false;
        }
      }
    }

    for (const seg of board.rows("trace_segment")) {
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
      const limit = radiusLookup.layerRadius(via, segLayer) + gap + segW / 2;
      if (dist === null || dist < limit) return false;
    }

    for (const pour of board.rows("copper_pour")) {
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
      const margin = radiusLookup.layerRadius(via, pour.layer_id) + gap;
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

  function checkTracks(changed: Map<Row, Row>) {
    for (const [leg, route] of changed) {
      const [start, end] = ends(leg);
      const legLayer = leg.layer_id || route.layer_id || "0";
      const legNet =
        (route.net_id && route.net_id !== "0" ? route.net_id : "") ||
        parseNetIdFromJson(leg.raw_geom_json);
      const legW = Number(leg.width_mm) || Number(route.width_mm) || 0;
      const margin = legW / 2 + gap;

      for (const obstacle of board.rows("trace_segment")) {
        const obsRouteId = parentObjOf.get(obstacle.id);
        const obsRoute = obsRouteId
          ? routesById.get(obsRouteId)
          : undefined;
        if (obsRoute && obsRoute.id === route.id) continue;
        const obsNet =
          (obsRoute?.net_id && obsRoute.net_id !== "0" ? obsRoute.net_id : "") ||
          parseNetIdFromJson(obstacle.raw_geom_json);
        if (isSameKnownNet(obsNet, legNet)) continue;
        const obsLayer = obstacle.layer_id || obsRoute?.layer_id || "";
        if (obsLayer !== legLayer) continue;
        const obsW = Number(obstacle.width_mm) || Number(obsRoute?.width_mm) || 0;
        const limit = margin + obsW / 2;
        const dist = distSegmentToTraceSegment(start, end, obstacle);
        const obsSt = Number(obstacle.segment_type || 1);
        const label = obsRoute?.id ?? obstacle.id;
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

      for (const pin of board.rows("component_pin")) {
        if (isUnplacedOwned(pins.owners, pin.id)) continue;
        const pinNet = String(pin.net_id || "").trim();
        if (isSameKnownNet(pinNet, legNet)) continue;
        const { pads, hole } = pins.projectPin(pin);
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

      for (const via of board.rows("via")) {
        const viaNet = String(via.net_id || "").trim();
        if (isSameKnownNet(viaNet, legNet)) continue;
        if (
          !copperSpan(copper, via.layer_from_id, via.layer_to_id).includes(
            legLayer,
          )
        ) {
          continue;
        }
        const dist = distPointToSegment(
          Number(via.x_mm),
          Number(via.y_mm),
          start.x,
          start.y,
          end.x,
          end.y,
        );
        if (dist < margin + radiusLookup.layerRadius(via, legLayer)) {
          throw boardError(409, "via obstructs rerouted track: " + via.id);
        }
      }

      for (const pour of board.rows("copper_pour")) {
        if (pour.layer_id !== legLayer) continue;
        const pourNet =
          (pour.net_id && pour.net_id !== "0" ? pour.net_id : "") ||
          parseNetIdFromJson(pour.raw_geom_json);
        if (isSameKnownNet(pourNet, legNet)) continue;
        const minX = Number(pour.min_x);
        const minY = Number(pour.min_y);
        const maxX = Number(pour.max_x);
        const maxY = Number(pour.max_y);
        if (
          !(maxX > minX && maxY > minY) ||
          distSegmentToAabb(start, end, minX, minY, maxX, maxY) < margin
        ) {
          throw boardError(409, "copper pour obstructs track: " + pour.id);
        }
      }
    }
  }

  return { canPlaceVia, checkTracks };
}
