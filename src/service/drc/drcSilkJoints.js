"use strict";

const { pointSeg } = require("./drcGeometry");

// AD 丝印按 10 nm 绘图网格存储。下面的误差仅用于验证轮廓，不改变 DRC 间距。
const GRID = 10;
const ARC_END = 10 * GRID;
const CELL = 50 * GRID;
const dot = (a, b) => a.dx * b.dx + a.dy * b.dy;
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

// 仅索引同面同封装的端点。超过三个候选即为歧义，避免密集重叠点的二次扫描。
function indexEnds(strokes) {
  const bins = new Map();
  const ends = [];
  for (const stroke of strokes) {
    const part = stroke.shape.parts[0];
    const [a, b] = stroke.silkEnds.map(([x, y]) => ({ x, y, stroke, part }));
    const len = distance(a, b);
    for (const p of [a, b]) {
      const q = p === a ? b : a;
      const key = Math.floor(p.x / CELL) + ":" + Math.floor(p.y / CELL);
      if (!bins.has(key)) bins.set(key, []);
      bins.get(key).push(p);
      ends.push(p);
      p.other = q;
      p.len = len;
      p.line = stroke.silkLine && part.t === "cap" && len > 0;
      p.dx = (q.x - p.x) / (len || 1);
      p.dy = (q.y - p.y) / (len || 1);
      p.first = p === a;
    }
  }
  function near(x, y, tolerance) {
    if (!Number.isSafeInteger(Math.round(x)) || !Number.isSafeInteger(Math.round(y))) return [];
    const hits = [];
    for (let i = Math.floor((x - tolerance) / CELL); i <= Math.floor((x + tolerance) / CELL); i++) {
      for (let j = Math.floor((y - tolerance) / CELL); j <= Math.floor((y + tolerance) / CELL); j++) {
        const bin = bins.get(i + ":" + j);
        if (!bin) continue;
        for (const p of bin) {
          if (Math.hypot(x - p.x, y - p.y) <= tolerance) hits.push(p);
          if (hits.length > 3) return hits;
        }
      }
    }
    return hits;
  }
  return { ends, near };
}

// 开弧只认可沿切线向外延伸的直线，且弧的实际圆心、端点和扫角一致。
function tangent(line, end) {
  const arc = end.part;
  if (!line.line || arc.t !== "arc" || line.part.r !== arc.r || !end.len ||
      Math.abs(arc.sweep) > Math.PI / 2 + 0.001 || arc.radius <= arc.r) return false;
  const angle = arc.start + (end.first ? 0 : arc.sweep);
  const sign = Math.sign(arc.sweep) * (end.first ? 1 : -1);
  const x = Math.cos(angle), y = Math.sin(angle);
  return Math.hypot(arc.cx + x * arc.radius - line.x, arc.cy + y * arc.radius - line.y) <= ARC_END &&
    sign * (line.dx * y - line.dy * x) >= 0.999999;
}

// 对交替留空的圆角，按首弦与切线预测另一端。必须匹配全部等角样点，
// 包括另一条切线。任一缺笔、重复、分叉、变宽或偏离圆周均放弃识别。
function sampledCorner(start, anchor, near) {
  if (start.len > start.part.r || start.len < CELL || anchor.len <= start.len ||
      anchor.part.r !== start.part.r) return;
  const turn = Math.atan2(anchor.dy * start.dx - anchor.dx * start.dy, -dot(start, anchor));
  const n = Math.round(Math.PI / (4 * Math.abs(turn)));
  // 奇数个区间，至少四条实弦。控制端点量化误差对小转角的放大。
  if (n < 7 || n > 63 || n % 2 !== 1) return;
  const step = Math.sign(turn) * Math.PI / (2 * n);
  const radius = start.len / (2 * Math.sin(Math.abs(step) / 2));
  const ux = -anchor.dx, uy = -anchor.dy;
  const vx = -uy * Math.sign(turn), vy = ux * Math.sign(turn);
  const last = near(start.x + radius * (ux + vx), start.y + radius * (uy + vy), CELL);
  if (last.length !== 2) return;
  const stop = last.find(e => e.line && Math.abs(e.len - start.len) <= 3 * GRID);
  if (!stop) return;
  const tail = stop === last[0] ? last[1] : last[0];
  if (!tail.line || tail.len <= stop.len || tail.part.r !== start.part.r ||
      distance(tail, stop) !== 0 || tail.dx * vx + tail.dy * vy < 0.999999) return;
  const dx = stop.x - start.x, dy = stop.y - start.y;
  const r = Math.hypot(dx, dy) / Math.SQRT2;
  if (Math.hypot(dx - r * (ux + vx), dy - r * (uy + vy)) > 3 * GRID) return;
  // 逐对匹配实弦的两端，空隙和实弦各占一个等角区间。
  function sample(k) {
    if (k === 0) return start;
    if (k === n) return stop;
    const u = r * Math.sin(k * Math.abs(step)), v = r * (1 - Math.cos(k * step));
    const hits = near(start.x + u * ux + v * vx, start.y + u * uy + v * vy, 3 * GRID);
    return hits.length === 1 ? hits[0] : undefined;
  }
  const parts = [];
  for (let i = 0; i < n; i += 2) {
    const p = sample(i);
    if (!p?.line || p.part.r !== start.part.r || sample(i + 1) !== p.other) return;
    parts.push(p);
  }
  return { parts, tail };
}

