/**
 * @file drcGeometry.js
 * @brief DRC 间距计算使用的纯几何：胶囊（线段 + 半径）与多边形（外环 + 孔）的精确最小距离。
 *
 * 对应 V5 `GeometryKernel::distance`：返回两个导体铜区的空气间距以及各自的最近点。
 * 所有坐标单位为 DBU（1 mm = 1e6 DBU），与数据库一致；重叠时距离为 0。
 *
 * 形状（Shape）= 若干 Part 的并集：
 *   - { t: "cap", ax, ay, bx, by, r }   胶囊：线段 AB 向外扩 r（过孔/圆焊盘 A==B；走线/长圆焊盘 A!=B）
 *   - { t: "poly", rings: Ring[], holes: Ring[] }  多边形：外环集合 + 孔集合，Ring = [{x,y}, ...]
 */

"use strict";

const { arcFromThreePoints } = require("../../geometry/traceArc");
const { arcDistance } = require("./arcDistance");

/** @param {number} a @param {number} b */
const min = Math.min;
const max = Math.max;

/**
 * 点到线段最近点。
 * @returns {{ d: number, x: number, y: number }}
 */
function pointSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = 0;
  if (len2 > 0) {
    t = ((px - ax) * dx + (py - ay) * dy) / len2;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
  }
  const x = ax + dx * t;
  const y = ay + dy * t;
  return { d: Math.hypot(px - x, py - y), x, y };
}

/**
 * 线段求交；相交返回交点。
 * @returns {{ x: number, y: number }|null}
 */
function segIntersect(ax, ay, bx, by, cx, cy, dx, dy) {
  const rX = bx - ax;
  const rY = by - ay;
  const sX = dx - cx;
  const sY = dy - cy;
  const den = rX * sY - rY * sX;
  if (den === 0) return null; // 平行或共线：由端点最近距离覆盖
  const qpx = cx - ax;
  const qpy = cy - ay;
  const t = (qpx * sY - qpy * sX) / den;
  const u = (qpx * rY - qpy * rX) / den;
  if (t < 0 || t > 1 || u < 0 || u > 1) return null;
  return { x: ax + t * rX, y: ay + t * rY };
}

/**
 * 线段与线段最小距离及最近点对。
 * @returns {{ d: number, ax: number, ay: number, bx: number, by: number }}
 */
function segSeg(a1x, a1y, a2x, a2y, b1x, b1y, b2x, b2y) {
  const hit = segIntersect(a1x, a1y, a2x, a2y, b1x, b1y, b2x, b2y);
  if (hit) return { d: 0, ax: hit.x, ay: hit.y, bx: hit.x, by: hit.y };
  let best = null;
  const take = (d, ax, ay, bx, by) => {
    if (best === null || d < best.d) best = { d, ax, ay, bx, by };
  };
  let r = pointSeg(a1x, a1y, b1x, b1y, b2x, b2y);
  take(r.d, a1x, a1y, r.x, r.y);
  r = pointSeg(a2x, a2y, b1x, b1y, b2x, b2y);
  take(r.d, a2x, a2y, r.x, r.y);
  r = pointSeg(b1x, b1y, a1x, a1y, a2x, a2y);
  take(r.d, r.x, r.y, b1x, b1y);
  r = pointSeg(b2x, b2y, a1x, a1y, a2x, a2y);
  take(r.d, r.x, r.y, b2x, b2y);
  return best;
}

/**
 * 多边形边索引：把外环 + 孔的所有边放进均匀网格，间距查询与点在面内判断只访问附近的边，
 * 大铜皮（十万级顶点）也能毫秒级完成。结果缓存在 poly._idx。
 */
