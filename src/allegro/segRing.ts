/**
 * Segment rings shared by pad FIG_SHAPE and ETCH SHAPE pours (padScan / ScanRing).
 */

import { f32, i32, readArcTriple, u32 } from "./buf.js";
import { kRingCloseMm, kSegSize, kArcSize } from "./scanLimits.js";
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
  isArc: boolean;
  clockwise: boolean;
  exactRadius: boolean;
  centerX: number;
  centerY: number;
  radiusMm: number;
}

export type SegMap = Map<number, SegNode[]>;

function findSeg(map: SegMap, key: number, parent: number): SegNode | undefined {
  const list = map.get(key);
  return list?.find((n) => n.parent === parent);
}

function addSeg(map: SegMap, key: number, node: SegNode): void {
  if (!key) return;
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  if (list.some((n) => n.parent === node.parent)) return;
  list.push(node);
}

export function indexSegments(data: Buffer, units: AllegroUnits, exempt: Set<number>): SegMap {
  const map: SegMap = new Map();
  for (let i = 0; i + kSegSize <= data.length; i++) {
    const type = data[i]!;
    if (type !== 0x15 && type !== 0x16 && type !== 0x17) continue;
    const field = i + 4;
    const key = u32(data, field);
    if (!key) continue;
    addSeg(map, key, {
      next: u32(data, field + 4),
      parent: u32(data, field + 8),
      sx: i32(data, field + 20),
      sy: i32(data, field + 24),
      ex: i32(data, field + 28),
      ey: i32(data, field + 32),
      width: i32(data, field + 16),
      isArc: false,
      clockwise: false,
      exactRadius: false,
      centerX: 0,
      centerY: 0,
      radiusMm: 0,
    });
  }
  for (let i = 0; i + kArcSize <= data.length; i++) {
    if (data[i] !== 0x01 || data[i + 1] !== 0) continue;
    const key = u32(data, i + 4);
    if (!key) continue;
    const node: SegNode = {
      next: u32(data, i + 8),
      parent: u32(data, i + 12),
      sx: i32(data, i + 24),
      sy: i32(data, i + 28),
      ex: i32(data, i + 32),
      ey: i32(data, i + 36),
      width: i32(data, i + 20),
      isArc: true,
      clockwise: (data[i + 3]! & 0x40) !== 0,
      exactRadius: false,
      centerX: 0,
      centerY: 0,
      radiusMm: 0,
    };
    const native = readArcTriple(data, i + 40);
    const chord = Math.hypot(node.ex - node.sx, node.ey - node.sy);
    if (
      native &&
      native.r < 1e9 &&
      native.r * 2 + 1 >= chord &&
      Math.abs(Math.hypot(node.sx - native.x, node.sy - native.y) - native.r) <= 1 &&
      Math.abs(Math.hypot(node.ex - native.x, node.ey - native.y) - native.r) <= 1
    ) {
      node.centerX = native.x;
      node.centerY = native.y;
      node.radiusMm = (native.r * units.unitToMm()) / units.divOrDef();
      node.exactRadius = true;
    } else {
      const legacy = Math.abs(f32(data, i + 40));
      if (legacy > 0 && legacy < 1e6) node.radiusMm = legacy;
    }
    addSeg(map, key, node);
  }
  return map;
}

export function walkRing(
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
    if (!xs.length) {
      xs.push(sx);
      ys.push(sy);
      arcs.push(emptyPt());
    } else {
      const lx = xs[xs.length - 1]!;
      const ly = ys[ys.length - 1]!;
      if (Math.abs(ex - lx) + Math.abs(ey - ly) < Math.abs(sx - lx) + Math.abs(sy - ly)) {
        [sx, sy, ex, ey] = [ex, ey, sx, sy];
      }
    }
    xs.push(ex);
    ys.push(ey);
    const attr = emptyPt();
    attr.widthMm = units.rawToMm(node.width);
    if (node.isArc && Math.abs(node.radiusMm) > 0) {
      attr.isArc = true;
      const scale = units.unitToMm() / units.divOrDef();
      attr.cxMm = node.centerX * scale;
      attr.cyMm = node.centerY * scale;
      attr.radiusMm = Math.abs(node.radiusMm);
      attr.clockwise = node.clockwise;
    }
    arcs.push(attr);
    key = node.next;
  }
  if (xs.length < 3) return null;
  const dx = Math.abs(units.rawToMm(xs[0]!) - units.rawToMm(xs[xs.length - 1]!));
  const dy = Math.abs(units.rawToMm(ys[0]!) - units.rawToMm(ys[ys.length - 1]!));
  if (dx + dy > kRingCloseMm) return null;
  return { xs, ys, arcs };
}

export function ringToOutline(
  xs: number[],
  ys: number[],
  edgeArc: AllegroPt[],
  units: AllegroUnits,
  flipY: boolean,
): AllegroPt[] {
  const pts: AllegroPt[] = [];
  for (let i = 0; i < xs.length; i++) {
    const pt = emptyPt();
    pt.xMm = units.rawToMm(xs[i]!);
    pt.yMm = units.rawToMm(ys[i]!);
    const arc = edgeArc[i];
    if (arc) {
      pt.widthMm = arc.widthMm;
      if (arc.isArc && arc.radiusMm > 0) {
        Object.assign(pt, {
          isArc: true,
          cxMm: arc.cxMm,
          cyMm: arc.cyMm,
          radiusMm: arc.radiusMm,
          clockwise: arc.clockwise,
        });
      }
    }
    pts.push(pt);
  }
  if (pts.length >= 3) {
    const head = pts[0]!;
    const tail = pts[pts.length - 1]!;
    if (Math.abs(head.xMm - tail.xMm) > 1e-4 || Math.abs(head.yMm - tail.yMm) > 1e-4) {
      pts.push({ ...head });
    }
  }
  if (flipY) {
    for (const point of pts) {
      point.yMm = -point.yMm;
      if (point.isArc) {
        point.cyMm = -point.cyMm;
        point.clockwise = !point.clockwise;
      }
    }
  }
  return pts;
}