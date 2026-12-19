/**
 * 16.6 padstacks, FIG_SHAPE rings, and placed pin instances
 * (AllegroPad16 + AllegroPadFig + AllegroNative16::pin/pads).
 */

import { f32, i32, readArcTriple, u32 } from "./buf.js";
import { DEG, type NativeIndex } from "./objects.js";
import {
  AllegroImportError,
  emptyPt,
  type AllegroBoard,
  type AllegroPad,
  type AllegroPadGeom,
  type AllegroPadLayer,
  type AllegroPt,
} from "./types.js";
import type { AllegroUnits } from "./units.js";

const kSegSize = 44;
const kArcSize = 80;
const kShapeSize = 76;
const kShapeFirstOff16 = 32;
const kXMin = -600000;
const kXMax = 900000;
const kYMin = -200000;
const kYMax = 1600000;

interface SegNode {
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

type SegMap = Map<number, SegNode[]>;

function inBoard(x: number, y: number): boolean {
  return x >= kXMin && x <= kXMax && y >= kYMin && y <= kYMax;
}

function addSeg(map: SegMap, key: number, node: SegNode): void {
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

function findSeg(map: SegMap, key: number, parent: number): SegNode | undefined {
  const list = map.get(key);
  if (!list) return undefined;
  return list.find((node) => node.parent === parent);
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
  if (chord < 1 || chord > 2 * radius + 1) return null;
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

function indexSegments(data: Buffer, units: AllegroUnits, exempt: Set<number>): SegMap {
  const map: SegMap = new Map();
  for (let i = 0; i + kSegSize <= data.length; i++) {
    const type = data[i]!;
    if (type !== 0x15 && type !== 0x16 && type !== 0x17) continue;
    const field = i + 4;
    const key = u32(data, field);
    if (!key) continue;
    const node: SegNode = {
      next: u32(data, field + 4),
      parent: u32(data, field + 8),
      sx: i32(data, field + 20),
      sy: i32(data, field + 24),
      ex: i32(data, field + 28),
      ey: i32(data, field + 32),
      width: i32(data, field + 16),
      fileOff: i,
      isArc: false,
      clockwise: false,
      exactRadius: false,
      centerX: 0,
      centerY: 0,
      radiusMm: 0,
    };
    if (node.sx === 0 && node.sy === 0 && node.ex === 0 && node.ey === 0) continue;
    if (!exempt.has(node.parent) && !inBoard(node.sx, node.sy) && !inBoard(node.ex, node.ey)) {
      continue;
    }
    addSeg(map, key, node);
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
      fileOff: i,
      isArc: true,
      clockwise: (data[i + 3]! & 0x40) !== 0,
      exactRadius: false,
      centerX: 0,
      centerY: 0,
      radiusMm: 0,
    };
    const legacy = f32(data, i + 40);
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
      const legacyAbs = Math.abs(legacy);
      if (legacyAbs > 0 && legacyAbs < 1e6) node.radiusMm = legacy;
    }
    if (node.sx === 0 && node.sy === 0 && node.ex === 0 && node.ey === 0) continue;
    if (!exempt.has(node.parent) && !inBoard(node.sx, node.sy) && !inBoard(node.ex, node.ey)) {
      continue;
    }
    addSeg(map, key, node);
  }
  return map;
}

function walkRing(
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
  if (xs.length < 3 || xs.length !== ys.length) return null;
  const dx = Math.abs(units.rawToMm(xs[0]!) - units.rawToMm(xs[xs.length - 1]!));
  const dy = Math.abs(units.rawToMm(ys[0]!) - units.rawToMm(ys[ys.length - 1]!));
  if (dx + dy > 0.05) return null;
  return { xs, ys, arcs };
}

function ringToOutline(
  xs: number[],
  ys: number[],
  edgeArc: AllegroPt[],
  units: AllegroUnits,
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
        pt.isArc = true;
        pt.cxMm = arc.cxMm;
        pt.cyMm = arc.cyMm;
        pt.radiusMm = arc.radiusMm;
        pt.clockwise = arc.clockwise;
      }
    }
    pts.push(pt);
  }
  if (pts.length >= 3) {
    const head = pts[0]!;
    const tail = pts[pts.length - 1]!;
    if (Math.abs(head.xMm - tail.xMm) > 1e-4 || Math.abs(head.yMm - tail.yMm) > 1e-4) {
      pts.push({ ...head });
    } else {
      tail.xMm = head.xMm;
      tail.yMm = head.yMm;
    }
  }
  for (const point of pts) {
    point.yMm = -point.yMm;
    if (point.isArc) {
      point.cyMm = -point.cyMm;
      point.clockwise = !point.clockwise;
    }
  }
  return pts;
}

