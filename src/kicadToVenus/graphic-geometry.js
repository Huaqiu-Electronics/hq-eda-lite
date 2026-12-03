import { child, fail, point } from './common.js';

export const fmt = n => String(Number(n.toFixed(9)));
export const pair = p => p.map(fmt).join(' ');
export const equal = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) <= 1e-8;

export function xy(node, key) {
  const coordinate = child(node, key);
  if (!coordinate || coordinate.values.length < 2) fail(node, 'Missing ' + key + ' coordinates', 'INVALID_GEOMETRY');
  return point(coordinate);
}

function angle(center, p) {
  return (Math.atan2(p[1] - center[1], p[0] - center[0]) * 180 / Math.PI + 360) % 360;
}

export function arcThrough(node) {
  const start = xy(node, 'start'), mid = xy(node, 'mid'), end = xy(node, 'end');
  const ax = mid[0] - start[0], ay = mid[1] - start[1];
  const bx = end[0] - start[0], by = end[1] - start[1];
  const cross = ax * by - ay * bx;
  if (Math.abs(cross) <= 1e-12 * Math.hypot(ax, ay) * Math.hypot(bx, by))
    fail(node, 'An arc requires three distinct non-collinear points', 'INVALID_GEOMETRY');
  const qa = (ax * ax + ay * ay) / 2, qb = (bx * bx + by * by) / 2;
  const origin = [start[0] + (qa * by - qb * ay) / cross, start[1] + (ax * qb - bx * qa) / cross];
  const radius = Math.hypot(start[0] - origin[0], start[1] - origin[1]);
  const startAngle = angle(origin, start), endAngle = angle(origin, end);
  const ccw = cross > 0;
  const sweep = ((ccw ? endAngle - startAngle : startAngle - endAngle) + 360) % 360;
  return { start, end, origin, radius, startAngle, endAngle, ccw, sweep };
}

export function includeBox(ctx, a, b, margin = 0) {
  ctx.include(Math.min(a[0], b[0]) - margin, Math.min(a[1], b[1]) - margin);
  ctx.include(Math.max(a[0], b[0]) + margin, Math.max(a[1], b[1]) + margin);
}

export function includeArc(ctx, arc, margin = 0) {
  includeBox(ctx, arc.start, arc.end, margin);
  for (const [degree, x, y] of [[0, 1, 0], [90, 0, 1], [180, -1, 0], [270, 0, -1]]) {
    const offset = ((arc.ccw ? degree - arc.startAngle : arc.startAngle - degree) + 360) % 360;
    if (offset <= arc.sweep) {
      const p = [arc.origin[0] + arc.radius * x, arc.origin[1] + arc.radius * y];
      includeBox(ctx, p, p, margin);
    }
  }
}

function arcCommand(arc, reverse = false) {
  const r = fmt(arc.radius);
  return ['A', r, r, '0', Number(arc.sweep > 180), Number(reverse ? !arc.ccw : arc.ccw),
    pair(reverse ? arc.start : arc.end)].join(' ');
}

export function polygonPath(node, pts, ctx, margin = 0) {
  if (!pts || !pts.children.length) fail(node, 'Polygon has no vertices', 'INVALID_GEOMETRY');
  const vertices = [];
  const commands = [];
  let current;
  let hasArc = false;
  function to(p) {
    if (current && equal(current, p)) return;
    commands.push((current ? 'L ' : 'M ') + pair(p));
    vertices.push(p);
    includeBox(ctx, p, p, margin);
    current = p;
  }
  for (const item of pts.children) {
    if (item.key === 'xy') {
      to(point(item));
    } else if (item.key === 'arc') {
      const arc = arcThrough(item);
      hasArc = true;
      to(arc.start);
      commands.push(arcCommand(arc));
      current = arc.end;
      vertices.push(current);
      includeArc(ctx, arc, margin);
    } else {
      fail(item, 'Unsupported polygon segment: ' + item.key);
    }
  }
  if ((!hasArc && new Set(vertices.map(pair)).size < 3) || vertices.length < 2)
    fail(node, 'Polygon has too few vertices', 'INVALID_GEOMETRY');
  if (!hasArc) {
    // Venus accepts vertices local to OriginX/Y; with zero origin they are already absolute.
    return { type: 'Polygon', attrs: { Points: vertices.map(p => p.map(fmt).join(', ')).join(' ') } };
  }
  return { type: 'Path', attrs: { D: commands.join(' ') + ' Z' } };
}

export function courtyardEdge(node, ctx) {
  if (node.key === 'fp_arc') {
    const arc = arcThrough(node);
    includeArc(ctx, arc);
    return { node, start: arc.start, end: arc.end, command: reverse => arcCommand(arc, reverse) };
  }
  const start = xy(node, 'start'), end = xy(node, 'end');
  if (equal(start, end)) fail(node, 'Zero-length courtyard edge', 'INVALID_GEOMETRY');
  includeBox(ctx, start, end);
  return { node, start, end, command: reverse => 'L ' + pair(reverse ? start : end) };
}

export function courtyardLoops(edges) {
  const pending = new Set(edges);
  const paths = [];
  while (pending.size) {
    const first = pending.values().next().value;
    pending.delete(first);
    let current = first.end;
    const path = ['M ' + pair(first.start), first.command(false)];
    while (!equal(current, first.start)) {
      const matches = Array.from(pending).filter(edge => equal(current, edge.start) || equal(current, edge.end));
      if (matches.length !== 1) fail(first.node, 'Courtyard edges must form closed, unbranched loops');
      const edge = matches[0], reverse = equal(current, edge.end);
      path.push(edge.command(reverse));
      current = reverse ? edge.start : edge.end;
      pending.delete(edge);
    }
    paths.push(path.join(' ') + ' Z');
  }
  return paths.join(' ');
}
