/** Segment index and ring walk (ScanNodes + ScanRing). 17.x offsets when segLayout16 is false. */

import { f32, i32, readArcTriple, u32 } from "./buf.js";
import {
  kArcSize,
  kKeyMax,
  kRingCloseMm,
  kSegSize,
  kTypeArc,
  kTypeSegD,
  kTypeSegH,
  kTypeSegV,
} from "./scanLimits.js";
import { inBoard, type ArcLayout, type BoardBox, type SegLayout } from "./scanLayout.js";
import { emptyPt, type AllegroPt } from "./types.js";
import type { AllegroUnits } from "./units.js";

export interface SegNode {
  next: number;
  parent: number;
  sx: number;
  sy: number;
  ex: number;
  ey: number;
  width: number;
  fileOff: number;
  isArc: boolean;
  clockwise: boolean;
  exactRadius: boolean;
  centerX: number;
  centerY: number;
  radiusMm: number;
}

export type SegMap = Map<number, SegNode[]>;

export function addSeg(map: SegMap, key: number, node: SegNode): void {
  if (!key) return;
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  for (const existing of list) {
    if (existing.parent === node.parent) return;
  }
  list.push(node);
}

export function findSeg(map: SegMap, key: number, parent: number): SegNode | undefined {
  const list = map.get(key);
  if (!list) return undefined;
  for (const node of list) {
    if (node.parent === parent) return node;
  }
  return undefined;
}

export function cloneSegMap(map: SegMap): SegMap {
  const out: SegMap = new Map();
  for (const [key, list] of map) out.set(key, list.slice());
  return out;
}

export function indexSegNodes(
  data: Buffer,
  box: BoardBox,
  layout: SegLayout,
  exempt: Set<number>,
): SegMap {
  const map: SegMap = new Map();
  for (let i = 0; i + kSegSize <= data.length; i++) {
    const type = data[i]!;
    if (type !== kTypeSegH && type !== kTypeSegD && type !== kTypeSegV) continue;
    const field = i + 4;
    const key = u32(data, field);
    if (key === 0 || key > kKeyMax) continue;
    const parent = u32(data, field + 8);
    const sx = i32(data, field + layout.xyOff);
    const sy = i32(data, field + layout.xyOff + 4);
    const ex = i32(data, field + layout.xyOff + 8);
    const ey = i32(data, field + layout.xyOff + 12);
    if (sx === 0 && sy === 0 && ex === 0 && ey === 0) continue;
    if (!exempt.has(parent) && !inBoard(sx, sy, box) && !inBoard(ex, ey, box)) continue;
    addSeg(map, key, {
      next: u32(data, field + 4),
      parent,
      sx,
      sy,
      ex,
      ey,
      width: i32(data, field + layout.widthOff),
      fileOff: i,
      isArc: false,
      clockwise: false,
      exactRadius: false,
      centerX: 0,
      centerY: 0,
      radiusMm: 0,
    });
  }
  return map;
}

export function indexArcNodes(
  data: Buffer,
  box: BoardBox,
  arcLay: ArcLayout,
  units: AllegroUnits,
  exempt: Set<number>,
  map: SegMap,
): void {
  for (let i = 0; i + kArcSize <= data.length; i++) {
    if (data[i] !== kTypeArc || data[i + 1] !== 0) continue;
    const key = u32(data, i + 4);
    if (key === 0 || key > kKeyMax) continue;
    const parent = u32(data, i + 12);
    const sx = i32(data, i + arcLay.x1Off);
    const sy = i32(data, i + arcLay.y1Off);
    const ex = i32(data, i + arcLay.x2Off);
    const ey = i32(data, i + arcLay.y2Off);
    if (sx === 0 && sy === 0 && ex === 0 && ey === 0) continue;
    if (!exempt.has(parent) && !inBoard(sx, sy, box) && !inBoard(ex, ey, box)) continue;
    const node: SegNode = {
      next: u32(data, i + 8),
      parent,
      sx,
      sy,
      ex,
      ey,
      width: i32(data, i + arcLay.x1Off - 4),
      fileOff: i,
      isArc: true,
      clockwise: (data[i + 3]! & 0x40) !== 0,
      exactRadius: false,
      centerX: 0,
      centerY: 0,
      radiusMm: 0,
    };
    const legacy = f32(data, i + arcLay.legacyOff);
    const native = readArcTriple(data, i + arcLay.legacyOff);
    const chord = Math.hypot(ex - sx, ey - sy);
    if (
      native &&
      native.r < 1e9 &&
      native.r * 2 + 1 >= chord &&
      Math.abs(Math.hypot(sx - native.x, sy - native.y) - native.r) <= 1 &&
      Math.abs(Math.hypot(ex - native.x, ey - native.y) - native.r) <= 1
    ) {
      node.centerX = native.x;
      node.centerY = native.y;
      node.radiusMm = (native.r * units.unitToMm()) / units.divOrDef();
      node.exactRadius = true;
    } else {
      const legacyAbs = Math.abs(legacy);
      if (legacyAbs > 0 && legacyAbs < 1e6) node.radiusMm = legacy;
    }
    addSeg(map, key, node);
  }
}