function shapeOffsets(data: Buffer, keys: Set<number>): Map<number, number> {
  const found = new Map<number, number>();
  const repeated = new Set<number>();
  for (let offset = 0; offset + kShapeSize <= data.length; offset++) {
    // byte1=0：常规铜 FIG_SHAPE；byte1=2：钢网/阻焊等工艺层（与 padFig17 一致）。
    // 仅收 padstack 显式 figKey，故放宽不会误收段载荷里的 0x28。
    // 样板 03 U554 PM_T（5.54×3.43）为 byte1=2；拒之则走铜×0.85 合成膏，PMT ≈6.9。
    if (data[offset] !== 0x28 || (data[offset + 1] !== 0 && data[offset + 1] !== 2)) {
      continue;
    }
    const key = u32(data, offset + 4);
    if (!keys.has(key)) continue;
    if (found.has(key)) {
      repeated.add(key);
      continue;
    }
    found.set(key, offset);
  }
  for (const key of repeated) found.delete(key);
  return found;
}

function readFigures(
  data: Buffer,
  keys: Set<number>,
  units: AllegroUnits,
): Map<number, AllegroPt[]> {
  const result = new Map<number, AllegroPt[]>();
  if (!keys.size) return result;
  const offsets = shapeOffsets(data, keys);
  if (!offsets.size) return result;
  const map = indexSegments(data, units, keys);
  for (const [shapeKey, at] of offsets) {
    const first = u32(data, at + kShapeFirstOff16);
    if (!first || !findSeg(map, first, shapeKey)) continue;
    const ring = walkRing(first, shapeKey, map, units);
    if (!ring) continue;
    const pts = ringToOutline(ring.xs, ring.ys, ring.arcs, units);
    if (pts.length >= 3) result.set(shapeKey, pts);
  }
  return result;
}

function emptyGeom(): AllegroPadGeom {
  return {
    xMm: 0,
    yMm: 0,
    drillMm: 0,
    figType: 0,
    hasCopper: false,
    layers: [],
    keepUnusedInternal: false,
  };
}

/** Build a local FIG ring for regular pad primitives shifted by (dx,dy). */
function regularOutline(
  figType: number,
  sizeXMm: number,
  sizeYMm: number,
  dx: number,
  dy: number,
): AllegroPt[] {
  const hx = sizeXMm * 0.5;
  const hy = sizeYMm * 0.5;
  const pt = (x: number, y: number): AllegroPt => {
    const p = emptyPt();
    p.xMm = x;
    p.yMm = y;
    return p;
  };
  // Circle / square-as-circle → 16-gon approx (compare + export use custom contour).
  if (figType === 2 || (figType === 3 && Math.abs(sizeXMm - sizeYMm) < 1e-4)) {
    const r = Math.max(hx, hy);
    const n = 16;
    const out: AllegroPt[] = [];
    for (let i = 0; i < n; i++) {
      const a = (Math.PI * 2 * i) / n;
      out.push(pt(dx + r * Math.cos(a), dy + r * Math.sin(a)));
    }
    return out;
  }
  // Oblong / capsule (11): stadium along longer axis.
  if (figType === 11 || figType === 6) {
    const alongX = sizeXMm >= sizeYMm;
    const r = alongX ? hy : hx;
    const half = alongX ? hx - r : hy - r;
    if (half <= 1e-6) {
      const n = 16;
      const out: AllegroPt[] = [];
      for (let i = 0; i < n; i++) {
        const a = (Math.PI * 2 * i) / n;
        out.push(pt(dx + r * Math.cos(a), dy + r * Math.sin(a)));
      }
      return out;
    }
    if (alongX) {
      return [
        pt(dx - half, dy - r),
        pt(dx + half, dy - r),
        pt(dx + half, dy + r),
        pt(dx - half, dy + r),
      ];
    }
    return [
      pt(dx - r, dy - half),
      pt(dx + r, dy - half),
      pt(dx + r, dy + half),
      pt(dx - r, dy + half),
    ];
  }
  // Rectangle / square
  return [
    pt(dx - hx, dy - hy),
    pt(dx + hx, dy - hy),
    pt(dx + hx, dy + hy),
    pt(dx - hx, dy + hy),
  ];
}

