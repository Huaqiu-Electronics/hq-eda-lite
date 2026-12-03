import C from './vendor/clipper.cjs';
import { child, fail, number, point, value } from './common.js';

// Plot custom contours on a 1 nm grid. Arc sagitta is bounded by 0.25 µm.
const GRID = 1_000_000;
const SAGITTA = 0.00025;
const TURN = 2 * Math.PI;

function integerPath(points, node) {
  return points.map(([x, y]) => {
    if (Math.max(Math.abs(x), Math.abs(y)) > 1_000_000 || !Number.isFinite(x + y)) {
      fail(node, 'Pad contour coordinate outside the supported range');
    }
    return { X: Math.round(x * GRID), Y: Math.round(y * GRID) };
  });
}

function arcPoints(center, radius, start, sweep, node) {
  if (!(radius > 0)) fail(node, 'Pad arc or circle has zero radius');
  const step = Math.min(Math.PI / 8, 2 * Math.acos(Math.max(-1, 1 - SAGITTA / radius)));
  const count = Math.ceil(Math.abs(sweep) / step);
  if (!(count > 0 && count <= 100_000)) fail(node, 'Pad arc exceeds supported precision range');
  return Array.from({ length: count + 1 }, (_, i) => {
    const a = start + sweep * i / count;
    return [center[0] + radius * Math.cos(a), center[1] + radius * Math.sin(a)];
  });
}

function readPoint(node, key) {
  const item = child(node, key);
  if (!item || item.values.length < 2) fail(node, 'Missing pad primitive point ' + key);
  return point(item);
}

function arcThrough(node) {
  const a = readPoint(node, 'start'), b = readPoint(node, 'mid'), c = readPoint(node, 'end');
  const u = b[0] - a[0], v = b[1] - a[1], x = c[0] - a[0], y = c[1] - a[1];
  const det = 2 * (u * y - v * x);
  if (Math.abs(det) < 1e-14) fail(node, 'Collinear points in pad arc');
  const d1 = u * u + v * v, d2 = x * x + y * y;
  const center = [a[0] + (d1 * y - v * d2) / det, a[1] + (u * d2 - d1 * x) / det];
  const angle = p => Math.atan2(p[1] - center[1], p[0] - center[0]);
  const positive = a => (a + TURN) % TURN;
  const ccw = positive(angle(c) - angle(a));
  const sweep = positive(angle(b) - angle(a)) < ccw ? ccw : ccw - TURN;
  const points = arcPoints(center, Math.hypot(a[0] - center[0], a[1] - center[1]), angle(a), sweep, node);
  points[0] = a;
  points[points.length - 1] = c;
  return points;
}

function boundsOfRect(a, b) {
  return [a, [b[0], a[1]], b, [a[0], b[1]]];
}

function polygonPoints(node) {
  const pts = child(node, 'pts');
  if (!pts) fail(node, 'Missing custom polygon points');
  const points = [];
  for (const p of pts.children) {
    if (p.key === 'xy') points.push(point(p));
    else if (p.key === 'arc') points.push(...arcThrough(p));
    else fail(p, 'Unsupported custom polygon segment ' + p.key);
  }
  if (points.length < 3) fail(node, 'Custom pad polygon has fewer than three points');
  return points;
}

function normalizeFilled(points, node) {
  const path = integerPath(points, node);
  if (!C.Clipper.Orientation(path)) path.reverse();
  return path;
}

function offsetPaths(paths, margin, endType = C.EndType.etClosedPolygon) {
  const offset = new C.ClipperOffset(2, SAGITTA * GRID);
  offset.AddPaths(paths, C.JoinType.jtRound, endType);
  const result = [];
  offset.Execute(result, margin * GRID);
  return result;
}

function circlePath(center, radius, node) {
  return arcPoints(center, radius, 0, TURN, node).slice(0, -1);
}

