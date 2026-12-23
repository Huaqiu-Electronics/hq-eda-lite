/** Native16 单环 FIG_SHAPE 的段索引和铜形读取。 */
import { f32, i32, readArcTriple, u32 } from "./buf.js";
import { emptyPt, type AllegroPt } from "./types.js";
import type { AllegroUnits } from "./units.js";

// 以下记录大小适用单环 FIG22。FLASH 定义的多个 SHAPE 由 thermalFigures16 读取。
const kSegSize = 44;
const kArcSize = 80;
const kShapeSize = 76;
const kShapeFirstOff16 = 32;
const kXMin = -600000;
const kXMax = 900000;
const kYMin = -200000;
const kYMax = 1600000;

// 端点与中心仍是源 DBU，半径字段在通过 ARC 校验后转为毫米。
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

/** 同键可能出现在不同 SHAPE 载荷中，保留父键以便沿链校验。 */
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

/** 沿 next 读取时只接受当前父形的边段，避免跨轮廓串链。 */
function findSeg(map: SegMap, key: number, parent: number): SegNode | undefined {
  const list = map.get(key);
  if (!list) return undefined;
  return list.find((node) => node.parent === parent);
}

/** 旧式仅有半径的单环弧，端点及半径均采用源坐标单位。 */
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
  // 两个圆心分居弦的两侧，反向遍历时需同时反转源弧方向。
  const cands = [
    [mx - uy * h, my + ux * h],
    [mx + uy * h, my - ux * h],
  ];
  return { cx: cands[pick]![0]!, cy: cands[pick]![1]!, clockwise: preferCw };
}

/** 已由 padstack 引用的局部 FIG 坐标不受板级窗口限制。 */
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
    // 新旧版共用字段起点，双精度三元组需要同时通过弦与两端半径校验。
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

/** 按原始键串接，点与到达弧一一对应。首点的边属性由闭合段提供。 */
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
        // 先在源单位中求圆心，最后一次转换为毫米，避免重复缩放半径。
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

/** 保留显式闭合边上的圆参数，不能简单删除最后一个重复顶点。 */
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
  // 金标 Artwork MACRO 与 FIG 局部坐标同向（30 MACRO30 圆端在 +Y）。
  // 保留源 Y；实例旋转由导出按 +world 烘焙。
  return pts;
}

/** 按显式引用收集唯一 SHAPE，重键全部排除。 */
function shapeOffsets(data: Buffer, keys: Set<number>, edges: SegMap): Map<number, number> {
  const found = new Map<number, number>();
  const repeated = new Set<number>();
  for (let offset = 0; offset + kShapeSize <= data.length; offset++) {
    // byte1=0：常规铜 FIG_SHAPE；byte1=2：钢网/阻焊等工艺层（与 padFig17 一致）。
    // 样板 03 U554 PM_T（5.54×3.43）为 byte1=2；拒之则走铜×0.85 合成膏，PMT ≈6.9。
    if (data[offset] !== 0x28 || (data[offset + 1] !== 0 && data[offset + 1] !== 2)) {
      continue;
    }
    const key = u32(data, offset + 4);
    if (!keys.has(key)) continue;
    // 段内的 next 低字也可能是 0x0228，其后紧跟 parent。先核实首段回指再判断重键。
    const first = u32(data, offset + kShapeFirstOff16);
    if (!first || !findSeg(edges, first, key)) continue;
    if (found.has(key)) {
      repeated.add(key);
      continue;
    }
    found.set(key, offset);
  }
  for (const key of repeated) found.delete(key);
  return found;
}

/** 每板共享一次段索引。未引用常规 FIG 的板无需扫描普通单环。 */
export function readFigures(
  data: Buffer,
  keys: Set<number>,
  units: AllegroUnits,
): Map<number, AllegroPt[]> {
  const result = new Map<number, AllegroPt[]>();
  if (!keys.size) return result;
  const map = indexSegments(data, units, keys);
  const offsets = shapeOffsets(data, keys, map);
  for (const [shapeKey, at] of offsets) {
    const first = u32(data, at + kShapeFirstOff16);
    const ring = walkRing(first, shapeKey, map, units);
    if (!ring) continue;
    const pts = ringToOutline(ring.xs, ring.ys, ring.arcs, units);
    if (pts.length >= 3) result.set(shapeKey, pts);
  }
  return result;
}
