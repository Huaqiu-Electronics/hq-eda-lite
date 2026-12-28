/**
 * KiCad filled `gr_poly` Fracture：SHAPE_POLY_SET::Simplify 走 Clipper2 Union。
 * 弧边先按 ARC_HIGH_DEF 收成弦环，才能看见弧与近闭合边的自交。
 * 布尔后 Clipper 顶点仍带源弧标记；Gerber PlotPoly 遇到弧标记时画完整原生弧。
 */
import type { KicadPt } from "./types";
import { mmToStore } from "./layers";
import { kicadUnionMm } from "./kicadClipperSync";
import { assembleRingsMm } from "./fillRings";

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

type FlatRing = { pts: KicadPt[]; tags: number[] };

function iuKey(p: { xMm: number; yMm: number }): string {
  return mmToStore(p.xMm) + "," + mmToStore(p.yMm);
}

function sameIu(p: { xMm: number; yMm: number }, xMm: number, yMm: number): boolean {
  return mmToStore(p.xMm) === mmToStore(xMm) && mmToStore(p.yMm) === mmToStore(yMm);
}

/** 弧参数在终点。起终点与弦内点都带源弧序号，对齐 KiCad convertToClipper2 的 Z 标记。 */
function tessellateRing(pts: KicadPt[]): FlatRing {
  if (!pts.some((p) => p.isArc && (p.radiusMm ?? 0) > 0)) {
    return { pts, tags: pts.map(() => -1) };
  }
  const out: KicadPt[] = [];
  const tags: number[] = [];
  const n = pts.length;
  let arcSeq = 0;
  const push = (xMm: number, yMm: number, tag: number) => {
    const last = out[out.length - 1];
    if (last && Math.hypot(last.xMm - xMm, last.yMm - yMm) < 1e-12) {
      if (tag >= 0) tags[tags.length - 1] = tag;
      return;
    }
    out.push({ xMm, yMm });
    tags.push(tag);
  };
  const closeArc = pts[0]!.isArc && (pts[0]!.radiusMm ?? 0) > 0;
  push(pts[0]!.xMm, pts[0]!.yMm, closeArc ? 0 : -1);
  for (let i = 0; i < n; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % n]!;
    const arcHere = !!(b.isArc && (b.radiusMm ?? 0) > 0 && b.cxMm != null && b.cyMm != null);
    const arcIndex = arcHere ? arcSeq++ : -1;
    if (arcHere) {
      tags[tags.length - 1] = arcIndex;
      const cx = b.cxMm!;
      const cy = b.cyMm!;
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
        push(cx + r * Math.cos(ang), cy + r * Math.sin(ang), arcIndex);
      }
    }
    if (i + 1 < n) push(b.xMm, b.yMm, arcHere ? arcIndex : -1);
    else if (arcHere) tags[0] = arcIndex;
  }
  return out.length >= 3 ? { pts: out, tags } : { pts, tags: pts.map(() => -1) };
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

/** KiCad SHAPE_LINE_CHAIN::Area(false)：Y 向下板坐标，逆时针为正。 */
function kicadAreaIu(pts: KicadPt[]): number {
  const n = pts.length;
  if (n < 3) return 0;
  let area = 0;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = mmToStore(pts[i]!.xMm);
    const yi = -mmToStore(pts[i]!.yMm);
    const xj = mmToStore(pts[j]!.xMm);
    const yj = -mmToStore(pts[j]!.yMm);
    area += (xj + xi) * (yj - yi);
  }
  return -area * 0.5;
}

function reverseArc(arc: SrcArc): SrcArc {
  return {
    x1Mm: arc.x2Mm,
    y1Mm: arc.y2Mm,
    x2Mm: arc.x1Mm,
    y2Mm: arc.y1Mm,
    cxMm: arc.cxMm,
    cyMm: arc.cyMm,
    radiusMm: arc.radiusMm,
    clockwise: !arc.clockwise,
  };
}

/** Clipper 交点落在源弧弦上时沿用该弧标记，对应 KiCad Z 回调。 */
function onArcChord(p: KicadPt, a: KicadPt, b: KicadPt): boolean {
  const px = mmToStore(p.xMm);
  const py = mmToStore(p.yMm);
  const ax = mmToStore(a.xMm);
  const ay = mmToStore(a.yMm);
  const bx = mmToStore(b.xMm);
  const by = mmToStore(b.yMm);
  const dx = bx - ax;
  const dy = by - ay;
  const len = Math.hypot(dx, dy);
  if (len < 1) return px === ax && py === ay;
  const cross = dx * (py - ay) - dy * (px - ax);
  if (Math.abs(cross) > len) return false;
  const dot = (px - ax) * dx + (py - ay) * dy;
  return dot >= -len && dot <= len * len + len;
}

function tagUnknown(p: KicadPt, flat: FlatRing): number {
  let hit = -1;
  for (let i = 0; i < flat.pts.length; i++) {
    const tag = flat.tags[i]!;
    const next = (i + 1) % flat.pts.length;
    // 弧弦两端都带同一弧标记；弧终点到下一直线顶点的边不是弧弦。
    if (tag < 0 || flat.tags[next] !== tag) continue;
    const a = flat.pts[i]!;
    const b = flat.pts[next]!;
    if (!onArcChord(p, a, b)) continue;
    if (hit >= 0 && hit !== tag) return -1;
    hit = tag;
  }
  return hit;
}