function polyIndex(poly) {
  if (poly._idx) return poly._idx;
  const edges = [];
  const edgeRing = [];
  const ringHole = [];
  let ringId = 0;
  const pushRing = (ring, hole) => {
    if (!ring || ring.length < 2) return;
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % ring.length];
      edges.push(a.x, a.y, b.x, b.y);
      edgeRing.push(ringId);
    }
    ringHole.push(hole ? 1 : 0);
    ringId++;
  };
  for (const r of poly.rings) pushRing(r, false);
  for (const r of poly.holes) pushRing(r, true);

  const n = edgeRing.length;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (let i = 0; i < edges.length; i += 2) {
    const x = edges[i];
    const y = edges[i + 1];
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  if (!n) {
    x0 = y0 = 0;
    x1 = y1 = 1;
  }
  const w = Math.max(x1 - x0, 1);
  const h = Math.max(y1 - y0, 1);
  // 约每格 4 条边；每轴格数限制在 [1, 1024]。
  const cell = Math.max(Math.sqrt((w * h * 4) / Math.max(n, 1)), Math.max(w, h) / 1024, 1);
  const nx = Math.max(1, Math.min(1024, Math.ceil(w / cell)));
  const ny = Math.max(1, Math.min(1024, Math.ceil(h / cell)));
  const cw = w / nx;
  const ch = h / ny;
  const cells = new Array(nx * ny);
  for (let e = 0; e < n; e++) {
    const k = e * 4;
    const ex0 = Math.min(edges[k], edges[k + 2]);
    const ex1 = Math.max(edges[k], edges[k + 2]);
    const ey0 = Math.min(edges[k + 1], edges[k + 3]);
    const ey1 = Math.max(edges[k + 1], edges[k + 3]);
    const cx0 = Math.max(0, Math.min(nx - 1, Math.floor((ex0 - x0) / cw)));
    const cx1 = Math.max(0, Math.min(nx - 1, Math.floor((ex1 - x0) / cw)));
    const cy0 = Math.max(0, Math.min(ny - 1, Math.floor((ey0 - y0) / ch)));
    const cy1 = Math.max(0, Math.min(ny - 1, Math.floor((ey1 - y0) / ch)));
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const c = cy * nx + cx;
        (cells[c] || (cells[c] = [])).push(e);
      }
    }
  }
  const idx = { edges, edgeRing, ringHole, n, x0, y0, x1, y1, nx, ny, cw, ch, cells, stamp: new Int32Array(n), mark: 0 };
  poly._idx = idx;
  return idx;
}

/** 遍历与窗口相交的边（每条边只回调一次）；回调返回 true 则提前结束。 */
function queryEdges(idx, wx0, wy0, wx1, wy1, fn) {
  if (!idx.n || wx1 < idx.x0 || wx0 > idx.x1 || wy1 < idx.y0 || wy0 > idx.y1) return;
  const { nx, ny, cw, ch, cells, edges, stamp } = idx;
  const cx0 = Math.max(0, Math.min(nx - 1, Math.floor((wx0 - idx.x0) / cw)));
  const cx1 = Math.max(0, Math.min(nx - 1, Math.floor((wx1 - idx.x0) / cw)));
  const cy0 = Math.max(0, Math.min(ny - 1, Math.floor((wy0 - idx.y0) / ch)));
  const cy1 = Math.max(0, Math.min(ny - 1, Math.floor((wy1 - idx.y0) / ch)));
  const mark = ++idx.mark;
  for (let cy = cy0; cy <= cy1; cy++) {
    for (let cx = cx0; cx <= cx1; cx++) {
      const list = cells[cy * nx + cx];
      if (!list) continue;
      for (let q = 0; q < list.length; q++) {
        const e = list[q];
        if (stamp[e] === mark) continue;
        stamp[e] = mark;
        const k = e * 4;
        if (fn(edges[k], edges[k + 1], edges[k + 2], edges[k + 3]) === true) return;
      }
    }
  }
}

