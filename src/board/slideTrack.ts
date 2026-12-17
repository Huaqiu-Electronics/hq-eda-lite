import { BoardEdit, Input, Row, boardError, dbu, numberArg } from "./boardEdit";
import { conductorLayers, copperSpan } from "./layerSpan";
import { createBoardClearanceResolver, RuleObjectType, viaRuleObjectType } from "./boardRules";
import {
  buildTraceParentLookup,
  copperClearance,
  createDefinedNetHelper,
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

/** 滑动仅改变几何，保留原线宽。推挤、绕线及终检使用相同的工程规则快照。 */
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
  // 省略 clearance 时让工程解析每个对象对。显式值可提高本次操作的下限。
  const gap = args.clearance === undefined ? undefined : dbu(numberArg(args.clearance, "clearance"));
  if (gap !== undefined && gap < 0) {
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

  // 只允许对原始直线滑动，避免将圆弧错误展开为弦。
  const [a, b] = ends(segment);
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = Math.hypot(dx, dy);
  if (!length || (dx !== 0 && dy !== 0 && Math.abs(dx) !== Math.abs(dy))) {
    throw boardError(409, "slide requires H/V/45 degree geometry");
  }

  // 法向决定滑动方向，沿线内缩量用于生成两端斜接。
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
    // 斜线的两个坐标分量同步量化，保持拐点位于 45 度网格上。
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
  // 仅检查原线宽能否继续使用，不要用默认线宽覆盖人工设置。
  const rules = createBoardClearanceResolver(board, gap);
  rules.trackWidth(pathNet, Number(segLayer), segW / 1e6);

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
    // 位于原线段中部的过孔必须仍与至少一段新铜相接。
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

    // 对原来存在的同网分支验证滑动后的接触，防止支线悬空。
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

  // 只记录实际发生移动的过孔，便于调用方发布增量补丁。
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
    // 普通过孔、盲埋孔和微孔可使用不同的走线间距。
    const pairGap = rules.pairGap(RuleObjectType.eTrack, pathNet, segLayer, viaRuleObjectType(via), viaNet);
    const required = radiusLookup.layerRadius(via, segLayer) + segW / 2 + pairGap.gapDbu;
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

    // 先前推挤可能已重排相邻路径，重新读取对象树并保留规则快照。
    const clearance = copperClearance(board, gap, radiusLookup, rules);
    let destination: Point | undefined;
    for (let step = 0; step < 48 && !destination; step++) {
      const shift =
        Math.sign(delta) *
        (required - nearest + 2 + step * Math.max(1, required / 4));
      // 移动量取整后再次检查，避免亚 DBU 误差吞掉指定间距。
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

    // 位移计算使用 DBU，对外摘要使用毫米。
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
    // 过孔关联走线也要计入同一操作的受影响路径列表。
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

  // 检查包括推挤后重建线段在内的最终几何；一次冲突回滚整个命令。
  copperClearance(board, gap, radiusLookup, rules).checkTracks(changed);

  // 从操作后的真实路径读取线段 ID，避免返回已经被替换的临时段。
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
