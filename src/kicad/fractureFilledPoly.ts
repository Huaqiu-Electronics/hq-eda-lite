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
/** KiCad ARC_HIGH_DEF：Fracture 前把弧收成折线，弦环才能看见弧与近闭合边的自交。 */
const ARC_ERROR_MM = 0.005;

function arcSegmentCount(radiusMm: number, sweepRad: number): number {
  const radius = Math.max(1e-9, Math.abs(radiusMm));
  const rel = Math.min(1, ARC_ERROR_MM / radius);
  let arcInc = ((180 / Math.PI) * Math.acos(Math.max(-1, 1 - rel))) * 2;
  arcInc = Math.min(360 / 8, arcInc);
  const arcDeg = Math.abs(sweepRad) * 180 / Math.PI;
  return Math.max(Math.round(arcDeg / Math.max(arcInc, 1e-9)), 2);
}

/** 弧参数在终点。闭合边若带 isArc，从末点回到首点。 */
function tessellateRing(pts: KicadPt[]): KicadPt[] {
  if (!pts.some((p) => p.isArc && (p.radiusMm ?? 0) > 0)) return pts;
  const out: KicadPt[] = [];
  const n = pts.length;
  const push = (xMm: number, yMm: number) => {
    const last = out[out.length - 1];
    if (last && Math.hypot(last.xMm - xMm, last.yMm - yMm) < 1e-12) return;
    out.push({ xMm, yMm });
  };
  push(pts[0]!.xMm, pts[0]!.yMm);
  for (let i = 0; i < n; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % n]!;
    if (b.isArc && (b.radiusMm ?? 0) > 0 && b.cxMm != null && b.cyMm != null) {
      const cx = b.cxMm;
      const cy = b.cyMm;
      const r = b.radiusMm!;
      let a0 = Math.atan2(a.yMm - cy, a.xMm - cx);
      let a1 = Math.atan2(b.yMm - cy, b.xMm - cx);
      let sweep = a1 - a0;
      if (b.clockwise) {
        while (sweep >= 0) sweep -= 2 * Math.PI;
      } else {
        while (sweep <= 0) sweep += 2 * Math.PI;
      }
      const steps = arcSegmentCount(r, sweep);
      for (let s = 1; s < steps; s++) {
        const ang = a0 + sweep * s / steps;
        push(cx + r * Math.cos(ang), cy + r * Math.sin(ang));
      }
    }
    if (i + 1 < n) push(b.xMm, b.yMm);
  }
  return out.length >= 3 ? out : pts;
}

type SrcArc = {
  x1Mm: number;
  y1Mm: number;
  x2Mm: number;
  y2Mm: number;
  cxMm: number;
  cyMm: number;
  radiusMm: number;
  clockwise: boolean;
};

function collectArcs(pts: KicadPt[]): SrcArc[] {
  const arcs: SrcArc[] = [];
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const b = pts[i]!;
    if (!b.isArc || !(b.radiusMm && b.radiusMm > 0) || b.cxMm == null || b.cyMm == null) continue;
    const a = pts[(i + n - 1) % n]!;
    arcs.push({
      x1Mm: a.xMm,
      y1Mm: a.yMm,
      x2Mm: b.xMm,
      y2Mm: b.yMm,
      cxMm: b.cxMm,
      cyMm: b.cyMm,
      radiusMm: b.radiusMm,
      clockwise: !!b.clockwise,
    });
  }
  return arcs;
}

function angleOnSweep(ang: number, a0: number, sweep: number): boolean {
  let d = ang - a0;
  if (sweep >= 0) {
    while (d < 0) d += 2 * Math.PI;
    while (d >= 2 * Math.PI) d -= 2 * Math.PI;
    return d <= sweep + 1e-9;
  }
  while (d > 0) d -= 2 * Math.PI;
  while (d <= -2 * Math.PI) d += 2 * Math.PI;
  return d >= sweep - 1e-9;
}