function restorePt(p: KicadPt, srcByIu: Map<string, KicadPt>): KicadPt {
  const src = srcByIu.get(iuKey(p));
  return src ? { xMm: src.xMm, yMm: src.yMm } : { xMm: p.xMm, yMm: p.yMm };
}

/**
 * 对齐 KiCad fixIndicesRotation + PlotPoly：
 * 起点若落在弧中段则右旋；遇到弧标记时先 LineTo 存档弧 P0，再画完整原生弧。
 */
function plotReconstruct(
  ring: KicadPt[],
  tags: number[],
  arcs: SrcArc[],
  srcByIu: Map<string, KicadPt>,
): KicadPt[] {
  if (!arcs.length || ring.length < 3 || tags.length !== ring.length) return ring;
  const n = ring.length;
  let start = 0;
  let guard = 0;
  while (guard++ <= n) {
    const ai = tags[start]!;
    if (ai < 0) break;
    const arc = arcs[ai]!;
    if (sameIu(ring[start]!, arc.x1Mm, arc.y1Mm)) break;
    start = (start + n - 1) % n;
  }
  const seq = Array.from({ length: n }, (_, i) => (start + i) % n);
  const ptAt = (idx: number) => restorePt(ring[idx]!, srcByIu);
  const out: KicadPt[] = [ptAt(seq[0]!)];
  const pushLine = (pt: KicadPt) => {
    const last = out[out.length - 1]!;
    if (Math.hypot(last.xMm - pt.xMm, last.yMm - pt.yMm) < 1e-9) return;
    out.push({ xMm: pt.xMm, yMm: pt.yMm });
  };
  let i = 1;
  while (i < n) {
    const ai = tags[seq[i]!]!;
    if (ai < 0) {
      pushLine(ptAt(seq[i]!));
      i++;
      continue;
    }
    let j = i;
    while (j + 1 < n && tags[seq[j + 1]!] === ai) j++;
    const first = ptAt(seq[i]!);
    const last = ptAt(seq[j]!);
    let arc = arcs[ai]!;
    // Clipper 环可能沿存档弧反向走；PlotPoly 仍画存档方向，反向残段先对调端点。
    if (sameIu(first, arc.x2Mm, arc.y2Mm) && sameIu(last, arc.x1Mm, arc.y1Mm)) {
      arc = reverseArc(arc);
    }
    pushLine({ xMm: arc.x1Mm, yMm: arc.y1Mm });
    out.push({
      xMm: arc.x2Mm,
      yMm: arc.y2Mm,
      isArc: true,
      cxMm: arc.cxMm,
      cyMm: arc.cyMm,
      radiusMm: arc.radiusMm,
      clockwise: arc.clockwise,
    });
    i = j + 1;
  }
  return out.length >= 3 ? out : ring;
}

function tagRing(
  ring: KicadPt[],
  tagByIu: Map<string, number>,
  flat: FlatRing,
): number[] {
  return ring.map((p) => {
    const known = tagByIu.get(iuKey(p));
    if (known != null && known >= 0) return known;
    if (known != null) return tagUnknown(p, flat);
    return tagUnknown(p, flat);
  });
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

/**
 * Fracture a self-intersecting filled ring into simple island(s).
 * Returns null when the ring is already simple or Clipper yields nothing useful.
 */
export function fractureFilledPoly(pts: KicadPt[]): FracturedIsland[] | null {
  if (pts.length < 3) return null;
  // 弧边先离散。KiCad SHAPE_LINE_CHAIN 带弧做 Fracture，弦近似会漏掉 0718 阻焊弧段自交。
  const flat = tessellateRing(pts);
  if (flat.pts.length < 4 || !ringSelfIntersects(flat.pts)) return null;
  let paths: { x: number; y: number }[][];
  try {
    paths = kicadUnionMm(flat.pts.map((p) => ({ x: p.xMm, y: p.yMm })), []);
  } catch {
    return null;
  }
  const assembled = assembleRingsMm(paths.map((r) => r.map((p) => ({ xMm: p.x, yMm: p.y }))));
  if (!assembled?.length) return null;
  const tagByIu = new Map<string, number>();
  const srcByIu = new Map<string, KicadPt>();
  for (const p of pts) {
    const key = iuKey(p);
    if (!srcByIu.has(key)) srcByIu.set(key, p);
  }
  for (let i = 0; i < flat.pts.length; i++) {
    const key = iuKey(flat.pts[i]!);
    if (!tagByIu.has(key) || tagByIu.get(key)! < 0) tagByIu.set(key, flat.tags[i]!);
    if (!srcByIu.has(key)) srcByIu.set(key, flat.pts[i]!);
  }
  const srcArcs = collectArcs(pts);
  // convertToClipper2(outline) 要求 Area>=0，否则 Reverse 后再入 Clipper，存档弧随之反向。
  const arcs = kicadAreaIu(flat.pts) < 0 ? srcArcs.map(reverseArc) : srcArcs;
  const islands: FracturedIsland[] = assembled.map((island) => ({
    outer: plotReconstruct(island.outer, tagRing(island.outer, tagByIu, flat), arcs, srcByIu),
    holes: island.holes.map((h) => plotReconstruct(h, tagRing(h, tagByIu, flat), arcs, srcByIu)),
  }));
  if (!islands.length) return null;
  return islands;
}