export interface PadReader {
  read(stackKey: number): AllegroPadGeom;
}

export function createPadReader(index: NativeIndex, units: AllegroUnits): PadReader {
  const offsets: number[] = [];
  const stacks = index.records.get(0x1c);
  if (stacks) {
    for (const key of stacks.keys()) {
      const at = index.find(0x1c, key);
      if (at >= 0) offsets.push(at);
    }
  }
  // Native16 fixed tech slots before copper floor (docs §9.6): SM/PM at 0/4/5/6.
  const kTechSlotToRole: ReadonlyArray<[number, number]> = [
    [0, -1], // Soldermask_Top
    [4, -2], // Soldermask_Bottom
    [5, -3], // Pastemask_Top
    [6, -4], // Pastemask_Bottom
  ];
  /** 0x130c / mils/1000 stacks often use table base 0x70 + copperStart 11. */
  function detectPadTable(at: number, count: number): { base: number; copperStart: number } {
    let best = { base: 0x74, copperStart: 12, score: -1 };
    for (const base of [0x74, 0x70]) {
      for (const copperStart of [12, 11, 10]) {
        let score = 0;
        // 必须覆盖 count 层。只看前 4 层时，0x130c 的 copperStart 11/12 会打平，
        // 先试到的 12 把 AntiPad 当成 Regular，末层 Regular 落到表外（22 BOTTOM 缺盘）。
        const layers = count;
        for (let layerIndex = 0; layerIndex < layers; layerIndex++) {
          const regAt = at + base + (copperStart + layerIndex * 3) * 28;
          const clrAt = regAt + 28;
          const regType = index.word(regAt) & 255;
          const regX = Math.abs(index.word(regAt + 4) | 0);
          const regY = Math.abs(index.word(regAt + 8) | 0);
          const validReg =
            (regType === 2 ||
              regType === 3 ||
              regType === 5 ||
              regType === 6 ||
              regType === 11 ||
              regType === 12 ||
              regType === 22) &&
            (regType === 22 || (regX > 0 && regY > 0));
          if (!validReg) continue;
          score += 10;
          const clrType = index.word(clrAt) & 255;
          const clrX = Math.abs(index.word(clrAt + 4) | 0);
          const clrY = Math.abs(index.word(clrAt + 8) | 0);
          const clrMax = Math.max(clrX, clrY);
          const regMax = Math.max(regX, regY);
          if (clrType === 0 || clrType === 23) score += 1;
          else if (clrMax > regMax) score += 6;
          else if (clrMax === regMax) score += 2;
          else if (clrMax > 0 && clrMax < regMax) score -= 5;
        }
        if (score > best.score) best = { base, copperStart, score };
      }
    }
    return { base: best.base, copperStart: best.copperStart };
  }

  const figKeys = new Set<number>();
  for (const at of offsets) {
    const count = index.word(at + 48) >>> 16;
    if (count < 1 || count > 256) continue;
    const { base, copperStart } = detectPadTable(at, count);
    for (let layer = 0; layer < count; layer++) {
      const slotAt = at + base + (copperStart + layer * 3) * 28;
      if (index.word(slotAt) === 22 && index.word(slotAt + 20)) {
        figKeys.add(index.word(slotAt + 20));
      }
    }
    for (const [slotIndex] of kTechSlotToRole) {
      const slotAt = at + base + slotIndex * 28;
      if (index.word(slotAt) === 22 && index.word(slotAt + 20)) {
        figKeys.add(index.word(slotAt + 20));
      }
    }
  }
  const figures = readFigures(index.data, figKeys, units);
  const cache = new Map<number, AllegroPadGeom>();

  function slot(at: number, layer: AllegroPadLayer): void {
    const type = index.word(at) & 255;
    if (type === 0) return;
    layer.figType = type;
    layer.sizeXMm = units.rawToMm(index.word(at + 4) | 0);
    layer.sizeYMm = units.rawToMm(index.word(at + 8) | 0);
    const dx = units.rawToMm(index.word(at + 12) | 0);
    const dy = units.rawToMm(index.word(at + 16) | 0);
    if (type === 22) {
      const outline = (figures.get(index.word(at + 20)) ?? []).map((point) => ({ ...point }));
      for (const point of outline) {
        point.xMm += dx;
        point.yMm += dy;
        if (point.isArc) {
          point.cxMm += dx;
          point.cyMm += dy;
        }
      }
      layer.outline = outline;
      if (outline.length >= 3) return;
    } else if (
      (type === 2 || type === 3 || type === 5 || type === 6 || type === 11 || type === 12) &&
      layer.sizeXMm > 0 &&
      layer.sizeYMm > 0
    ) {
      if (type === 12) layer.figType = 11;
      else if (type === 3) {
        layer.figType = Math.abs(layer.sizeXMm - layer.sizeYMm) < 1e-4 ? 2 : 5;
      }
      // Regular primitives with local offset → FIG outline so write keeps the shift.
      if (Math.abs(dx) > 1e-9 || Math.abs(dy) > 1e-9) {
        layer.outline = regularOutline(layer.figType, layer.sizeXMm, layer.sizeYMm, dx, dy);
        layer.figType = 22;
      }
      return;
    }
    // Empty-size / unknown type (pre-16.6 padstack layouts often misalign as
    // type 56/76/80/…): vacant slot — keep converting the rest of the board.
    // Must clear sizes too (match AllegroPad16 soft-skip); leftover DBU→mm from
    // misaligned words becomes board-scale rect flashes (e.g. 19 BOTTOM ~46m).
    layer.figType = 0;
    layer.sizeXMm = 0;
    layer.sizeYMm = 0;
    layer.outline = [];
    return;
  }

  /** Tech openings may be ~0.025 mm; skip quietly when empty or unreadable. */
  function tryTechSlot(at: number, layerIndex: number): AllegroPadLayer | null {
    const type = index.word(at) & 255;
    if (type === 0) return null;
    if (type !== 22 && (index.word(at + 12) !== 0 || index.word(at + 16) !== 0)) return null;
    const sizeXMm = units.rawToMm(Math.abs(index.word(at + 4) | 0));
    const sizeYMm = units.rawToMm(Math.abs(index.word(at + 8) | 0));
    const layer: AllegroPadLayer = {
      layerIndex,
      sizeXMm,
      sizeYMm,
      figType: type,
      outline: [],
    };
    if (type === 22) {
      const outline = (figures.get(index.word(at + 20)) ?? []).map((point) => ({ ...point }));
      const dx = units.rawToMm(index.word(at + 12) | 0);
      const dy = units.rawToMm(index.word(at + 16) | 0);
      for (const point of outline) {
        point.xMm += dx;
        point.yMm += dy;
        if (point.isArc) {
          point.cxMm += dx;
          point.cyMm += dy;
        }
      }
      layer.outline = outline;
      if (outline.length < 3) return null;
      return layer;
    }
    if (
      !(type === 2 || type === 3 || type === 5 || type === 6 || type === 11 || type === 12) ||
      sizeXMm < 0.001 ||
      sizeYMm < 0.001
    ) {
      return null;
    }
    if (type === 12) layer.figType = 11;
    else if (type === 3) {
      layer.figType = Math.abs(sizeXMm - sizeYMm) < 1e-4 ? 2 : 5;
    }
    return layer;
  }

  function readAt(at: number): AllegroPadGeom {
    const count = index.word(at + 48) >>> 16;
    const { base, copperStart } = detectPadTable(at, count);
    const end = at + base + (Math.max(10, copperStart) + count * 3) * 28 - 4;
    if (at < 0 || count < 1 || count > 256 || end > index.data.length) {
      return emptyGeom();
    }
    // PADSTACK head 高字节 = 绝对起始铜层（VIA8C16_L7_TO_L10→6；L3_L10→2）。
    // 槽表仅存 count 层相对几何；禁把盲孔/底侧栈重映射成 0…n−1（TOP 过闪共性）。
    const startLayer = index.word(at) >>> 24;
    const result = emptyGeom();
    result.drillMm = units.rawToMm(index.word(at + 16) | 0);
    // 16.x padstack +43：1=不抑制未连接内层盘，2=允许抑制。与 30 金标 unused 闪盘逐栈对齐。
    result.keepUnusedInternal = at + 43 < index.data.length && index.data[at + 43] === 1;
    for (let layerIndex = 0; layerIndex < count; layerIndex++) {
      const absLayer = startLayer + layerIndex;
      const layer: AllegroPadLayer = {
        layerIndex: absLayer,
        sizeXMm: 0,
        sizeYMm: 0,
        figType: 0,
        outline: [],
      };
      const baseOff = copperStart + layerIndex * 3;
      slot(at + base + baseOff * 28, layer);
      // Slot+1 = plane clearance flash (matches gold Negative D03; UI may label
      // Thermal). Prefer valid circle/obround ≥ Regular; ignore null type-23 gaps.
      // Keep AntiPad-only layers (Null REGULAR-PAD) so writers can emit pad_use_type=3
      // without inventing a Regular diameter from the stack summary sizeMm.
      const clearProbe: AllegroPadLayer = {
        layerIndex: absLayer,
        sizeXMm: 0,
        sizeYMm: 0,
        figType: 0,
        outline: [],
      };
      slot(at + base + (baseOff + 1) * 28, clearProbe);
      if (
        clearProbe.figType !== 0 &&
        clearProbe.sizeXMm > 0.05 &&
        clearProbe.sizeXMm < 20 &&
        clearProbe.sizeYMm > 0.05 &&
        clearProbe.sizeYMm < 20 &&
        Math.max(clearProbe.sizeXMm, clearProbe.sizeYMm) >=
          Math.max(layer.sizeXMm, layer.sizeYMm) - 1e-6
      ) {
        layer.clearSizeXMm = clearProbe.sizeXMm;
        layer.clearSizeYMm = clearProbe.sizeYMm;
      }
      // Slot+2 THERMAL-PAD 闪径：与 17.x readSubSlot 一致，接受非零 type + 合法尺寸
      //（Native16 实证多为 type 2/6 圆，不限 type 23；不走 slot() 以免非铜 FIG 被清空）。
      const thermAt = at + base + (baseOff + 2) * 28;
      const thermType = index.word(thermAt) & 255;
      if (thermType !== 0) {
        const a = Math.abs(index.word(thermAt + 4) | 0);
        const b = Math.abs(index.word(thermAt + 8) | 0);
        const c = Math.abs(index.word(thermAt + 12) | 0);
        // 布局 A: type,0,w,h；布局 B: type,w,h,pad（与 AllegroPadGeom::readSubSlot 同口径）
        let rawX = 0;
        let rawY = 0;
        if (a === 0 && b > 0 && c > 0) {
          rawX = b;
          rawY = c;
        } else if (a > 0 && b > 0) {
          rawX = a;
          rawY = b;
        }
        const tx = units.rawToMm(rawX);
        const ty = units.rawToMm(rawY);
        if (tx > 0.01 && tx < 5 && ty > 0.01 && ty < 5) {
          layer.thermalSizeXMm = tx;
          layer.thermalSizeYMm = ty;
        }
      }
      const hasRegular = layer.figType !== 0;
      const hasClear =
        (layer.clearSizeXMm ?? 0) > 0.05 && (layer.clearSizeYMm ?? 0) > 0.05;
      const hasThermal =
        (layer.thermalSizeXMm ?? 0) > 0.01 && (layer.thermalSizeYMm ?? 0) > 0.01;
      if (!hasRegular && !hasClear && !hasThermal) continue;
      if (!result.hasCopper && hasRegular) {
        result.xMm = layer.sizeXMm;
        result.yMm = layer.sizeYMm;
        result.figType = layer.figType;
      }
      if (hasRegular || hasClear) result.hasCopper = true;
      result.layers.push(layer);
    }
    for (const [slotIndex, role] of kTechSlotToRole) {
      const tech = tryTechSlot(at + base + slotIndex * 28, role);
      if (tech) result.layers.push(tech);
    }
    // Pre-16.6 / misaligned stacks may yield no readable copper — empty geom,
    // caller still places the pin (drill/copper may come from other layers later).
    return result;
  }

  return {
    read(stackKey: number): AllegroPadGeom {
      const hit = cache.get(stackKey);
      if (hit) return hit;
      const at = index.find(0x1c, stackKey);
      if (at < 0) return emptyGeom();
      const geom = readAt(at);
      cache.set(stackKey, geom);
      return geom;
    },
  };
}

