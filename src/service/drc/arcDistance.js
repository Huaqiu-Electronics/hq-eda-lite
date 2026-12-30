/**
 * @file arcDistance.js
 * @brief Exact analytical (non-discretized) copper-edge clearance between:
 *   - arc vs segment capsule (cap)
 *   - arc vs arc
 *
 * Units: DBU (double-precision numbers). Angles: radians, CCW positive.
 * Shape definitions:
 *   - { t: "arc", cx, cy, radius, start, sweep, r }
 *   - { t: "cap", ax, ay, bx, by, r }
 * Return value:
 *   - { d, ax, ay, bx, by } where d >= 0 (0 when overlapping or touching).
 */

"use strict";

const TWO_PI = Math.PI * 2;
const FULL_EPS = 1e-14;

/** Wrap angle into [0, 2π). */
function wrap2Pi(a) {
  let v = a % TWO_PI;
  if (v < 0) v += TWO_PI;
  return v;
}

/** Clamp value into [lo, hi]. */
function clamp(v, lo, hi) {
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

/**
 * Normalize an arc into a CCW interval [a0, a0 + sweep] with local endpoints
 * relative to (cx, cy) to minimize catastrophic cancellation at large coords.
 */
function normalizeArc(arc) {
  const cx = arc.cx;
  const cy = arc.cy;
  const radius = Math.max(0, arc.radius);
  const r = Math.max(0, arc.r);
  const rawSweep = arc.sweep;
  let a0;
  let a1;
  let sweep;
  if (rawSweep < 0) {
    a0 = arc.start + rawSweep;
    a1 = arc.start;
    sweep = -rawSweep;
  } else {
    a0 = arc.start;
    a1 = arc.start + rawSweep;
    sweep = rawSweep;
  }
  const isFull = sweep >= TWO_PI - FULL_EPS;
  if (isFull) sweep = TWO_PI;
  const isPoint = radius === 0 || sweep === 0;
  const eps = Math.max(1e-14, Math.min(1e-12, 1e-4 / Math.max(radius, 1)));

  let px0 = 0;
  let py0 = 0;
  let px1 = 0;
  let py1 = 0;
  if (radius > 0) {
    px0 = radius * Math.cos(a0);
    py0 = radius * Math.sin(a0);
    if (sweep === 0) {
      px1 = px0;
      py1 = py0;
    } else {
      px1 = radius * Math.cos(a1);
      py1 = radius * Math.sin(a1);
    }
  }

  return { cx, cy, radius, r, a0, a1, sweep, isFull, isPoint, eps, px0, py0, px1, py1 };
}

/** Test whether angle theta lies on normalized arc a. */
function angleOnArc(theta, a) {
  if (a.isFull) return true;
  const diff = wrap2Pi(theta - a.a0);
  return diff <= a.sweep + a.eps || diff >= TWO_PI - a.eps;
}

/**
 * Closest point on segment [p1, p1 + (sdx, sdy)] to query point (qx, qy).
 * Uses precomputed (sdx, sdy, len2) from original endpoints to avoid cancellation.
 */
function pointSegLocal(qx, qy, p1x, p1y, sdx, sdy, len2) {
  let t = 0;
  if (len2 > 0) {
    t = ((qx - p1x) * sdx + (qy - p1y) * sdy) / len2;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
  }
  const x = p1x + sdx * t;
  const y = p1y + sdy * t;
  return { d: Math.hypot(qx - x, qy - y), x, y };
}

/**
 * Closest point on normalized arc a to point (px, py) given in a's local frame
 * (origin at (a.cx, a.cy)).
 */
function pointArcLocal(px, py, a) {
  if (a.isPoint) {
    return { d: Math.hypot(px - a.px0, py - a.py0), x: a.px0, y: a.py0 };
  }
  const dc = Math.hypot(px, py);
  if (dc === 0) {
    return { d: a.radius, x: a.px0, y: a.py0 };
  }
  if (angleOnArc(Math.atan2(py, px), a)) {
    const scale = a.radius / dc;
    const x = px * scale;
    const y = py * scale;
    return { d: Math.abs(dc - a.radius), x, y };
  }
  const d0 = Math.hypot(px - a.px0, py - a.py0);
  const d1 = Math.hypot(px - a.px1, py - a.py1);
  if (d0 <= d1) {
    return { d: d0, x: a.px0, y: a.py0 };
  }
  return { d: d1, x: a.px1, y: a.py1 };
}

/**
 * Convert a closest centerline pair (in each shape's local frame) into
 * copper-edge clearance and world-space closest points.
 */
function finalizeCopper(best, aCx, aCy, bCx, bCy, dxCenters, dyCenters, ra, rb) {
  const rr = ra + rb;
  const centerDist = best.d;
  if (centerDist <= rr) {
    if (centerDist === 0) {
      const mx = aCx + best.alx;
      const my = aCy + best.aly;
      return { d: 0, ax: mx, ay: my, bx: mx, by: my };
    }
    const vx = dxCenters + (best.blx - best.alx);
    const vy = dyCenters + (best.bly - best.aly);
    const ux = vx / centerDist;
    const uy = vy / centerDist;
    const tDist = 0.5 * (Math.max(0, centerDist - rb) + Math.min(centerDist, ra));
    const mx = aCx + (best.alx + ux * tDist);
    const my = aCy + (best.aly + uy * tDist);
    return { d: 0, ax: mx, ay: my, bx: mx, by: my };
  }
  const vx = dxCenters + (best.blx - best.alx);
  const vy = dyCenters + (best.bly - best.aly);
  const ux = vx / centerDist;
  const uy = vy / centerDist;
  return {
    d: centerDist - rr,
    ax: aCx + (best.alx + ux * ra),
    ay: aCy + (best.aly + uy * ra),
    bx: bCx + (best.blx - ux * rb),
    by: bCy + (best.bly - uy * rb),
  };
}

/** Exact arc centerline vs segment centerline distance (in a's local frame). */
function arcCapCenter(a, cap) {
  const p1x = cap.ax - a.cx;
  const p1y = cap.ay - a.cy;
  const p2x = cap.bx - a.cx;
  const p2y = cap.by - a.cy;
  const sdx = cap.bx - cap.ax;
  const sdy = cap.by - cap.ay;
  const len2 = sdx * sdx + sdy * sdy;

  if (a.isPoint) {
    const res = pointSegLocal(a.px0, a.py0, p1x, p1y, sdx, sdy, len2);
    return { d: res.d, alx: a.px0, aly: a.py0, blx: res.x, bly: res.y };
  }
  if (len2 === 0) {
    const res = pointArcLocal(p1x, p1y, a);
    return { d: res.d, alx: res.x, aly: res.y, blx: p1x, bly: p1y };
  }

  const L = Math.hypot(sdx, sdy);
  const ux = sdx / L;
  const uy = sdy / L;

  // Foot of circle center (0, 0) on the line through P1 along u, plus one reorthogonalization step.
  let sFoot = -(p1x * ux + p1y * uy);
  let fx = p1x + sFoot * ux;
  let fy = p1y + sFoot * uy;
  const ds = -(fx * ux + fy * uy);
  sFoot += ds;
  fx += ds * ux;
  fy += ds * uy;

  const h = Math.hypot(fx, fy);

  // Check exact line-circle intersections on both segment and arc.
  if (h <= a.radius) {
    const w = Math.sqrt(Math.max(0, a.radius - h) * (a.radius + h));
    const sTol = 1e-12;
    for (let i = 0; i < (w > 0 ? 2 : 1); i++) {
      const s = i === 0 ? sFoot - w : sFoot + w;
      if (s >= -sTol && s <= L + sTol) {
        const off = s - sFoot;
        const ix = fx + off * ux;
        const iy = fy + off * uy;
        if (angleOnArc(Math.atan2(iy, ix), a)) {
          return { d: 0, alx: ix, aly: iy, blx: ix, bly: iy };
        }
      }
    }
  }

  let best = null;
  const take = (d, alx, aly, blx, bly) => {
    if (best === null || d < best.d) {
      best = { d, alx, aly, blx, bly };
    }
  };

  // Interior radial extremum (closest point on line to circle center).
  if (sFoot > 0 && sFoot < L) {
    const res = pointArcLocal(fx, fy, a);
    take(res.d, res.x, res.y, fx, fy);
  }

  // Segment endpoints vs arc.
  let r = pointArcLocal(p1x, p1y, a);
  take(r.d, r.x, r.y, p1x, p1y);
  r = pointArcLocal(p2x, p2y, a);
  take(r.d, r.x, r.y, p2x, p2y);

  // Arc endpoints vs segment.
  if (!a.isFull) {
    r = pointSegLocal(a.px0, a.py0, p1x, p1y, sdx, sdy, len2);
    take(r.d, a.px0, a.py0, r.x, r.y);
    r = pointSegLocal(a.px1, a.py1, p1x, p1y, sdx, sdy, len2);
    take(r.d, a.px1, a.py1, r.x, r.y);
  }

  return best;
}

/** Exact arc centerline vs arc centerline distance (points kept in each arc's local frame). */
function arcArcCenter(a, b, dx, dy) {
  if (a.isPoint && b.isPoint) {
    return {
      d: Math.hypot(dx + (b.px0 - a.px0), dy + (b.py0 - a.py0)),
      alx: a.px0,
      aly: a.py0,
      blx: b.px0,
      bly: b.py0,
    };
  }
  if (a.isPoint) {
    const res = pointArcLocal(a.px0 - dx, a.py0 - dy, b);
    return { d: res.d, alx: a.px0, aly: a.py0, blx: res.x, bly: res.y };
  }
  if (b.isPoint) {
    const res = pointArcLocal(dx + b.px0, dy + b.py0, a);
    return { d: res.d, alx: res.x, aly: res.y, blx: b.px0, bly: b.py0 };
  }

  const D = Math.hypot(dx, dy);
  const R1 = a.radius;
  const R2 = b.radius;

  // Concentric arcs.
  if (D <= 1e-15 * Math.max(R1, R2, 1)) {
    let common = null;
    if (a.isFull && b.isFull) common = a.a0;
    else if (a.isFull) common = b.a0;
    else if (b.isFull) common = a.a0;
    else if (angleOnArc(a.a0, b)) common = a.a0;
    else if (angleOnArc(a.a1, b)) common = a.a1;
    else if (angleOnArc(b.a0, a)) common = b.a0;
    else if (angleOnArc(b.a1, a)) common = b.a1;

    if (common !== null) {
      const ca = Math.cos(common);
      const sa = Math.sin(common);
      return {
        d: Math.abs(R1 - R2),
        alx: R1 * ca,
        aly: R1 * sa,
        blx: R2 * ca,
        bly: R2 * sa,
      };
    }

    let best = null;
    const aEnds = [[a.px0, a.py0], [a.px1, a.py1]];
    const bEnds = [[b.px0, b.py0], [b.px1, b.py1]];
    for (const [alx, aly] of aEnds) {
      for (const [blx, bly] of bEnds) {
        const d = Math.hypot(dx + (blx - alx), dy + (bly - aly));
        if (best === null || d < best.d) {
          best = { d, alx, aly, blx, bly };
        }
      }
    }
    return best;
  }

  const ux = dx / D;
  const uy = dy / D;
  const phi = Math.atan2(dy, dx);

  // Circle-circle intersections using cancellation-free Heron product.
  const s1 = R1 + R2 + D;
  const s2 = R1 + R2 - D;
  const s3 = D + R1 - R2;
  const s4 = D - R1 + R2;
  if (s2 >= 0 && s3 >= 0 && s4 >= 0) {
    const numA = R1 >= D ? (R1 - R2) * (R1 + R2) + D * D : (D - R2) * (D + R2) + R1 * R1;
    const numB = R2 >= D ? (R2 - R1) * (R2 + R1) + D * D : (D - R1) * (D + R1) + R2 * R2;
    const xa = clamp(numA / (2 * D), -R1, R1);
    const xb = clamp(-numB / (2 * D), -R2, R2);
    const y = (Math.sqrt(s1) * Math.sqrt(s2) * Math.sqrt(s3) * Math.sqrt(s4)) / (2 * D);

    for (let i = 0; i < (y > 0 ? 2 : 1); i++) {
      const sy = i === 0 ? y : -y;
      const theta1 = phi + Math.atan2(sy, xa);
      const theta2 = phi + Math.atan2(sy, xb);
      if (angleOnArc(theta1, a) && angleOnArc(theta2, b)) {
        return {
          d: 0,
          alx: xa * ux - sy * uy,
          aly: xa * uy + sy * ux,
          blx: xb * ux - sy * uy,
          bly: xb * uy + sy * ux,
        };
      }
    }
  }

  let best = null;
  const take = (d, alx, aly, blx, bly) => {
    if (best === null || d < best.d) {
      best = { d, alx, aly, blx, bly };
    }
  };

  // Collinear radial extrema along the line of centers.
  const aPos = angleOnArc(phi, a);
  const aNeg = angleOnArc(phi + Math.PI, a);
  const bPos = angleOnArc(phi, b);
  const bNeg = angleOnArc(phi + Math.PI, b);

  const aSigns = [];
  if (aPos) aSigns.push(1);
  if (aNeg) aSigns.push(-1);
  const bSigns = [];
  if (bPos) bSigns.push(1);
  if (bNeg) bSigns.push(-1);

  for (const sa of aSigns) {
    for (const sb of bSigns) {
      const d = Math.abs(D + sb * R2 - sa * R1);
      take(d, sa * R1 * ux, sa * R1 * uy, sb * R2 * ux, sb * R2 * uy);
    }
  }

  // Endpoint-to-arc candidates.
  if (!a.isFull) {
    let r = pointArcLocal(a.px0 - dx, a.py0 - dy, b);
    take(r.d, a.px0, a.py0, r.x, r.y);
    r = pointArcLocal(a.px1 - dx, a.py1 - dy, b);
    take(r.d, a.px1, a.py1, r.x, r.y);
  }
  if (!b.isFull) {
    let r = pointArcLocal(dx + b.px0, dy + b.py0, a);
    take(r.d, r.x, r.y, b.px0, b.py0);
    r = pointArcLocal(dx + b.px1, dy + b.py1, a);
    take(r.d, r.x, r.y, b.px1, b.py1);
  }

  return best;
}

/**
 * Exact copper-edge distance between an arc and a cap or another arc.
 * Supports (arc, cap), (cap, arc), and (arc, arc).
 *
 * @param {{t:"arc",cx:number,cy:number,radius:number,start:number,sweep:number,r:number}|{t:"cap",ax:number,ay:number,bx:number,by:number,r:number}} a
 * @param {{t:"arc",cx:number,cy:number,radius:number,start:number,sweep:number,r:number}|{t:"cap",ax:number,ay:number,bx:number,by:number,r:number}} b
 * @returns {{ d: number, ax: number, ay: number, bx: number, by: number }}
 */
function arcDistance(a, b) {
  if (!a || !b) throw new TypeError("arcDistance requires two shape objects");

  if (a.t === "arc" && b.t === "cap") {
    const na = normalizeArc(a);
    const rb = Math.max(0, b.r);
    const best = arcCapCenter(na, b);
    return finalizeCopper(best, na.cx, na.cy, na.cx, na.cy, 0, 0, na.r, rb);
  }

  if (a.t === "cap" && b.t === "arc") {
    const res = arcDistance(b, a);
    return { d: res.d, ax: res.bx, ay: res.by, bx: res.ax, by: res.ay };
  }

  if (a.t === "arc" && b.t === "arc") {
    const na = normalizeArc(a);
    const nb = normalizeArc(b);
    const dx = nb.cx - na.cx;
    const dy = nb.cy - na.cy;
    const best = arcArcCenter(na, nb, dx, dy);
    return finalizeCopper(best, na.cx, na.cy, nb.cx, nb.cy, dx, dy, na.r, nb.r);
  }

  throw new TypeError(`Unsupported shape pair for arcDistance: ${a.t} vs ${b.t}`);
}

module.exports = { arcDistance };