function centerFromChord(
  sx: number,
  sy: number,
  ex: number,
  ey: number,
  radius: number,
  preferCw: boolean,
): { cx: number; cy: number; clockwise: boolean } | null {
  if (!(radius > 0)) return null;
  const dx = ex - sx;
  const dy = ey - sy;
  const chord = Math.hypot(dx, dy);
  if (chord < 1 || chord > radius * 2 + 1) return null;
  const half = chord * 0.5;
  const h2 = radius * radius - half * half;
  if (h2 < 0) return null;
  const h = Math.sqrt(h2);
  const ux = dx / chord;
  const uy = dy / chord;
  const mx = sx + dx * 0.5;
  const my = sy + dy * 0.5;
  const pick = preferCw ? 1 : 0;
  const cands = [
    [mx - uy * h, my + ux * h],
    [mx + uy * h, my - ux * h],
  ];
  return { cx: cands[pick]![0]!, cy: cands[pick]![1]!, clockwise: preferCw };
}

export function walkSegRing(
  first: number,
  shapeKey: number,
  map: SegMap,
  units: AllegroUnits,
): { xs: number[]; ys: number[]; arcs: AllegroPt[] } | null {
  const xs: number[] = [];
  const ys: number[] = [];
  const arcs: AllegroPt[] = [];
  let key = first;
  const seen = new Set<number>();
  while (key !== 0 && !seen.has(key)) {
    if (key === shapeKey) break;
    seen.add(key);
    const node = findSeg(map, key, shapeKey);
    if (!node) break;
    let sx = node.sx;
    let sy = node.sy;
    let ex = node.ex;
    let ey = node.ey;
    let flipped = false;
    if (!xs.length) {
      xs.push(sx);
      ys.push(sy);
      arcs.push(emptyPt());
    } else {
      const lx = xs[xs.length - 1]!;
      const ly = ys[ys.length - 1]!;
      const d1 = Math.abs(sx - lx) + Math.abs(sy - ly);
      const d2 = Math.abs(ex - lx) + Math.abs(ey - ly);
      if (d2 < d1) {
        const tx = sx;
        sx = ex;
        ex = tx;
        const ty = sy;
        sy = ey;
        ey = ty;
        flipped = true;
      }
    }
    xs.push(ex);
    ys.push(ey);
    const attr = emptyPt();
    attr.widthMm = units.rawToMm(node.width);
    if (node.isArc && Math.abs(node.radiusMm) > 0) {
      let preferCw = node.clockwise;
      if (flipped) preferCw = !preferCw;
      let cx = 0;
      let cy = 0;
      let radiusRaw = 0;
      let clockwise = false;
      let ok = false;
      let radiusMm = 0;
      if (node.exactRadius) {
        radiusMm = Math.abs(node.radiusMm);
        radiusRaw = (radiusMm * units.divOrDef()) / units.unitToMm();
        cx = node.centerX;
        cy = node.centerY;
        clockwise = preferCw;
        ok = true;
      } else {
        radiusMm = units.arcRadiusMm(sx, sy, ex, ey, node.radiusMm);
        radiusRaw = (radiusMm * units.divOrDef()) / units.unitToMm();
        const solved = centerFromChord(sx, sy, ex, ey, radiusRaw, preferCw);
        if (solved) {
          cx = solved.cx;
          cy = solved.cy;
          clockwise = solved.clockwise;
          ok = true;
        }
      }
      if (ok && radiusMm > 0) {
        const scale = units.unitToMm() / units.divOrDef();
        attr.isArc = true;
        attr.cxMm = cx * scale;
        attr.cyMm = cy * scale;
        attr.radiusMm = radiusMm;
        attr.clockwise = clockwise;
      }
    }
    arcs.push(attr);
    key = node.next;
  }
  if (xs.length < 3) return null;
  return { xs, ys, arcs };
}

export function isClosedRing(xs: number[], ys: number[], units: AllegroUnits): boolean {
  if (xs.length < 3 || xs.length !== ys.length) return false;
  const dx = Math.abs(units.rawToMm(xs[0]!) - units.rawToMm(xs[xs.length - 1]!));
  const dy = Math.abs(units.rawToMm(ys[0]!) - units.rawToMm(ys[ys.length - 1]!));
  return dx + dy <= kRingCloseMm;
}