/** Clipper 布尔后弧点仍带原弧 Z。离圆 >5nm 的近起点 extra xy 不算弧点。 */
function arcIndexOf(p: KicadPt, arcs: SrcArc[]): number {
  for (let i = 0; i < arcs.length; i++) {
    const arc = arcs[i]!;
    if (Math.abs(Math.hypot(p.xMm - arc.cxMm, p.yMm - arc.cyMm) - arc.radiusMm) > 5e-6) continue;
    let a0 = Math.atan2(arc.y1Mm - arc.cyMm, arc.x1Mm - arc.cxMm);
    let a1 = Math.atan2(arc.y2Mm - arc.cyMm, arc.x2Mm - arc.cxMm);
    let sweep = a1 - a0;
    if (arc.clockwise) {
      while (sweep >= 0) sweep -= 2 * Math.PI;
    } else {
      while (sweep <= 0) sweep += 2 * Math.PI;
    }
    const ang = Math.atan2(p.yMm - arc.cyMm, p.xMm - arc.cxMm);
    if (angleOnSweep(ang, a0, sweep)) return i;
  }
  return -1;
}

/**
 * 对齐 GERBER_PLOTTER::PlotPoly：遇到 ArcIndex 时 LineTo(arc.P0) 再画完整原弧，
 * 并跳过同弧后续离散点。Simplify 留下的残弧岛因此会画出整段弦弧月牙。
 */
function plotReconstruct(ring: KicadPt[], arcs: SrcArc[]): KicadPt[] {
  if (!arcs.length || ring.length < 3) return ring;
  const idx = ring.map((p) => arcIndexOf(p, arcs));
  if (idx.every((v) => v < 0)) return ring;
  const out: KicadPt[] = [{ xMm: ring[0]!.xMm, yMm: ring[0]!.yMm }];
  const push = (pt: KicadPt) => {
    const last = out[out.length - 1]!;
    if (Math.hypot(last.xMm - pt.xMm, last.yMm - pt.yMm) < 1e-9 && !pt.isArc) return;
    out.push(pt);
  };
  for (let i = 1; i < ring.length; i++) {
    const ai = idx[i]!;
    if (ai < 0) {
      push({ xMm: ring[i]!.xMm, yMm: ring[i]!.yMm });
      continue;
    }
    const arc = arcs[ai]!;
    push({ xMm: arc.x1Mm, yMm: arc.y1Mm });
    push({
      xMm: arc.x2Mm,
      yMm: arc.y2Mm,
      isArc: true,
      cxMm: arc.cxMm,
      cyMm: arc.cyMm,
      radiusMm: arc.radiusMm,
      clockwise: arc.clockwise,
    });
    while (i + 1 < ring.length && idx[i + 1] === ai) i++;
  }
  return out.length >= 3 ? out : ring;
}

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
  if (pts.length < 3) return null;
  // 弧边先离散。KiCad SHAPE_LINE_CHAIN 带弧做 Fracture，弦近似会漏掉 0718 阻焊弧段自交。
  const flat = tessellateRing(pts);
  if (flat.length < 4 || !ringSelfIntersects(flat)) return null;
  const ring: [number, number][] = flat.map((p) => [p.xMm, p.yMm]);
  const a0 = flat[0]!;
  const aN = flat[flat.length - 1]!;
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
  const arcs = collectArcs(pts);
  if (arcs.length) {
    for (const island of islands) {
      island.outer = plotReconstruct(island.outer, arcs);
      island.holes = island.holes.map((h) => plotReconstruct(h, arcs));
    }
  }
  // No-op: Clipper echoed one hole-free ring with the same area → keep caller path.
  if (
    islands.length === 1 &&
    islands[0].holes.length === 0 &&
    Math.abs(Math.abs(ringArea(islands[0].outer)) - Math.abs(ringArea(flat))) <
      1e-6
  ) {
    return null;
  }
  return islands;
}
