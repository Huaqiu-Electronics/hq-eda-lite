import {
  bezier2Points,
  bezier3Points,
  parseControl2,
} from "../export/geomSample";
import { BoardEdit, Row, boardError } from "./boardEdit";

export type Point = { x: number; y: number };

export type AffectedTrackSummary = {
  pathId: string;
  layer: number;
  segmentIds: string[];
  addedSegmentIds: string[];
  start: [number, number];
  end: [number, number];
};

export type PadProjection = {
  x: number;
  y: number;
  w: number;
  h: number;
  angle: number;
  shape: string;
  radius: number;
};

export function parseNetIdFromJson(raw: string | undefined): string {
  if (!raw) return "";
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    if (obj && obj.netId != null && String(obj.netId).trim()) {
      return String(obj.netId).trim();
    }
  } catch {}
  return "";
}

export function ends(r: Row): [Point, Point] {
  return [
    { x: Number(r.x1_mm), y: Number(r.y1_mm) },
    { x: Number(r.x2_mm), y: Number(r.y2_mm) },
  ];
}

export function distPointToSegment(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(
    0,
    Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2),
  );
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

export function distPointToPolyline(
  px: number,
  py: number,
  xs: number[],
  ys: number[],
): number {
  if (!xs.length) return Infinity;
  if (xs.length === 1) return Math.hypot(px - xs[0], py - ys[0]);
  let minD = Infinity;
  for (let i = 0; i < xs.length - 1; i++) {
    const d = distPointToSegment(px, py, xs[i], ys[i], xs[i + 1], ys[i + 1]);
    if (d < minD) minD = d;
  }
  return minD;
}

function arcSweep(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  cx: number,
  cy: number,
  cw: boolean,
) {
  const r1 = Math.hypot(x1 - cx, y1 - cy);
  const r2 = Math.hypot(x2 - cx, y2 - cy);
  const r = Math.max(r1, r2);
  const a0 = Math.atan2(y1 - cy, x1 - cx);
  const a1 = Math.atan2(y2 - cy, x2 - cx);
  let delta = a1 - a0;
  const twoPi = Math.PI * 2;
  if (cw) {
    while (delta > 0) delta -= twoPi;
    if (delta === 0) delta = -twoPi;
  } else {
    while (delta < 0) delta += twoPi;
    if (delta === 0) delta = twoPi;
  }
  return { r1, r2, r, a0, delta, twoPi };
}

export function distPointToArc(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  cx: number,
  cy: number,
  cw: boolean,
): number {
  const { r1, r2, r, a0, delta, twoPi } = arcSweep(
    x1,
    y1,
    x2,
    y2,
    cx,
    cy,
    cw,
  );
  if (r <= 1e-9) return distPointToSegment(px, py, x1, y1, x2, y2);
  let dist = Math.min(Math.hypot(px - x1, py - y1), Math.hypot(px - x2, py - y2));
  const dc = Math.hypot(px - cx, py - cy);
  if (dc <= 1e-9) {
    return Math.min(dist, Math.min(r1, r2));
  }
  const ap = Math.atan2(py - cy, px - cx);
  const inSweep = cw
    ? (((a0 - ap) % twoPi) + twoPi) % twoPi <= -delta + 1e-12
    : (((ap - a0) % twoPi) + twoPi) % twoPi <= delta + 1e-12;
  if (inSweep) {
    dist = Math.min(dist, Math.max(0, Math.abs(dc - r) - Math.abs(r1 - r2)));
  }
  return dist;
}

export function hasEllipticParams(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    if (!obj || typeof obj !== "object") return false;
    const radY = Number(obj.radius_y ?? obj.radY ?? obj.ry ?? 0);
    const sweep = Number(obj.sweep_angle ?? obj.sweepAngleDeg ?? 0);
    return (
      (Number.isFinite(radY) && radY > 0) ||
      (Number.isFinite(sweep) && sweep !== 0)
    );
  } catch {
    return true;
  }
}

export function distPointToPadLocal(
  lx: number,
  ly: number,
  w: number,
  h: number,
  shape: string,
  radius: number,
): number {
  const hw = Math.max(0, w / 2);
  const hh = Math.max(0, h / 2);
  if (shape === "circle" && Math.abs(w - h) < 1) {
    return Math.max(0, Math.hypot(lx, ly) - hw);
  }
  const r =
    shape === "oval" || shape === "obround" || shape === "oblong"
      ? Math.min(hw, hh)
      : Math.max(0, Math.min(radius || 0, hw, hh));
  if (r > 0) {
    const qx = Math.abs(lx) - (hw - r);
    const qy = Math.abs(ly) - (hh - r);
    const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
    const inside = Math.min(Math.max(qx, qy), 0);
    return Math.max(0, outside + inside - r);
  }
  return Math.hypot(Math.max(0, Math.abs(lx) - hw), Math.max(0, Math.abs(ly) - hh));
}

