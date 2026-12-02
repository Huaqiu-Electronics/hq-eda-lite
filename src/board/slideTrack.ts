import { BoardEdit, Input, Row, boardError, dbu, numberArg } from "./boardEdit";
import { conductorLayers, copperSpan } from "./layerSpan";
import {
  buildTraceParentLookup,
  copperClearance,
  createDefinedNetHelper,
  DEFAULT_TRACK_CLEARANCE_MM,
} from "./copperClearance";
import {
  Point,
  distPointToSegment,
  distSegmentToTraceSegment,
  ends,
  parseNetIdFromJson,
} from "./trackGeometry";
import { replaceSegment, routeSegments, type AffectedTrackSummary } from "./trackSegments";
import {
  createViaLayerRadiusLookup,
  moveConnectedVia,
} from "./vias";

export type PushedViaSummary = {
  id: string;
  from: [number, number];
  to: [number, number];
};

export function slideTrack(board: BoardEdit, args: Input) {
  if (
    board
      .rows("global")
      .some((r) => r.key === "DesignReadOnly" && r.value.trim() === "1")
  ) {
    throw boardError(403, "board is DesignReadOnly");
  }

  if (typeof args.pathId !== "string" || !args.pathId.trim()) {
    throw boardError(400, "pathId must be a non-empty string");
  }
  if (typeof args.segmentId !== "string" || !args.segmentId.trim()) {
    throw boardError(400, "segmentId must be a non-empty string");
  }
  const pathId = args.pathId.trim();
  const segmentId = args.segmentId.trim();
  const delta = dbu(numberArg(args.delta, "delta"));
  if (!delta) {
    throw boardError(400, "delta must be non-zero");
  }
  const gap = dbu(numberArg(args.clearance ?? DEFAULT_TRACK_CLEARANCE_MM, "clearance"));
  if (gap < 0) {
    throw boardError(400, "clearance must be non-negative");
  }
  if (args.shoveVias !== undefined && typeof args.shoveVias !== "boolean") {
    throw boardError(400, "shoveVias must be a boolean");
  }
  const shoveVias = args.shoveVias === true;

  const path = board.rows("trace_path").find((r) => r.id === pathId);
  if (!path) {
    throw boardError(404, "unknown trace path " + pathId);
  }
  const segment = routeSegments(board, path).find((r) => r.id === segmentId);
  if (!segment) {
    throw boardError(404, "unknown segment " + segmentId + " on path " + pathId);
  }
  if (
    Number(path.is_locked) ||
    Number(path.is_fixed) ||
    Number(path.is_read_only)
  ) {
    throw boardError(409, "trace path is locked, fixed, or read-only");
  }
  if (Number(segment.segment_type || 1) !== 1) {
    throw boardError(409, "slide requires a straight segment");
  }

  const [a, b] = ends(segment);
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = Math.hypot(dx, dy);
  if (!length || (dx !== 0 && dy !== 0 && Math.abs(dx) !== Math.abs(dy))) {
    throw boardError(409, "slide requires H/V/45 degree geometry");
  }

  let nx: number;
  let ny: number;
  let norm: Point;
  let inset: Point;
  if (dx === 0 || dy === 0) {
    if (2 * Math.abs(delta) >= Math.max(Math.abs(dx), Math.abs(dy))) {
      throw boardError(400, "slide distance exceeds segment length");
    }
    nx = -dy / length;
    ny = dx / length;
    norm = {
      x: Math.round(nx * delta) || 0,
      y: Math.round(ny * delta) || 0,
    };
    inset = {
      x: Math.round((dx / length) * Math.abs(delta)) || 0,
      y: Math.round((dy / length) * Math.abs(delta)) || 0,
    };
  } else {
    const step = Math.round(Math.abs(delta) / Math.SQRT2);
    if (step <= 0 || 2 * step >= Math.abs(dx)) {
      throw boardError(400, "slide distance exceeds segment length");
    }
    const sx = Math.sign(dx);
    const sy = Math.sign(dy);
    const sd = Math.sign(delta);
    nx = -sy / Math.SQRT2;
    ny = sx / Math.SQRT2;
    norm = { x: -sy * sd * step, y: sx * sd * step };
    inset = { x: sx * step, y: sy * step };
  }

  const points: Point[] = [
    a,
    { x: a.x + inset.x + norm.x, y: a.y + inset.y + norm.y },
    { x: b.x - inset.x + norm.x, y: b.y - inset.y + norm.y },
    b,
  ];

  const copper = conductorLayers(board);
  const segLayer = segment.layer_id || path.layer_id || "0";
  const pathNet =
    (path.net_id && path.net_id !== "0" ? path.net_id : "") ||
    parseNetIdFromJson(segment.raw_geom_json);
  const { isSameKnownNet } = createDefinedNetHelper(board);
  const radiusLookup = createViaLayerRadiusLookup(board);
  const segW = Number(segment.width_mm) || Number(path.width_mm) || 0;

  // Reject slides that would break an interior same-net via contact on this segment.
  for (const via of board.rows("via")) {
    const viaNet = String(via.net_id || "").trim();
    if (!isSameKnownNet(viaNet, pathNet)) continue;
    const span = copperSpan(copper, via.layer_from_id, via.layer_to_id);
    if (!span.includes(segLayer)) continue;
    const vx = Number(via.x_mm);
    const vy = Number(via.y_mm);
    const tol = radiusLookup.layerRadius(via, segLayer) + segW / 2;
    const origDist = distPointToSegment(vx, vy, a.x, a.y, b.x, b.y);
    if (origDist > tol) continue;
    const atEndA = Math.hypot(vx - a.x, vy - a.y) <= tol;
    const atEndB = Math.hypot(vx - b.x, vy - b.y) <= tol;
    if (atEndA || atEndB) continue;
    const newDist = Math.min(
      ...points
        .slice(1)
        .map((end, i) =>
          distPointToSegment(vx, vy, points[i].x, points[i].y, end.x, end.y),
        ),
    );
    if (newDist > tol) {
      throw boardError(
        409,
        "slide would disconnect same-net via on segment interior: " + via.id,
      );
    }
  }

  const { parentObjOf, routesById } = buildTraceParentLookup(board);
  for (const other of board.rows("trace_segment")) {
    if (other.id === segment.id) continue;
    const route = routesById.get(parentObjOf.get(other.id) ?? "");
    if ((other.layer_id || route?.layer_id) !== segLayer) continue;
    const otherNet = (route?.net_id && route.net_id !== "0" ? route.net_id : "") ||
      parseNetIdFromJson(other.raw_geom_json);
    if (!isSameKnownNet(pathNet, otherNet)) continue;

    const contact = (segW + (Number(other.width_mm) || Number(route?.width_mm) || 0)) / 2;
    const original = distSegmentToTraceSegment(a, b, other);
    if (original !== null && original > contact) continue;
    const stillConnected = points.slice(1).some((end, i) => {
      const distance = distSegmentToTraceSegment(points[i], end, other);
      return distance !== null && distance <= contact;
    });
    if (!stillConnected) {
      throw boardError(409, "slide would disconnect same-net track: " + other.id);
    }
  }

  const slidLegs = replaceSegment(board, path, segment, points);
  const changed = new Map<Row, Row>(slidLegs.map((leg) => [leg, path]));
  const affectedMap = new Map<
    string,
    { route: Row; addedSegmentIds: string[] }
  >([
    [
      path.id,
      { route: path, addedSegmentIds: slidLegs.slice(1).map((leg) => leg.id) },
    ],
  ]);

  const pushedViaIds: string[] = [];
  const pushedVias: PushedViaSummary[] = [];

  for (const via of board.rows("via")) {
    const viaNet = String(via.net_id || "").trim();
    if (isSameKnownNet(viaNet, pathNet)) continue;
    if (
      !copperSpan(copper, via.layer_from_id, via.layer_to_id).includes(segLayer)
    ) {
      continue;
    }
    const center = { x: Number(via.x_mm), y: Number(via.y_mm) };
    const required = radiusLookup.layerRadius(via, segLayer) + segW / 2 + gap;
    const nearest = Math.min(
      ...points
        .slice(1)
        .map((end, i) =>
          distPointToSegment(
            center.x,
            center.y,
            points[i].x,
            points[i].y,
            end.x,
            end.y,
          ),
        ),
    );
    if (nearest >= required) continue;
    if (!shoveVias || Number(via.is_locked) || Number(via.is_fixed)) {
      throw boardError(409, "via obstructs slide: " + via.id);
    }

    const clearance = copperClearance(board, gap, radiusLookup);
    let destination: Point | undefined;
    for (let step = 0; step < 48 && !destination; step++) {
      const shift =
        Math.sign(delta) *
        (required - nearest + 2 + step * Math.max(1, required / 4));
      const candidate = {
        x: Math.round(center.x + nx * shift),
        y: Math.round(center.y + ny * shift),
      };
      if (clearance.canPlaceVia(via, candidate)) {
        destination = candidate;
      }
    }
    if (!destination) {
      throw boardError(409, "no free position for via " + via.id);
    }

    const from: [number, number] = [center.x / 1e6, center.y / 1e6];
    const rerouted = moveConnectedVia(
      board,
      via,
      destination.x,
      destination.y,
      changed,
    );
    const lookup = buildTraceParentLookup(board);
    pushedViaIds.push(via.id);
    pushedVias.push({
      id: via.id,
      from,
      to: [destination.x / 1e6, destination.y / 1e6],
    });
    for (const item of rerouted) {
      const route = lookup.routesById.get(item.pathId);
      if (!route) continue;
      let entry = affectedMap.get(route.id);
      if (!entry) {
        entry = { route, addedSegmentIds: [] };
        affectedMap.set(route.id, entry);
      }
      entry.addedSegmentIds.push(...item.addedSegmentIds);
    }
  }

  copperClearance(board, gap, radiusLookup).checkTracks(changed);

  const affectedTracks: AffectedTrackSummary[] = Array.from(
    affectedMap.values(),
  ).map(({ route, addedSegmentIds }) => ({
    pathId: route.id,
    layer: Number(route.layer_id || 0),
    segmentIds: routeSegments(board, route).map((s) => s.id),
    addedSegmentIds,
    start: [Number(route.x1_mm) / 1e6, Number(route.y1_mm) / 1e6],
    end: [Number(route.x2_mm) / 1e6, Number(route.y2_mm) / 1e6],
  }));

  return {
    pathId: path.id,
    segmentId: segment.id,
    layer: Number(segLayer),
    segmentIds: slidLegs.map((l) => l.id),
    points: points.map((p) => [p.x / 1e6, p.y / 1e6]),
    pushedViaIds,
    pushedVias,
    affectedTracks,
  };
}