/** 点在多边形铜面内：落入任一外环且不在任一孔内（水平射线只扫描所在网格行）。 */
function inPoly(px, py, poly) {
  const idx = polyIndex(poly);
  if (!idx.n || px < idx.x0 || px > idx.x1 || py < idx.y0 || py > idx.y1) return false;
  const { nx, ny, cw, ch, cells, edges, edgeRing, ringHole, stamp } = idx;
  const cy = Math.max(0, Math.min(ny - 1, Math.floor((py - idx.y0) / ch)));
  const cx0 = Math.max(0, Math.min(nx - 1, Math.floor((px - idx.x0) / cw)));
  const mark = ++idx.mark;
  const parity = new Map();
  for (let cx = cx0; cx < nx; cx++) {
    const list = cells[cy * nx + cx];
    if (!list) continue;
    for (let q = 0; q < list.length; q++) {
      const e = list[q];
      if (stamp[e] === mark) continue;
      stamp[e] = mark;
      const k = e * 4;
      const xi = edges[k];
      const yi = edges[k + 1];
      const xj = edges[k + 2];
      const yj = edges[k + 3];
      if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) {
        const r = edgeRing[e];
        parity.set(r, !parity.get(r));
      }
    }
  }
  let inOuter = false;
  for (const [r, odd] of parity) {
    if (!odd) continue;
    if (ringHole[r]) return false;
    inOuter = true;
  }
  return inOuter;
}
/** 弧部件包围盒（精确包含起点、终点及落在弧上的四个主轴极值点）。 */
function arcBox(p) {
  const r = Math.max(0, p.r || 0);
  const rad = Math.max(0, p.radius || 0);
  const TWO_PI = Math.PI * 2;
  let a0 = p.start;
  let sweep = p.sweep;
  if (sweep < 0) {
    a0 += sweep;
    sweep = -sweep;
  }
  const isFull = sweep >= TWO_PI - 1e-14;
  if (isFull) {
    return [p.cx - rad - r, p.cy - rad - r, p.cx + rad + r, p.cy + rad + r];
  }
  let x0 = p.cx + rad * Math.cos(a0);
  let y0 = p.cy + rad * Math.sin(a0);
  let x1 = x0;
  let y1 = y0;
  const ex = p.cx + rad * Math.cos(a0 + sweep);
  const ey = p.cy + rad * Math.sin(a0 + sweep);
  if (ex < x0) x0 = ex;
  if (ex > x1) x1 = ex;
  if (ey < y0) y0 = ey;
  if (ey > y1) y1 = ey;
  for (const ang of [0, Math.PI / 2, Math.PI, (3 * Math.PI) / 2]) {
    let diff = (ang - a0) % TWO_PI;
    if (diff < 0) diff += TWO_PI;
    if (diff <= sweep + 1e-12 || diff >= TWO_PI - 1e-12) {
      const px = p.cx + rad * Math.cos(ang);
      const py = p.cy + rad * Math.sin(ang);
      if (px < x0) x0 = px;
      if (px > x1) x1 = px;
      if (py < y0) y0 = py;
      if (py > y1) y1 = py;
    }
  }
  return [x0 - r, y0 - r, x1 + r, y1 + r];
}

/** 部件 AABB。 */
function partBox(p) {
  if (p._box) return p._box;
  let box;
  if (p.t === "cap") {
    box = [min(p.ax, p.bx) - p.r, min(p.ay, p.by) - p.r, max(p.ax, p.bx) + p.r, max(p.ay, p.by) + p.r];
  } else if (p.t === "arc") {
    box = arcBox(p);
  } else {
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const ring of p.rings) {
      for (const pt of ring) {
        if (pt.x < x0) x0 = pt.x;
        if (pt.x > x1) x1 = pt.x;
        if (pt.y < y0) y0 = pt.y;
        if (pt.y > y1) y1 = pt.y;
      }
    }
    box = [x0, y0, x1, y1];
  }
  p._box = box;
  return box;
}

/** 两 AABB 的最小间隔（重叠为 0）。 */
function boxGap(a, b) {
  const dx = max(0, max(a[0] - b[2], b[0] - a[2]));
  const dy = max(0, max(a[1] - b[3], b[1] - a[3]));
  return Math.hypot(dx, dy);
}

/** 胶囊 - 胶囊。 */
function capCap(a, b) {
  const s = segSeg(a.ax, a.ay, a.bx, a.by, b.ax, b.ay, b.bx, b.by);
  const rr = a.r + b.r;
  if (s.d <= rr) {
    const mx = (s.ax + s.bx) / 2;
    const my = (s.ay + s.by) / 2;
    // 重叠：最近点取两中心线最近点的中点，距离为 0。
    return { d: 0, ax: mx, ay: my, bx: mx, by: my };
  }
  const ux = (s.bx - s.ax) / s.d;
  const uy = (s.by - s.ay) / s.d;
  return {
    d: s.d - rr,
    ax: s.ax + ux * a.r,
    ay: s.ay + uy * a.r,
    bx: s.bx - ux * b.r,
    by: s.by - uy * b.r,
  };
}