export function distPointToPad(
  px: number,
  py: number,
  pad: PadProjection,
): number {
  const deg = ((pad.angle % 360) + 360) % 360;
  const rad = (deg * Math.PI) / 180;
  const dx = px - pad.x;
  const dy = py - pad.y;
  const lx = dx * Math.cos(rad) + dy * Math.sin(rad);
  const ly = -dx * Math.sin(rad) + dy * Math.cos(rad);
  return distPointToPadLocal(lx, ly, pad.w, pad.h, pad.shape, pad.radius);
}

export function segmentDistance(a: Point, b: Point, c: Point, d: Point): number {
  const cross = (p: Point, q: Point, r: Point) =>
    Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));
  const c1 = cross(a, b, c);
  const c2 = cross(a, b, d);
  const c3 = cross(c, d, a);
  const c4 = cross(c, d, b);
  if (c1 * c2 < 0 && c3 * c4 < 0) return 0;
  const onSeg = (p: Point, q: Point, r: Point) =>
    q.x <= Math.max(p.x, r.x) &&
    q.x >= Math.min(p.x, r.x) &&
    q.y <= Math.max(p.y, r.y) &&
    q.y >= Math.min(p.y, r.y);
  if (c1 === 0 && onSeg(a, c, b)) return 0;
  if (c2 === 0 && onSeg(a, d, b)) return 0;
  if (c3 === 0 && onSeg(c, a, d)) return 0;
  if (c4 === 0 && onSeg(c, b, d)) return 0;
  return Math.min(
    distPointToSegment(a.x, a.y, c.x, c.y, d.x, d.y),
    distPointToSegment(b.x, b.y, c.x, c.y, d.x, d.y),
    distPointToSegment(c.x, c.y, a.x, a.y, b.x, b.y),
    distPointToSegment(d.x, d.y, a.x, a.y, b.x, b.y),
  );
}

export function distSegmentToAabb(
  a: Point,
  b: Point,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): number {
  const inBox = (p: Point) =>
    p.x >= minX && p.x <= maxX && p.y >= minY && p.y <= maxY;
  if (inBox(a) || inBox(b)) return 0;
  const c0 = { x: minX, y: minY };
  const c1 = { x: maxX, y: minY };
  const c2 = { x: maxX, y: maxY };
  const c3 = { x: minX, y: maxY };
  return Math.min(
    segmentDistance(a, b, c0, c1),
    segmentDistance(a, b, c1, c2),
    segmentDistance(a, b, c2, c3),
    segmentDistance(a, b, c3, c0),
  );
}