function blankPad(): AllegroPad {
  return {
    refdes: "",
    number: "",
    xMm: 0,
    yMm: 0,
    sizeXMm: 0,
    sizeYMm: 0,
    drillMm: 0,
    figType: 0,
    layerGeometries: [],
    hasCopper: true,
    keepUnusedInternal: false,
    stackName: "",
    netName: "",
    sourcePinKey: 0,
    sourceDefKey: 0,
    sourceInstKey: 0,
    boardLevel: false,
    isMechanical: false,
    angleDeg: 0,
    onBottom: false,
    ownerName: "",
  };
}

function readPin(
  index: NativeIndex,
  at: number,
  place: number,
  board: AllegroBoard,
): AllegroPad {
  const def = index.find(0x0d, index.word(at + 32));
  const stack = def < 0 ? -1 : index.find(0x1c, index.word(def + 24));
  if (def < 0 || stack < 0) {
    throw new AllegroImportError(
      `16.6 引脚引用缺失或歧义：instance=${index.word(at + 4)} pin=${index.word(at + 32)}`,
    );
  }
  const branch = index.word(at + 12);
  // Missing/ambiguous BRANCH→NET is soft: pin still places; net name may be empty.
  const pad = blankPad();
  pad.sourcePinKey = index.word(def + 4);
  pad.sourceInstKey = index.word(place + 4);
  pad.sourceDefKey = index.owners.get(pad.sourceInstKey) ?? 0;
  pad.number = index.names.get(index.word(def + 8)) ?? "";
  pad.xMm = board.units.rawToMm(index.word(def + 16) | 0);
  pad.yMm = board.units.rawToMm(index.word(def + 20) | 0);
  pad.angleDeg = (index.word(def + 36) | 0) / 1000;
  pad.stackName = index.names.get(index.word(stack + 12)) ?? "";
  pad.netName = index.netName(branch);
  const comp = index.find(7, index.word(place + 12));
  if (comp >= 0 && index.word(comp + 12) === pad.sourceInstKey) {
    pad.refdes = index.names.get(index.word(comp + 20)) ?? "";
  }
  pad.boardLevel = !pad.refdes;
  pad.isMechanical = !pad.number;
  if (pad.boardLevel) {
    const mirror = (index.word(place) >>> 16) === 1;
    const angle = (index.word(place + 24) | 0) / 1000;
    const rad = angle * DEG;
    const x = mirror ? -pad.xMm : pad.xMm;
    const y = pad.yMm;
    pad.xMm =
      board.units.rawToMm(index.word(place + 28) | 0) + x * Math.cos(rad) - y * Math.sin(rad);
    pad.yMm =
      board.units.rawToMm(index.word(place + 32) | 0) + x * Math.sin(rad) + y * Math.cos(rad);
    pad.angleDeg = angle + (mirror ? -pad.angleDeg : pad.angleDeg);
    pad.onBottom = mirror;
    const defAt = index.find(0x2b, pad.sourceDefKey);
    pad.ownerName = defAt < 0 ? "" : (index.names.get(index.word(defAt + 8)) ?? "");
  }
  return pad;
}