/** 胶囊 - 多边形（limit：只关心该距离以内的结果，更远返回 null）。 */
function capPoly(c, poly, limit) {
  const idx = polyIndex(poly);
  if (!idx.n) return null;
  const pad = c.r + (Number.isFinite(limit) ? limit : Math.hypot(idx.x1 - idx.x0, idx.y1 - idx.y0));
  let best = null;
  queryEdges(
    idx,
    Math.min(c.ax, c.bx) - pad,
    Math.min(c.ay, c.by) - pad,
    Math.max(c.ax, c.bx) + pad,
    Math.max(c.ay, c.by) + pad,
    (x1, y1, x2, y2) => {
      const s = segSeg(c.ax, c.ay, c.bx, c.by, x1, y1, x2, y2);
      if (best === null || s.d < best.d) best = s;
      return s.d === 0;
    },
  );
  // 边界与胶囊相交/相触：重叠。
  if (best && best.d <= c.r) return { d: 0, ax: best.bx, ay: best.by, bx: best.bx, by: best.by };
  // 胶囊整体落在铜面内部（边界离得远）：重叠。
  if (inPoly(c.ax, c.ay, poly)) return { d: 0, ax: c.ax, ay: c.ay, bx: c.ax, by: c.ay };
  if (inPoly(c.bx, c.by, poly)) return { d: 0, ax: c.bx, ay: c.by, bx: c.bx, by: c.by };
  if (!best) return null;
  const ux = (best.bx - best.ax) / best.d;
  const uy = (best.by - best.ay) / best.d;
  return { d: best.d - c.r, ax: best.ax + ux * c.r, ay: best.ay + uy * c.r, bx: best.bx, by: best.by };
}

/** 多边形 - 多边形（只关心 limit 以内的结果，更远返回 null）。 */
function polyPoly(a, b, limit) {
  const ia = polyIndex(a);
  const ib = polyIndex(b);
  if (!ia.n || !ib.n) return null;
  // 外环互相包含 → 重叠（每个外环取首顶点探测对方）。
  const probe = (from, to) => {
    for (const ring of from.rings) {
      const pt = ring[0];
      if (pt && inPoly(pt.x, pt.y, to)) return pt;
    }
    return null;
  };
  const inside = probe(a, b) || probe(b, a);
  if (inside) return { d: 0, ax: inside.x, ay: inside.y, bx: inside.x, by: inside.y };

  // 遍历边较少的一方，在另一方索引中只查附近的边。
  const swap = ia.n > ib.n;
  const from = swap ? ib : ia;
  const to = swap ? ia : ib;
  const bound0 = Number.isFinite(limit) ? limit : Math.hypot(Math.max(ia.x1, ib.x1) - Math.min(ia.x0, ib.x0), Math.max(ia.y1, ib.y1) - Math.min(ia.y0, ib.y0));
  let best = null;
  let bound = bound0;
  const { edges, n } = from;
  for (let e = 0; e < n; e++) {
    const k = e * 4;
    const ax1 = edges[k];
    const ay1 = edges[k + 1];
    const ax2 = edges[k + 2];
    const ay2 = edges[k + 3];
    const wx0 = Math.min(ax1, ax2) - bound;
    const wx1 = Math.max(ax1, ax2) + bound;
    const wy0 = Math.min(ay1, ay2) - bound;
    const wy1 = Math.max(ay1, ay2) + bound;
    if (wx1 < to.x0 || wx0 > to.x1 || wy1 < to.y0 || wy0 > to.y1) continue;
    let stop = false;
    queryEdges(to, wx0, wy0, wx1, wy1, (bx1, by1, bx2, by2) => {
      const s = segSeg(ax1, ay1, ax2, ay2, bx1, by1, bx2, by2);
      if (best === null || s.d < best.d) {
        best = s;
        if (s.d < bound) bound = s.d;
        if (s.d === 0) {
          stop = true;
          return true;
        }
      }
      return false;
    });
    if (stop) break;
  }
  if (!best) return null;
  return swap ? { d: best.d, ax: best.bx, ay: best.by, bx: best.ax, by: best.ay } : best;
}