export function distSegmentToPad(
  a: Point,
  b: Point,
  pad: PadProjection,
): number {
  const deg = ((pad.angle % 360) + 360) % 360;
  const rad = (deg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const toLocal = (p: Point): Point => {
    const dx = p.x - pad.x;
    const dy = p.y - pad.y;
    return { x: dx * cos + dy * sin, y: -dx * sin + dy * cos };
  };
  const la = toLocal(a);
  const lb = toLocal(b);
  const hw = Math.max(0, pad.w / 2);
  const hh = Math.max(0, pad.h / 2);
  if (pad.shape === "circle" && Math.abs(pad.w - pad.h) < 1) {
    return Math.max(0, distPointToSegment(0, 0, la.x, la.y, lb.x, lb.y) - hw);
  }
  const r =
    pad.shape === "oval" || pad.shape === "obround" || pad.shape === "oblong"
      ? Math.min(hw, hh)
      : Math.max(0, Math.min(pad.radius || 0, hw, hh));
  const ix = Math.max(0, hw - r);
  const iy = Math.max(0, hh - r);
  const dBox = distSegmentToAabb(la, lb, -ix, -iy, ix, iy);
  return Math.max(0, dBox - r);
}

export function distPointToTraceSegment(
  px: number,
  py: number,
  seg: Row,
): number | null {
  const st = Number(seg.segment_type || 1);
  const x1 = Number(seg.x1_mm);
  const y1 = Number(seg.y1_mm);
  const x2 = Number(seg.x2_mm);
  const y2 = Number(seg.y2_mm);
  const cx = Number(seg.cx_mm);
  const cy = Number(seg.cy_mm);
  const cw = Number(seg.clockwise) !== 0;

  if (st === 0 || st === 1) {
    return distPointToSegment(px, py, x1, y1, x2, y2);
  }
  if (st === 2) {
    return distPointToArc(px, py, x1, y1, x2, y2, cx, cy, cw);
  }
  if (st === 3) {
    if (hasEllipticParams(seg.raw_geom_json)) return null;
    return distPointToArc(px, py, x1, y1, x2, y2, cx, cy, cw);
  }
  if (st === 4) {
    const steps = 64;
    const poly = bezier2Points(x1, y1, cx, cy, x2, y2, steps);
    const err =
      Math.hypot(x1 - 2 * cx + x2, y1 - 2 * cy + y2) / (4 * steps * steps);
    return Math.max(0, distPointToPolyline(px, py, poly.xs, poly.ys) - err);
  }
  if (st === 5) {
    const steps = 64;
    const c2 = parseControl2(seg.raw_geom_json);
    const c2x = c2?.c2x ?? cx;
    const c2y = c2?.c2y ?? cy;
    const poly = bezier3Points(x1, y1, cx, cy, c2x, c2y, x2, y2, steps);
    const err =
      (3 *
        Math.max(
          Math.hypot(x1 - 2 * cx + c2x, y1 - 2 * cy + c2y),
          Math.hypot(cx - 2 * c2x + x2, cy - 2 * c2y + y2),
        )) /
      (4 * steps * steps);
    return Math.max(0, distPointToPolyline(px, py, poly.xs, poly.ys) - err);
  }
  return null;
}

function segmentToPolylineDistance(
  a: Point,
  b: Point,
  xs: number[],
  ys: number[],
): number {
  if (!xs.length) return Infinity;
  if (xs.length === 1) {
    return distPointToSegment(xs[0], ys[0], a.x, a.y, b.x, b.y);
  }
  let minD = Infinity;
  for (let i = 0; i < xs.length - 1; i++) {
    const d = segmentDistance(
      a,
      b,
      { x: xs[i], y: ys[i] },
      { x: xs[i + 1], y: ys[i + 1] },
    );
    if (d < minD) minD = d;
  }
  return minD;
}

export function distSegmentToTraceSegment(
  a: Point,
  b: Point,
  seg: Row,
): number | null {
  const st = Number(seg.segment_type || 1);
  const x1 = Number(seg.x1_mm);
  const y1 = Number(seg.y1_mm);
  const x2 = Number(seg.x2_mm);
  const y2 = Number(seg.y2_mm);
  const cx = Number(seg.cx_mm);
  const cy = Number(seg.cy_mm);
  const cw = Number(seg.clockwise) !== 0;

  if (st === 0 || st === 1) {
    return segmentDistance(a, b, { x: x1, y: y1 }, { x: x2, y: y2 });
  }
  if (st === 2 || (st === 3 && !hasEllipticParams(seg.raw_geom_json))) {
    const { r1, r2, r, a0, delta } = arcSweep(x1, y1, x2, y2, cx, cy, cw);
    if (r <= 1e-9) {
      return segmentDistance(a, b, { x: x1, y: y1 }, { x: x2, y: y2 });
    }
    const steps = 64;
    const xs = new Array<number>(steps + 1);
    const ys = new Array<number>(steps + 1);
    for (let i = 0; i <= steps; i++) {
      const ang = a0 + (delta * i) / steps;
      xs[i] = cx + r * Math.cos(ang);
      ys[i] = cy + r * Math.sin(ang);
    }
    xs[0] = x1;
    ys[0] = y1;
    xs[steps] = x2;
    ys[steps] = y2;
    const minD = segmentToPolylineDistance(a, b, xs, ys);
    const err =
      r * (1 - Math.cos(Math.abs(delta) / (2 * steps))) + Math.abs(r1 - r2);
    return Math.max(0, minD - err);
  }
  if (st === 4) {
    const steps = 64;
    const poly = bezier2Points(x1, y1, cx, cy, x2, y2, steps);
    const err =
      Math.hypot(x1 - 2 * cx + x2, y1 - 2 * cy + y2) / (4 * steps * steps);
    return Math.max(0, segmentToPolylineDistance(a, b, poly.xs, poly.ys) - err);
  }
  if (st === 5) {
    const steps = 64;
    const c2 = parseControl2(seg.raw_geom_json);
    const c2x = c2?.c2x ?? cx;
    const c2y = c2?.c2y ?? cy;
    const poly = bezier3Points(x1, y1, cx, cy, c2x, c2y, x2, y2, steps);
    const err =
      (3 *
        Math.max(
          Math.hypot(x1 - 2 * cx + c2x, y1 - 2 * cy + c2y),
          Math.hypot(cx - 2 * c2x + x2, cy - 2 * c2y + y2),
        )) /
      (4 * steps * steps);
    return Math.max(0, segmentToPolylineDistance(a, b, poly.xs, poly.ys) - err);
  }
  return null;
}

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
