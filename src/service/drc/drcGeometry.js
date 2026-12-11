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

/** 点在单个环内（射线法）。 */
function inRing(px, py, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].x;
    const yi = ring[i].y;
    const xj = ring[j].x;
    const yj = ring[j].y;
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** 点在多边形铜面内：落入任一外环且不在任一孔内。 */
function inPoly(px, py, poly) {
  let inOuter = false;
  for (const ring of poly.rings) {
    if (inRing(px, py, ring)) {
      inOuter = true;
      break;
    }
  }
  if (!inOuter) return false;
  for (const hole of poly.holes) if (inRing(px, py, hole)) return false;
  return true;
}

/** 多边形所有边（外环 + 孔）。 */
function polyEdges(poly) {
  if (poly._edges) return poly._edges;
  const out = [];
  const push = (ring) => {
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i];
      const b = ring[(i + 1) % ring.length];
      out.push(a.x, a.y, b.x, b.y);
    }
  };
  for (const r of poly.rings) push(r);
  for (const r of poly.holes) push(r);
  poly._edges = out;
  return out;
}

/** 部件 AABB。 */
function partBox(p) {
  if (p._box) return p._box;
  let box;
  if (p.t === "cap") {
    box = [min(p.ax, p.bx) - p.r, min(p.ay, p.by) - p.r, max(p.ax, p.bx) + p.r, max(p.ay, p.by) + p.r];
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

/** 胶囊 - 多边形。 */
function capPoly(c, poly) {
  // 中心线端点落入铜面：重叠。
  if (inPoly(c.ax, c.ay, poly)) return { d: 0, ax: c.ax, ay: c.ay, bx: c.ax, by: c.ay };
  if (inPoly(c.bx, c.by, poly)) return { d: 0, ax: c.bx, ay: c.by, bx: c.bx, by: c.by };
  const edges = polyEdges(poly);
  let best = null;
  for (let i = 0; i < edges.length; i += 4) {
    const s = segSeg(c.ax, c.ay, c.bx, c.by, edges[i], edges[i + 1], edges[i + 2], edges[i + 3]);
    if (best === null || s.d < best.d) {
      best = s;
      if (s.d === 0) break;
    }
  }
  if (!best) return null;
  if (best.d <= c.r) {
    return { d: 0, ax: best.bx, ay: best.by, bx: best.bx, by: best.by };
  }
  const ux = (best.bx - best.ax) / best.d;
  const uy = (best.by - best.ay) / best.d;
  return { d: best.d - c.r, ax: best.ax + ux * c.r, ay: best.ay + uy * c.r, bx: best.bx, by: best.by };
}

/** 多边形 - 多边形。 */
function polyPoly(a, b) {
  const ea = polyEdges(a);
  const eb = polyEdges(b);
  if (!ea.length || !eb.length) return null;
  // 顶点互相包含 → 重叠。
  const probe = (from, to) => {
    for (const ring of from.rings) {
      const pt = ring[0];
      if (pt && inPoly(pt.x, pt.y, to)) return pt;
    }
    return null;
  };
  const inside = probe(a, b) || probe(b, a);
  if (inside) return { d: 0, ax: inside.x, ay: inside.y, bx: inside.x, by: inside.y };
  let best = null;
  for (let i = 0; i < ea.length; i += 4) {
    for (let j = 0; j < eb.length; j += 4) {
      const s = segSeg(ea[i], ea[i + 1], ea[i + 2], ea[i + 3], eb[j], eb[j + 1], eb[j + 2], eb[j + 3]);
      if (best === null || s.d < best.d) {
        best = s;
        if (s.d === 0) return best;
      }
    }
  }
  return best;
}

/** 两个部件的距离。 */
function partDistance(a, b) {
  if (a.t === "cap" && b.t === "cap") return capCap(a, b);
  if (a.t === "cap") return capPoly(a, b);
  if (b.t === "cap") {
    const r = capPoly(b, a);
    return r ? { d: r.d, ax: r.bx, ay: r.by, bx: r.ax, by: r.ay } : null;
  }
  return polyPoly(a, b);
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
      const r = partDistance(a, b);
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
function arcPoints(sx, sy, ex, ey, cx, cy, clockwise, tol = 2000) {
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

module.exports = { shapeDistance, arcPoints, shapeBox, partBox, pointSeg, segSeg, inPoly };