/** 圆弧胶囊 - 多边形（解析圆弧到多边形每条边的精确最小距离 + 内部包含判定）。 */
function arcPoly(arc, poly, limit) {
  const idx = polyIndex(poly);
  if (!idx.n) return null;
  const b = partBox(arc);
  const pad = Number.isFinite(limit) ? limit : Math.hypot(idx.x1 - idx.x0, idx.y1 - idx.y0);
  let best = null;
  queryEdges(
    idx,
    b[0] - pad,
    b[1] - pad,
    b[2] + pad,
    b[3] + pad,
    (x1, y1, x2, y2) => {
      const s = arcDistance(arc, { t: "cap", ax: x1, ay: y1, bx: x2, by: y2, r: 0 });
      if (best === null || s.d < best.d) best = s;
      return s.d === 0;
    },
  );
  if (best && best.d === 0) return best;
  const start = arc.start;
  const mid = arc.start + arc.sweep / 2;
  const end = arc.start + arc.sweep;
  for (const ang of [start, mid, end]) {
    const px = arc.cx + arc.radius * Math.cos(ang);
    const py = arc.cy + arc.radius * Math.sin(ang);
    if (inPoly(px, py, poly)) return { d: 0, ax: px, ay: py, bx: px, by: py };
  }
  return best;
}

/** 两个部件的距离。 */
function partDistance(a, b, limit) {
  if (a.t === "arc" && (b.t === "arc" || b.t === "cap")) return arcDistance(a, b);
  if (a.t === "cap" && b.t === "arc") return arcDistance(a, b);
  if (a.t === "arc" && b.t === "poly") return arcPoly(a, b, limit);
  if (a.t === "poly" && b.t === "arc") {
    const r = arcPoly(b, a, limit);
    return r ? { d: r.d, ax: r.bx, ay: r.by, bx: r.ax, by: r.ay } : null;
  }
  if (a.t === "cap" && b.t === "cap") return capCap(a, b);
  if (a.t === "cap") return capPoly(a, b, limit);
  if (b.t === "cap") {
    const r = capPoly(b, a, limit);
    return r ? { d: r.d, ax: r.bx, ay: r.by, bx: r.ax, by: r.ay } : null;
  }
  return polyPoly(a, b, limit);
}
/**
 * 两个导体形状的最小距离。
 * @param {{parts: object[]}} first
 * @param {{parts: object[]}} second
 * @param {number} limit 超过该距离的部件对不再精算（DBU）；传 Infinity 则全算
 * @returns {{ ok: boolean, d: number, ax: number, ay: number, bx: number, by: number }}
 */
function shapeDistance(first, second, limit = Infinity) {
  let best = null;
  for (const a of first.parts) {
    const boxA = partBox(a);
    for (const b of second.parts) {
      // 部件 AABB 已超出 limit：不可能比当前更近，且调用方只关心 limit 内违例。
      if (boxGap(boxA, partBox(b)) > limit) continue;
      const r = partDistance(a, b, limit);
      if (!r) continue;
      if (best === null || r.d < best.d) {
        best = r;
        if (r.d === 0) return { ok: true, ...best };
      }
    }
  }
  return best ? { ok: true, ...best } : { ok: false, d: Infinity, ax: 0, ay: 0, bx: 0, by: 0 };
}

/**
 * 圆弧采样为折线点（含两端）。
 * @param {number} sx 起点 X
 * @param {number} sy 起点 Y
 * @param {number} ex 终点 X
 * @param {number} ey 终点 Y
 * @param {number} cx 圆心 X
 * @param {number} cy 圆心 Y
 * @param {boolean} clockwise 顺时针（Y 向上坐标系）
 * @param {number} [tol] 弦高容差 DBU
 * @returns {{x:number,y:number}[]}
 */
function arcPoints(sx, sy, ex, ey, cx, cy, clockwise, tol = 150) {
  const r = Math.hypot(sx - cx, sy - cy);
  if (!(r > 0)) return [{ x: sx, y: sy }, { x: ex, y: ey }];
  const TWO_PI = Math.PI * 2;
  const a0 = Math.atan2(sy - cy, sx - cx);
  const a1 = Math.atan2(ey - cy, ex - cx);
  let sweep = a1 - a0;
  while (sweep <= -TWO_PI) sweep += TWO_PI;
  while (sweep > TWO_PI) sweep -= TWO_PI;
  if (clockwise && sweep >= 0) sweep -= TWO_PI;
  else if (!clockwise && sweep <= 0) sweep += TWO_PI;
  const step = Math.max(0.02, 2 * Math.acos(Math.max(0, 1 - tol / r)));
  const n = Math.min(2048, Math.max(2, Math.ceil(Math.abs(sweep) / step)));
  const out = [{ x: sx, y: sy }];
  for (let i = 1; i < n; i++) {
    const a = a0 + (sweep * i) / n;
    out.push({ x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) });
  }
  out.push({ x: ex, y: ey });
  return out;
}