function pasteSquare(dx: number, dy: number, half: number): AllegroPadLayer {
  const outline: AllegroPt[] = [];
  for (const [x, y] of [
    [dx - half, dy - half],
    [dx + half, dy - half],
    [dx + half, dy + half],
    [dx - half, dy + half],
    [dx - half, dy - half],
  ] as const) {
    const pt = emptyPt();
    pt.xMm = x;
    pt.yMm = y;
    outline.push(pt);
  }
  return {
    layerIndex: -3,
    sizeXMm: half * 2,
    sizeYMm: half * 2,
    figType: 22,
    outline,
    syntheticPaste: true,
  };
}

/**
 * Cadence named multi-flash paste when tech slot is empty:
 * - `S315P4S130` → 3.15 pad, 2×2 of 1.30
 * - `R40_120P2S40` → 0.40×1.20 pad, 2 of 0.40 along long axis
 */
function expandNamedPasteArray(layers: AllegroPadLayer[], stackName: string): AllegroPadLayer[] {
  if (layers.some((l) => l.layerIndex === -3 || l.layerIndex === -4)) return layers;
  const name = stackName.trim();
  const sq = /^S(\d+)P(\d+)S(\d+)$/i.exec(name);
  const rect = /^R(\d+)_(\d+)P(\d+)S(\d+)$/i.exec(name);
  const out = layers.slice();
  if (sq) {
    const pasteCount = Number(sq[2]);
    const pasteMm = Number(sq[3]) / 100;
    const padMm = Number(sq[1]) / 100;
    if (pasteCount !== 4 || !(pasteMm > 0.05 && padMm > 2 * pasteMm)) return layers;
    // 2×2：开窗间距约 0.3 mm（样板 03 金标中心距 1.6 = 1.3+0.3）。
    const between = Math.min(0.3, Math.max(0.05, padMm - 2 * pasteMm));
    const off = pasteMm / 2 + between / 2;
    const half = pasteMm / 2;
    for (const [dx, dy] of [
      [-off, -off],
      [-off, off],
      [off, off],
      [off, -off],
    ] as const) {
      out.push(pasteSquare(dx, dy, half));
    }
    return out;
  }
  if (rect) {
    const pasteCount = Number(rect[3]);
    const pasteMm = Number(rect[4]) / 100;
    const padW = Number(rect[1]) / 100;
    const padH = Number(rect[2]) / 100;
    if (pasteCount !== 2 || !(pasteMm > 0.05)) return layers;
    const alongY = padH >= padW;
    const span = alongY ? padH : padW;
    if (!(span > 2 * pasteMm)) return layers;
    const between = Math.max(0.05, span - 2 * pasteMm);
    const off = pasteMm / 2 + between / 2;
    const half = pasteMm / 2;
    const offsets = alongY
      ? ([
          [0, -off],
          [0, off],
        ] as const)
      : ([
          [-off, 0],
          [off, 0],
        ] as const);
    for (const [dx, dy] of offsets) out.push(pasteSquare(dx, dy, half));
    return out;
  }
  // 样板 03：U554_* 等热焊盘铜 FIG22 有、钢网槽空 → 克隆到 Paste_Top。
  // 金标膏略小于铜（XOR 曾 file2 多 ~3.4/盘）→ 轮廓相对质心缩到 ~85%。
  const cu = layers.find(
    (l) => l.layerIndex >= 0 && l.figType === 22 && (l.outline?.length ?? 0) >= 3,
  );
  if (cu) {
    let cx = 0;
    let cy = 0;
    for (const p of cu.outline) {
      cx += p.xMm;
      cy += p.yMm;
    }
    cx /= cu.outline.length;
    cy /= cu.outline.length;
    const scale = 0.85;
    const outline = cu.outline.map((p) => {
      const q = emptyPt();
      q.xMm = cx + (p.xMm - cx) * scale;
      q.yMm = cy + (p.yMm - cy) * scale;
      return q;
    });
    out.push({
      layerIndex: -3,
      sizeXMm: cu.sizeXMm * scale,
      sizeYMm: cu.sizeYMm * scale,
      figType: 22,
      outline,
      syntheticPaste: true,
    });
    return out;
  }
  return layers;
}

