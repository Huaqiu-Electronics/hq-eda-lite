/**
 * KiCad silk `gr_poly` self-intersection Fracture (pcb_plot / SHAPE_POLY_SET).
 * polygon-clipping `union` of a self-touching ring yields either:
 * - multiple outer islands (bowtie → two dark G36), or
 * - one outer + holes (write dark outer + contour_type=2 → %LPC*%).
 * Blind remesh previously blew 085 to ~2.6 mm² when holes were also painted dark.
 */
import polygonClipping from "polygon-clipping";
import type { KicadPt } from "./types";

export type FracturedIsland = {
  /** Outer ring (mm). */
  outer: KicadPt[];
  /** Clear holes inside outer (mm); empty for simple islands. */
  holes: KicadPt[][];
};

const EPS = 1e-12;

function ringArea(pts: KicadPt[]): number {
  let a = 0;
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    const q = pts[(i + 1) % n];
    a += p.xMm * q.yMm - q.xMm * p.yMm;
  }
  return a / 2;
}

function cross(o: KicadPt, p: KicadPt, q: KicadPt): number {
  return (p.xMm - o.xMm) * (q.yMm - o.yMm) - (p.yMm - o.yMm) * (q.xMm - o.xMm);
}

/** Proper non-adjacent edge crossings (excludes shared vertices). */
export function ringSelfIntersects(pts: KicadPt[]): boolean {
  const n = pts.length;
  if (n < 4) return false;
  for (let i = 0; i < n; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    for (let j = i + 1; j < n; j++) {
      const sep = Math.min((j - i) % n, (i - j + n) % n);
      if (sep <= 1) continue;
      const c = pts[j];
      const d = pts[(j + 1) % n];
      const d1 = cross(a, b, c);
      const d2 = cross(a, b, d);
      const d3 = cross(c, d, a);
      const d4 = cross(c, d, b);
      if (d1 * d2 < -EPS && d3 * d4 < -EPS) return true;
    }
  }
  return false;
}

function openRing(coords: [number, number][]): KicadPt[] {
  const out: KicadPt[] = [];
  const n = coords.length;
  // polygon-clipping closes rings; drop duplicate tail.
  const last =
    n > 1 &&
    Math.abs(coords[0][0] - coords[n - 1][0]) < 1e-12 &&
    Math.abs(coords[0][1] - coords[n - 1][1]) < 1e-12
      ? n - 1
      : n;
  for (let i = 0; i < last; i++) {
    out.push({ xMm: coords[i][0], yMm: coords[i][1] });
  }
  return out;
}

/**
 * Fracture a self-intersecting filled ring into simple island(s).
 * Returns null when the ring is already simple or Clipper yields nothing useful.
 */
export function fractureFilledPoly(pts: KicadPt[]): FracturedIsland[] | null {
  if (pts.length < 4 || !ringSelfIntersects(pts)) return null;
  const ring: [number, number][] = pts.map((p) => [p.xMm, p.yMm]);
  const a0 = pts[0];
  const aN = pts[pts.length - 1];
  if (Math.hypot(a0.xMm - aN.xMm, a0.yMm - aN.yMm) > 1e-9) {
    ring.push([a0.xMm, a0.yMm]);
  }
  let result: [number, number][][][];
  try {
    result = polygonClipping.union([ring]);
  } catch {
    return null;
  }
  if (!result || !result.length) return null;
  const islands: FracturedIsland[] = [];
  for (const poly of result) {
    if (!poly.length) continue;
    const outer = openRing(poly[0] as [number, number][]);
    if (outer.length < 3) continue;
    const holes: KicadPt[][] = [];
    for (let i = 1; i < poly.length; i++) {
      const h = openRing(poly[i] as [number, number][]);
      if (h.length >= 3) holes.push(h);
    }
    islands.push({ outer, holes });
  }
  if (!islands.length) return null;
  // No-op: Clipper echoed one hole-free ring with the same area → keep caller path.
  if (
    islands.length === 1 &&
    islands[0].holes.length === 0 &&
    Math.abs(Math.abs(ringArea(islands[0].outer)) - Math.abs(ringArea(pts))) <
      1e-6
  ) {
    return null;
  }
  return islands;
}