export function closeRingMm(pts: AllegroPt[]): void {
  if (pts.length < 3) return;
  const head = pts[0]!;
  const tail = pts[pts.length - 1]!;
  if (Math.abs(head.xMm - tail.xMm) > 1e-4 || Math.abs(head.yMm - tail.yMm) > 1e-4) {
    pts.push({ ...head });
  } else {
    tail.xMm = head.xMm;
    tail.yMm = head.yMm;
  }
}

export function makePolyPts(
  xs: number[],
  ys: number[],
  edgeArc: AllegroPt[],
  units: AllegroUnits,
  filled: boolean,
): AllegroPt[] {
  if (xs.length < 3 || xs.length !== ys.length) return [];
  const pts: AllegroPt[] = [];
  for (let i = 0; i < xs.length; i++) {
    const pt = emptyPt();
    pt.xMm = units.rawToMm(xs[i]!);
    pt.yMm = units.rawToMm(ys[i]!);
    const arc = edgeArc[i];
    if (arc) {
      pt.widthMm = arc.widthMm;
      if (arc.isArc && arc.radiusMm > 0) {
        pt.isArc = true;
        pt.cxMm = arc.cxMm;
        pt.cyMm = arc.cyMm;
        pt.radiusMm = arc.radiusMm;
        pt.clockwise = arc.clockwise;
      }
    }
    pts.push(pt);
  }
  if (filled) closeRingMm(pts);
  return pts;
}

function edgesCross(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): boolean {
  const cross = (ox: number, oy: number, px: number, py: number, qx: number, qy: number) =>
    (px - ox) * (qy - oy) - (py - oy) * (qx - ox);
  const o1 = cross(ax, ay, bx, by, cx, cy);
  const o2 = cross(ax, ay, bx, by, dx, dy);
  const o3 = cross(cx, cy, dx, dy, ax, ay);
  const o4 = cross(cx, cy, dx, dy, bx, by);
  return o1 > 0 !== o2 > 0 && o3 > 0 !== o4 > 0;
}

/** Straight rings only. Native arcs skip this check (ScanRing::ringIsBadPour). */
export function ringIsBadPour(xs: number[], ys: number[], units: AllegroUnits): boolean {
  if (xs.length < 3 || xs.length !== ys.length) return true;
  let edgeN = xs.length;
  if (edgeN >= 2) {
    const dx = Math.abs(units.rawToMm(xs[0]!) - units.rawToMm(xs[edgeN - 1]!));
    const dy = Math.abs(units.rawToMm(ys[0]!) - units.rawToMm(ys[edgeN - 1]!));
    if (dx + dy <= kRingCloseMm) edgeN -= 1;
  }
  if (edgeN < 3) return true;
  let minX = units.rawToMm(xs[0]!);
  let maxX = minX;
  let minY = units.rawToMm(ys[0]!);
  let maxY = minY;
  let absArea2 = 0;
  let maxEdge = 0;
  const mm: Array<[number, number]> = [];
  for (let i = 0; i < edgeN; i++) {
    mm.push([units.rawToMm(xs[i]!), units.rawToMm(ys[i]!)]);
  }
  for (let i = 0; i < edgeN; i++) {
    const [x0, y0] = mm[i]!;
    const [x1, y1] = mm[(i + 1) % edgeN]!;
    minX = Math.min(minX, x0);
    maxX = Math.max(maxX, x0);
    minY = Math.min(minY, y0);
    maxY = Math.max(maxY, y0);
    absArea2 += x0 * y1 - x1 * y0;
    maxEdge = Math.max(maxEdge, Math.hypot(x1 - x0, y1 - y0));
  }
  const spanX = Math.max(1e-6, maxX - minX);
  const spanY = Math.max(1e-6, maxY - minY);
  const fill = (Math.abs(absArea2) * 0.5) / (spanX * spanY);
  if (edgeN <= 5 && maxEdge >= 30 && fill < 0.6) return true;
  if (edgeN > 256) return false;
  let crosses = 0;
  for (let i = 0; i < edgeN; i++) {
    const [ax, ay] = mm[i]!;
    const [bx, by] = mm[(i + 1) % edgeN]!;
    for (let j = i + 1; j < edgeN; j++) {
      if (j === i + 1 || (i === 0 && j === edgeN - 1)) continue;
      const [cx, cy] = mm[j]!;
      const [dx, dy] = mm[(j + 1) % edgeN]!;
      if (edgesCross(ax, ay, bx, by, cx, cy, dx, dy)) {
        crosses++;
        if (crosses >= 2) return true;
      }
    }
  }
  return false;
}