export function readPins(index: NativeIndex, board: AllegroBoard, reader: PadReader): AllegroPad[] {
  const result: AllegroPad[] = [];
  let openChains = 0;
  const keys = [...index.owners.keys()].sort((a, b) => a - b);
  for (const key of keys) {
    const place = index.find(0x2d, key);
    if (place < 0) continue;
    let current = index.word(place + 40);
    const seen = new Set<number>();
    while (current !== 0 && current !== key && !seen.has(current)) {
      const at = index.find(0x32, current);
      if (at < 0 || index.word(at + 24) !== key) break;
      seen.add(current);
      const pad = readPin(index, at, place, board);
      const defAt = index.find(0x0d, index.word(at + 32));
      const stackKey = defAt >= 0 ? index.word(defAt + 24) : 0;
      const geom = reader.read(stackKey);
      pad.sizeXMm = geom.xMm;
      pad.sizeYMm = geom.yMm;
      pad.drillMm = geom.drillMm;
      pad.figType = geom.figType;
      pad.hasCopper = geom.hasCopper;
      pad.keepUnusedInternal = !!geom.keepUnusedInternal;
      pad.layerGeometries = expandNamedPasteArray(geom.layers, pad.stackName);
      result.push(pad);
      current = index.word(at + 20);
    }
    if (current !== 0 && current !== key) openChains++;
  }
  board.notes.push(
    `pads16: explicit pins=${result.length}` +
      (openChains ? ` soft_skip open_chains=${openChains}` : ""),
  );
  return result;
}
