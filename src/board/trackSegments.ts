import { boardError, type BoardEdit, type Row } from "./boardEdit";
import type { Point } from "./trackGeometry";

export type AffectedTrackSummary = {
  pathId: string;
  layer: number;
  segmentIds: string[];
  addedSegmentIds: string[];
  start: [number, number];
  end: [number, number];
};

export function routeSegments(board: BoardEdit, path: Row): Row[] {
  const table = board.table("trace_segment");
  return Array.from(board.children(path.id))
    .flatMap((id) => table.lookup("id", id))
    .sort((a, b) => Number(a.seq_no) - Number(b.seq_no));
}

// Replace one straight segment, retaining its ID for the first leg and the path ID for every leg.
export function replaceSegment(
  board: BoardEdit,
  path: Row,
  segment: Row,
  points: Point[],
): Row[] {
  const nodes = board.table("object_node");
  const parent = nodes.lookup("object_id", path.id)[0];
  if (!parent || Number(segment.segment_type || 1) !== 1) {
    throw boardError(409, "expected an owned straight segment");
  }
  const segments = routeSegments(board, path);
  const index = segments.indexOf(segment);
  if (index < 0) {
    throw boardError(409, "segment not on path");
  }
  if (!nodes.lookup("object_id", segment.id)[0]) {
    throw boardError(409, "segment missing object_node");
  }
  if (points.length < 2) {
    throw boardError(400, "replaceSegment requires at least 2 points");
  }
  const legs: Row[] = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if (a.x === b.x && a.y === b.y) {
      throw boardError(409, "edit would collapse a track segment");
    }
    const leg =
      i === 1
        ? segment
        : board.table("trace_segment").add({
            ...segment,
            id: board.nextId("trace_segment", 31),
          });
    Object.assign(leg, {
      segment_type: "1",
      x1_mm: String(a.x),
      y1_mm: String(a.y),
      x2_mm: String(b.x),
      y2_mm: String(b.y),
      cx_mm: "0",
      cy_mm: "0",
      radius_mm: "0",
      clockwise: "0",
    });
    if (i > 1) board.addNode(leg.id, parent.id);
    legs.push(leg);
  }
  segments.splice(index, 1, ...legs);
  const order = segments
    .map((r) => nodes.lookup("object_id", r.id)[0])
    .map((n) => (n ? Number(n.sort_order) : 0))
    .sort((a, b) => a - b);
  segments.forEach((r, i) => {
    const node = nodes.lookup("object_id", r.id)[0];
    if (node) node.sort_order = String(order[i]);
    r.seq_no = String(i);
  });
  Object.assign(path, {
    segment_count: String(segments.length),
    x1_mm: segments[0].x1_mm,
    y1_mm: segments[0].y1_mm,
    x2_mm: segments[segments.length - 1].x2_mm,
    y2_mm: segments[segments.length - 1].y2_mm,
  });
  const owned = board.children(path.id);
  for (const endpoint of board
    .rows("trace_path_endpoint")
    .filter((r) => owned.has(r.id))) {
    const role = String(endpoint.endpointRole || "").toLowerCase();
    if (role !== "start" && role !== "end") continue;
    const first = role === "start";
    endpoint.xMm = String(Number(first ? path.x1_mm : path.x2_mm) / 1e6);
    endpoint.yMm = String(Number(first ? path.y1_mm : path.y2_mm) / 1e6);
  }
  return legs;
}