// 只延伸到切线接头之后的第一条共线长边。短线若从接头出发且完全
// 包含在切线中，保留该对叠线的报告，但不重复报告它与同一圆角的接触。
function extendBorder(side, near, link) {
  const end = side.other;
  const hits = near(end.x, end.y, 0).filter(p => p !== end);
  if (!hits.length || hits.length > 2 || hits.some(p => !p.line || p.part.r !== side.part.r)) return [];
  const next = hits.find(p => dot(p, side) > 0.999999);
  if (!next) return [];
  if (hits.length === 2) {
    const sub = hits.find(p => p !== next);
    if (sub.len >= side.len || dot(sub, end) < 1 - 1e-12) return [];
    link(next.stroke, sub.stroke);
    link(next.stroke, side.stroke);
  }
  return hits;
}

// 有些封装标记用闭合外框和两组正交排线绘出实心图案。只在同笔宽的
// 全部直线恰好构成一个凸四边形和完整排线时识别，其他宽度的外框仍需检查。
function filledMarks(ends, near, marks) {
  const widths = new Map();
  for (const p of ends) {
    if (!p.first || !p.line) continue;
    if (!widths.has(p.part.r)) widths.set(p.part.r, []);
    widths.get(p.part.r).push(p);
  }
  for (const [r, lines] of widths) {
    if (lines.length < 12) continue;
    const degree = p => near(p.x, p.y, 0).length;
    const frame = lines.filter(p => degree(p) === 2 && degree(p.other) === 2);
    if (frame.length !== 4) continue;
    const loop = [frame[0]];
    while (loop.length < 4) {
      const last = loop.at(-1).other;
      const next = near(last.x, last.y, 0).find(q => q !== last);
      if (!next || !frame.some(e => e.stroke === next.stroke) || loop.some(e => e.stroke === next.stroke)) break;
      loop.push(next);
    }
    if (loop.length !== 4 || distance(loop[0], loop[3].other) !== 0) continue;
    const turns = loop.map((p, i) => {
      const q = loop[(i + 1) % 4];
      return p.dx * q.dy - p.dy * q.dx;
    });
    if (!turns.every(t => t > 0) && !turns.every(t => t < 0)) continue;
    const edgeAt = p => frame.find(e =>
      pointSeg(p.x, p.y, e.x, e.y, e.other.x, e.other.y).d <= 2 * GRID);
    const xs = [], ys = [];
    const valid = lines.every(p => {
      if (frame.includes(p)) return true;
      if (degree(p) !== 1 || degree(p.other) !== 1) return false;
      const a = edgeAt(p), b = edgeAt(p.other);
      if (!a || !b || a === b) return false;
      if (p.dx === 0) xs.push(p.x);
      else if (p.dy === 0) ys.push(p.y);
      else return false;
      return true;
    });
    function regular(coords, axis) {
      if (coords.length < 4) return false;
      coords.sort((a, b) => a - b);
      const bounds = loop.map(p => p[axis]);
      const pitch = 2 * r;
      // 从一侧排到另一侧，不把局部相交的等距线阵当成整个实心标记。
      return coords[0] - Math.min(...bounds) <= pitch + 2 * GRID &&
        Math.max(...bounds) - coords.at(-1) <= pitch + 2 * GRID &&
        coords.every((v, i) => !i || Math.abs(v - coords[i - 1] - pitch) <= 2 * GRID);
    }
    if (valid && regular(xs, "x") && regular(ys, "y")) {
      for (const p of lines) marks.set(p.stroke, frame);
    }
  }
}

function outlineJoints(items) {
  const marks = new Map();
  const groups = new Map(), links = new Map();
  for (const a of items) {
    if (!a.silkComponent) continue;
    if (!groups.has(a.silkComponent)) groups.set(a.silkComponent, []);
    groups.get(a.silkComponent).push(a);
  }
  function link(a, b) {
    if (!links.has(a)) links.set(a, new Set());
    links.get(a).add(b);
  }
  for (const strokes of groups.values()) {
    const { ends, near } = indexEnds(strokes);
    filledMarks(ends, near, marks);
    for (const p of ends) {
      if (!p.line) continue;
      const hits = near(p.x, p.y, ARC_END);
      if (hits.length !== 2) continue;
      const q = hits[0] === p ? hits[1] : hits[0];
      if (q.stroke === p.stroke) continue;
      if (tangent(p, q)) link(p.stroke, q.stroke);
      if (!q.line || distance(p, q) > 1e-6) continue;
      // 两条直线仍须严格共端点。允许笔宽相差 0.5%，直角误差不超过
      // 三个绘图格且方向余弦偏差不超过 0.0001，拒绝回折和重叠。
      const delta = Math.abs(p.part.r - q.part.r);
      if (delta <= 0.005 * Math.min(p.part.r, q.part.r) &&
          dot(p, q) <= Math.min(0.0001, 3 * GRID / Math.min(p.len, q.len))) link(p.stroke, q.stroke);
      const corner = sampledCorner(p, q, near);
      if (!corner) continue;
      const borders = [q, corner.tail, ...extendBorder(q, near, link), ...extendBorder(corner.tail, near, link)];
      for (const a of corner.parts) {
        for (const b of corner.parts) link(a.stroke, b.stroke);
        for (const b of borders) link(a.stroke, b.stroke);
      }
    }
  }
  return (a, b) => (marks.has(a) && marks.get(a) === marks.get(b)) || links.get(a)?.has(b) || links.get(b)?.has(a);
}

module.exports = { outlineJoints };