function primitive(node) {
  const geometryFields = {
    gr_rect: ['start','end'], gr_circle: ['center','end'], gr_poly: ['pts'],
    gr_arc: ['start','mid','end'], gr_line: ['start','end'],
  };
  const fields = geometryFields[node.key];
  if (!fields) fail(node, 'Unsupported custom pad primitive ' + node.key);
  for (const item of node.children) {
    if (!fields.includes(item.key) && !['width','fill','uuid','tstamp'].includes(item.key)) {
      fail(item, 'Unsupported custom pad primitive field ' + item.key);
    }
  }
  let closed = true;
  let pts;
  switch (node.key) {
    case 'gr_rect':
      pts = boundsOfRect(readPoint(node, 'start'), readPoint(node, 'end'));
      break;
    case 'gr_circle': {
      const center = readPoint(node, 'center'), end = readPoint(node, 'end');
      pts = circlePath(center, Math.hypot(end[0] - center[0], end[1] - center[1]), node);
      break;
    }
    case 'gr_poly': pts = polygonPoints(node); break;
    case 'gr_arc': pts = arcThrough(node); closed = false; break;
    case 'gr_line': pts = [readPoint(node, 'start'), readPoint(node, 'end')]; closed = false; break;
    default: fail(node, 'Unsupported custom pad primitive ' + node.key);
  }
  const width = number(child(node, 'width'), 0, 0);
  if (width < 0) fail(node, 'Negative custom primitive stroke');
  const fillValue = value(child(node, 'fill'), 0, node.key === 'gr_poly' ? 'yes' : 'no');
  if (!['yes', 'no', 'solid', 'none'].includes(fillValue)) fail(node, 'Unsupported custom pad fill ' + fillValue);
  const filled = closed && (fillValue === 'yes' || fillValue === 'solid');
  if (!filled && !width) fail(node, 'Custom pad primitive has no filled area or stroke');
  const paths = filled ? [normalizeFilled(pts, node)] : [];
  if (width > 0) {
    const stroke = offsetPaths([integerPath(pts, node)], width / 2,
      closed ? C.EndType.etClosedLine : C.EndType.etOpenRound);
    paths.push(...stroke);
  }
  return paths;
}

function toMillimeters(paths) {
  return paths.map(path => path.map(p => [p.X / GRID, p.Y / GRID]));
}

export function customPadContours(node, width, height) {
  const options = child(node, 'options');
  for (const field of options?.children ?? []) {
    if (!['clearance','anchor'].includes(field.key)) fail(field, 'Unsupported custom pad option ' + field.key);
    if (field.key === 'clearance' && value(field) !== 'outline') fail(field, 'Unsupported custom pad clearance ' + value(field));
  }
  const anchor = value(child(options, 'anchor'), 0, 'circle');
  let base;
  if (anchor === 'circle') {
    if (width !== height) fail(node, 'Circular custom pad anchor has unequal dimensions');
    base = circlePath([0, 0], width / 2, node);
  } else if (anchor === 'rect') {
    base = boundsOfRect([-width / 2, -height / 2], [width / 2, height / 2]);
  } else fail(node, 'Unsupported custom pad anchor ' + anchor);
  const solids = [normalizeFilled(base, node)];
  for (const p of child(node, 'primitives')?.children ?? []) solids.push(...primitive(p));
  const clip = new C.Clipper();
  clip.AddPaths(solids, C.PolyType.ptSubject, true);
  const contours = [];
  if (!clip.Execute(C.ClipType.ctUnion, contours, C.PolyFillType.pftNonZero, C.PolyFillType.pftNonZero) || !contours.length) {
    fail(node, 'Custom pad has no writable copper area');
  }
  return toMillimeters(contours);
}

export function offsetContours(contours, margin, node) {
  if (!margin) return contours;
  return toMillimeters(offsetPaths(contours.map(path => integerPath(path, node)), margin));
}

export function trapezoidContours(node, w, h) {
  const delta = child(node, 'rect_delta');
  const dx = number(delta, 0, 0) / 2, dy = number(delta, 1, 0) / 2;
  if (Math.abs(dx) >= h / 2 || Math.abs(dy) >= w / 2) fail(node, 'Invalid pad trapezoid delta');
  const corners = [[-w / 2 + dy, h / 2 + dx], [-w / 2 - dy, -h / 2 - dx],
    [w / 2 + dy, -h / 2 + dx], [w / 2 - dy, h / 2 - dx]];
  return toMillimeters([normalizeFilled(corners, node)]);
}

export function pathData(contours) {
  return contours.map(path => path.map(([x, y], i) =>
    (i === 0 ? 'M' : 'L') + Number(x.toFixed(6)) + ' ' + Number(y.toFixed(6))).join(' ') + ' Z').join(' ');
}

export function mixedCornerContours(node, width, height, radius, chamfer, selected) {
  const corners = [
    ['bottom_right', 1, -1, -Math.PI / 2], ['top_right', 1, 1, 0],
    ['top_left', -1, 1, Math.PI / 2], ['bottom_left', -1, -1, Math.PI],
  ];
  const pts = [];
  for (const [name, sx, sy, angle] of corners) {
    const cut = selected.includes(name);
    const r = cut ? chamfer : radius;
    const tip = [sx * width / 2, sy * height / 2];
    if (!r) { pts.push(tip); continue; }
    const center = [tip[0] - sx * r, tip[1] - sy * r];
    if (cut) {
      for (const a of [angle, angle + Math.PI / 2]) pts.push([center[0] + r * Math.cos(a), center[1] + r * Math.sin(a)]);
    } else pts.push(...arcPoints(center, r, angle, Math.PI / 2, node));
  }
  return toMillimeters([normalizeFilled(pts, node)]);
}

export function bounds(contours) {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const path of contours) for (const [x, y] of path) {
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  return { MinX: minX, MinY: minY, Width: maxX - minX, Height: maxY - minY };
}