/**
 * 起点 / 弧上中间点 / 终点 三点确定圆弧并采样为折线点（含两端）。
 * 走线段表 trace_segment 的 cx_mm/cy_mm 是圆弧中间点而不是圆心；方向由三点顺序决定。
 * 三点共线或退化微弧时回退为两段直线。
 * @param {number} tol 弦高容差 DBU
 * @returns {{x:number,y:number}[]}
 */
function arcThroughPoints(sx, sy, mx, my, ex, ey, tol = 150) {
  const arc = arcFromThreePoints(sx, sy, mx, my, ex, ey);
  if (!arc) return [{ x: sx, y: sy }, { x: mx, y: my }, { x: ex, y: ey }];
  return arcPoints(sx, sy, ex, ey, arc.cx, arc.cy, arc.sweep < 0, tol);
}

/** 形状 AABB。 */
function shapeBox(shape) {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const p of shape.parts) {
    const b = partBox(p);
    if (b[0] < x0) x0 = b[0];
    if (b[1] < y0) y0 = b[1];
    if (b[2] > x1) x1 = b[2];
    if (b[3] > y1) y1 = b[3];
  }
  return { minX: x0, minY: y0, maxX: x1, maxY: y1 };
}

/** 从形状取样探测点（胶囊端点 / 多边形顶点）。 */
function shapeProbes(shape) {
  const pts = [];
  for (const p of shape.parts || []) {
    if (p.t === "cap") {
      pts.push({ x: p.ax, y: p.ay }, { x: p.bx, y: p.by });
    } else if (p.t === "arc") {
      for (const ang of [p.start, p.start + p.sweep / 2, p.start + p.sweep]) {
        pts.push({ x: p.cx + p.radius * Math.cos(ang), y: p.cy + p.radius * Math.sin(ang) });
      }
    } else if (p.t === "poly") {
      for (const ring of p.rings || []) for (const pt of ring) pts.push(pt);
      for (const ring of p.holes || []) for (const pt of ring) pts.push(pt);
    }
  }
  return pts;
}

/**
 * Route keepout 侵入：材料进入区域内部（相切允许）。
 * 对齐 V5 DrcAreaGeom::intrudes —— 距离为负，或零距离且探测点严格在区域内。
 */
function shapeIntrudes(areaShape, itemShape) {
  const gap = shapeDistance(areaShape, itemShape, Infinity);
  if (!gap.ok) return false;
  if (gap.d < -1e-6) return true;
  if (gap.d > 1e-6) return false;
  for (const part of areaShape.parts || []) {
    if (part.t !== "poly") continue;
    for (const pt of shapeProbes(itemShape)) {
      if (inPoly(pt.x, pt.y, part)) return true;
    }
  }
  return false;
}

/**
 * 形状到另一多边形外环边的最小距离（用于 Keepin 边界净距）。
 * @returns {{ ok: boolean, d: number, ax: number, ay: number, bx: number, by: number }}
 */
function shapeBoundaryDistance(itemShape, areaPoly, limit = Infinity) {
  if (!areaPoly || areaPoly.t !== "poly") return { ok: false, d: Infinity, ax: 0, ay: 0, bx: 0, by: 0 };
  const edges = [];
  for (const ring of areaPoly.rings || []) {
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % ring.length];
      edges.push({ t: "cap", ax: a.x, ay: a.y, bx: b.x, by: b.y, r: 0 });
    }
  }
  if (!edges.length) return { ok: false, d: Infinity, ax: 0, ay: 0, bx: 0, by: 0 };
  return shapeDistance(itemShape, { parts: edges }, limit);
}

/** 形状是否完全落在 keepin 多边形内（探测点均在面内）。 */
function shapeInsidePoly(itemShape, areaPoly) {
  if (!areaPoly || areaPoly.t !== "poly") return false;
  const probes = shapeProbes(itemShape);
  if (!probes.length) return false;
  return probes.every((pt) => inPoly(pt.x, pt.y, areaPoly));
}

module.exports = {
  shapeDistance,
  arcDistance,
  arcFromThreePoints,
  arcPoints,
  arcThroughPoints,
  shapeBox,
  partBox,
  pointSeg,
  segSeg,
  inPoly,
  shapeProbes,
  shapeIntrudes,
  shapeBoundaryDistance,
  shapeInsidePoly,
};
