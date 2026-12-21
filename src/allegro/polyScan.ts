/** ETCH SHAPE pours (ScanShapes + ScanVoids). Native16 uses first@+32 / segLayout16; 17.x uses +40. */

import { i32, u32 } from "./buf.js";
import { NativeIndex } from "./objects.js";
import { readStringTable } from "./strings.js";
import { bindPourNets17, scanBranches17 } from "./trackScan17.js";
import {
  kClassBoard,
  kClassBoundary,
  kClassEtch,
  kFrectSize,
  kKeyMax,
  kShapeFirstOff16,
  kShapeFirstOff17,
  kShapeParentOff,
  kShapeSize,
  kSpanMin,
  kSubDesignOut,
  kSubOutline,
  kTypeBranch,
  kTypeFrect,
  kTypeLine,
  kTypeShape,
  kLineFirstOff,
  kLineSize,
  kTypeVoid,
  kVoidFirstAlt,
  kVoidFirstOff,
  kVoidParentOff,
  kVoidSize,
} from "./scanLimits.js";
import { expandBoxPct, inBoard, makeArcLayout, makeBoardBox, makeSegLayout, type BoardBox } from "./scanLayout.js";
import {
  cloneSegMap,
  closeRingMm,
  findSeg,
  indexArcNodes,
  indexSegNodes,
  isClosedRing,
  makePolyPts,
  ringIsBadPour,
  walkSegRing,
  type SegMap,
  type SegNode,
} from "./scanRing.js";
import { emptyPt, type AllegroBoard, type AllegroPoly, type AllegroPt, type AllegroSeg } from "./types.js";
import type { AllegroUnits } from "./units.js";

interface PourCand {
  poly: AllegroPoly;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  shapeKey: number;
}

interface OutlinePick {
  score: number;
  poly: AllegroPoly | null;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

function blankOutline(): OutlinePick {
  return { score: 0, poly: null, minX: 0, maxX: 0, minY: 0, maxY: 0 };
}

function netMaps(board: AllegroBoard, data: Buffer): {
  netByKey: Map<number, string>;
  netByBranch: Map<number, string>;
} {
  const netByKey = new Map<number, string>();
  for (const net of board.nets) {
    if (net.key && net.name.trim()) netByKey.set(net.key, net.name.trim());
  }
  return { netByKey, netByBranch: scanBranches17(data, netByKey) };
}

function collectExempt(data: Buffer): Set<number> {
  const keys = new Set<number>();
  for (let i = 0; i + kShapeSize <= data.length; i++) {
    if (data[i] !== kTypeShape || data[i + 1] !== 0 || data[i + 2] !== kClassBoard) continue;
    const sub = data[i + 3]!;
    if (sub !== kSubOutline && sub !== kSubDesignOut) continue;
    const key = u32(data, i + 4);
    if (key) keys.add(key);
  }
  // DESIGN_OUTLINE / OUTLINE 也常写成 BOARD LINE，段链 parent 是 LINE 键。
  for (let i = 0; i + kLineSize <= data.length; i++) {
    if (data[i] !== kTypeLine || data[i + 1] !== 0 || data[i + 2] !== kClassBoard) continue;
    const sub = data[i + 3]!;
    if (sub !== kSubOutline && sub !== kSubDesignOut) continue;
    const key = u32(data, i + 4);
    if (key) keys.add(key);
  }
  for (let i = 0; i + kVoidSize <= data.length; i++) {
    if (data[i] !== kTypeVoid || data[i + 1] !== 0) continue;
    const layerClass = data[i + 2]!;
    if (layerClass !== kClassEtch && layerClass !== kClassBoundary) continue;
    const key = u32(data, i + 4);
    if (key) keys.add(key);
  }
  return keys;
}

function voidHasSegChain(voidKey: number, byKeyArc: SegMap): boolean {
  if (!voidKey) return false;
  for (const nodes of byKeyArc.values()) {
    for (const node of nodes) {
      if (node.parent === voidKey) return true;
    }
  }
  return false;
}

function resolveVoidFirst(
  data: Buffer,
  voidOff: number,
  voidKey: number,
  byKeyArc: SegMap,
): number {
  for (const off of [kVoidFirstOff, kVoidFirstAlt]) {
    const first = u32(data, voidOff + off);
    if (first && findSeg(byKeyArc, first, voidKey)) return first;
  }
  return 0;
}

/**
 * SHAPE → 网名 / 对象链。
 * 槽位顺序与 V5 ScanShapes 一致（+68/+64/+12/+8）。
 * Cadence 可存在 string-table 空名 NET：BRANCH→NET 仍是正式链接，不能当伪 SHAPE 丢掉。
 */
function shapeNetLink(
  data: Buffer,
  at: number,
  netByKey: Map<number, string>,
  netByBranch: Map<number, string>,
  index: NativeIndex | null,
): { name: string; linked: boolean } {
  for (const off of [68, 64, 12, 8]) {
    const link = u32(data, at + off);
    if (!link) continue;
    const named = netByKey.get(link) || netByBranch.get(link) || "";
    if (named) return { name: named, linked: true };
    if (!index) continue;
    const branchAt = index.find(4, link);
    if (branchAt >= 0) {
      const netA = index.word(branchAt + 12);
      const netB = index.word(branchAt + 8);
      for (const netKey of [netA, netB]) {
        if (!netKey) continue;
        const netAt = index.find(0x1b, netKey);
        if (netAt < 0) continue;
        const name = index.names.get(index.word(netAt + 12)) ?? "";
        return { name, linked: true };
      }
    }
    const netAt = index.find(0x1b, link);
    if (netAt >= 0) {
      const name = index.names.get(index.word(netAt + 12)) ?? "";
      return { name, linked: true };
    }
  }
  return { name: "", linked: false };
}

function tryVoidCircle(
  data: Buffer,
  node: SegNode,
  voidKey: number,
  units: AllegroUnits,
  segLayout16: boolean,
): AllegroPt[] | null {
  if (!node.isArc || node.fileOff < 0) return null;
  const endGap = Math.abs(node.sx - node.ex) + Math.abs(node.sy - node.ey);
  const closed = node.exactRadius ? endGap === 0 : endGap <= 20;
  if (!closed || (node.next !== voidKey && node.next !== 0)) return null;
  const base = node.fileOff;
  const ext0 = segLayout16 ? 64 : 68;
  if (base + ext0 + 16 > data.length) return null;
  const x0 = i32(data, base + ext0);
  const y0 = i32(data, base + ext0 + 4);
  const x1 = i32(data, base + ext0 + 8);
  const y1 = i32(data, base + ext0 + 12);
  const cx = node.exactRadius ? node.centerX : 0.5 * (x0 + x1);
  const cy = node.exactRadius ? node.centerY : 0.5 * (y0 + y1);
  const rad = Math.hypot(node.sx - cx, node.sy - cy);
  const radBox = 0.5 * Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
  const useRad = Math.max(rad, radBox);
  if (useRad < 1) return null;
  const scale = units.rawToMm(1);
  const cxMm = cx * scale;
  const cyMm = cy * scale;
  const radMm = node.exactRadius ? node.radiusMm : useRad * scale;
  if (!(radMm > 0)) return null;
  const pts: AllegroPt[] = [];
  for (let i = 0; i < 3; i++) {
    const a = (2 * Math.PI * i) / 3;
    const pt = emptyPt();
    pt.xMm = cxMm + radMm * Math.cos(a);
    pt.yMm = cyMm + radMm * Math.sin(a);
    pt.isArc = true;
    pt.cxMm = cxMm;
    pt.cyMm = cyMm;
    pt.radiusMm = radMm;
    pt.clockwise = false;
    pt.widthMm = units.rawToMm(node.width);
    pts.push(pt);
  }
  closeRingMm(pts);
  return pts.length >= 3 ? pts : null;
}

function attachVoids(
  data: Buffer,
  byKeyArc: SegMap,
  units: AllegroUnits,
  pours: PourCand[],
  segLayout16: boolean,
): number {
  const idx = new Map<number, number>();
  for (let i = 0; i < pours.length; i++) {
    const key = pours[i]!.shapeKey;
    if (!key) continue;
    const span = Math.max(pours[i]!.maxX - pours[i]!.minX, pours[i]!.maxY - pours[i]!.minY);
    const prev = idx.get(key);
    if (prev === undefined) {
      idx.set(key, i);
      continue;
    }
    const prevSpan = Math.max(
      pours[prev]!.maxX - pours[prev]!.minX,
      pours[prev]!.maxY - pours[prev]!.minY,
    );
    if (span > prevSpan) idx.set(key, i);
  }
  if (!idx.size) return 0;
  let total = 0;
  for (let i = 0; i + kVoidSize <= data.length; i++) {
    if (data[i] !== kTypeVoid || data[i + 1] !== 0 || data[i + 2] !== kClassEtch) continue;
    const voidKey = u32(data, i + 4);
    if (!voidKey || voidKey > kKeyMax) continue;
    if (!voidHasSegChain(voidKey, byKeyArc)) continue;
    const parent = u32(data, i + kVoidParentOff);
    const hostAt = idx.get(parent);
    if (hostAt === undefined) continue;
    const host = pours[hostAt]!;
    const first = resolveVoidFirst(data, i, voidKey, byKeyArc);
    let hole: AllegroPt[] = [];
    if (first) {
      const ring = walkSegRing(first, voidKey, byKeyArc, units);
      if (ring && isClosedRing(ring.xs, ring.ys, units)) {
        hole = makePolyPts(ring.xs, ring.ys, ring.arcs, units, true);
      } else {
        const arc = findSeg(byKeyArc, first, voidKey);
        if (arc) hole = tryVoidCircle(data, arc, voidKey, units, segLayout16) ?? [];
      }
    }
    closeRingMm(hole);
    if (hole.length < 3) continue;
    host.poly.holes.push(hole);
    total++;
  }
  return total;
}

/** Drop huge ETCH shells with almost no VOIDs when the layer still has many siblings (ScanVoids::dropBarePlanes). */
function dropBarePlanes(
  etch: PourCand[],
  placeSpanX: number,
  placeSpanY: number,
): number {
  const placeSpan = Math.max(1, Math.max(placeSpanX, placeSpanY));
  const layerCount = new Map<number, number>();
  for (const cand of etch) {
    layerCount.set(cand.poly.layerIndex, (layerCount.get(cand.poly.layerIndex) ?? 0) + 1);
  }
  let dropped = 0;
  const kept: PourCand[] = [];
  for (const cand of etch) {
    if (cand.poly.sourceKey) {
      kept.push(cand);
      continue;
    }
    const span = Math.max(cand.maxX - cand.minX, cand.maxY - cand.minY);
    const huge = span * 5 >= placeSpan * 4;
    const bare = cand.poly.holes.length < 8;
    const hasSiblings = (layerCount.get(cand.poly.layerIndex) ?? 0) >= 3;
    if (huge && bare && hasSiblings) {
      dropped++;
      continue;
    }
    kept.push(cand);
  }
  etch.length = 0;
  etch.push(...kept);
  return dropped;
}

function insideOutline(pourBox: BoardBox, cand: PourCand): boolean {
  const marginX = Math.max(1000, Math.trunc((pourBox.xMax - pourBox.xMin) / 50));
  const marginY = Math.max(1000, Math.trunc((pourBox.yMax - pourBox.yMin) / 50));
  const cx = Math.trunc((cand.minX + cand.maxX) / 2);
  const cy = Math.trunc((cand.minY + cand.maxY) / 2);
  if (
    cx < pourBox.xMin - marginX ||
    cx > pourBox.xMax + marginX ||
    cy < pourBox.yMin - marginY ||
    cy > pourBox.yMax + marginY
  ) {
    return false;
  }
  const spillX = Math.max(0, pourBox.xMin - cand.minX) + Math.max(0, cand.maxX - pourBox.xMax);
  const spillY = Math.max(0, pourBox.yMin - cand.minY) + Math.max(0, cand.maxY - pourBox.yMax);
  const spanX = Math.max(1, cand.maxX - cand.minX);
  const spanY = Math.max(1, cand.maxY - cand.minY);
  const ovX0 = Math.max(cand.minX, pourBox.xMin);
  const ovX1 = Math.min(cand.maxX, pourBox.xMax);
  const ovY0 = Math.max(cand.minY, pourBox.yMin);
  const ovY1 = Math.min(cand.maxY, pourBox.yMax);
  if (ovX1 > ovX0 && ovY1 > ovY0) {
    const ov = (ovX1 - ovX0) * (ovY1 - ovY0);
    const boxA =
      Math.max(1, pourBox.xMax - pourBox.xMin) * Math.max(1, pourBox.yMax - pourBox.yMin);
    if (boxA > 0 && ov * 5 >= boxA * 4) return true;
  }
  return spillX * 2 <= spanX && spillY * 2 <= spanY;
}

/**
 * BRANCH 必须在 +12 引用真实 NET 对象键（BRANCH→NET 对象链）。
 * 只看 type 字节会把载荷里的 0x04 假记录（如 key=22）收成 BRANCH，
 * 进而让 0x0e 假 FRECT 铺出整板矩形（09/42 TOP）。
 */
function collectBranchKeys(
  data: Buffer,
  index: NativeIndex | null,
  netKeys: Set<number>,
): Set<number> {
  const keys = new Set<number>();
  if (index) {
    const group = index.records.get(kTypeBranch);
    if (group) {
      for (const [key, offsets] of group) {
        if (offsets.some((at) => netKeys.has(u32(data, at + 12)))) keys.add(key);
      }
    }
    return keys;
  }
  for (let i = 0; i + 16 <= data.length; i += 4) {
    if (data[i] !== kTypeBranch || data[i + 2] !== 0 || data[i + 3] !== 0) continue;
    const key = u32(data, i + 4);
    if (key && netKeys.has(u32(data, i + 12))) keys.add(key);
  }
  return keys;
}

function rectPts(minX: number, minY: number, maxX: number, maxY: number): AllegroPt[] {
  const corners: Array<[number, number]> = [
    [minX, minY],
    [maxX, minY],
    [maxX, maxY],
    [minX, maxY],
    [minX, minY],
  ];
  return corners.map(([x, y]) => {
    const p = emptyPt();
    p.xMm = x;
    p.yMm = y;
    return p;
  });
}

/** ETCH FRECTANGLE → 实心铺铜。金标按 G36 填充，不是描边。 */
function appendEtchFrects(
  board: AllegroBoard,
  data: Buffer,
  pours: AllegroPoly[],
  index: NativeIndex | null,
  netByKey: Map<number, string>,
  netByBranch: Map<number, string>,
): number {
  const netKeys = new Set<number>();
  for (const net of board.nets) {
    if (net.key) netKeys.add(net.key);
  }
  const branches = collectBranchKeys(data, index, netKeys);
  if (!branches.size) return 0;
  const box = expandBoxPct(makeBoardBox(board), 35);
  const seen = new Set(pours.map((p) => p.sourceKey ?? 0).filter((k) => k !== 0));
  let added = 0;
  for (let i = 0; i + kFrectSize <= data.length; i += 4) {
    if (data[i] !== kTypeFrect || (data[i + 1] ?? 0) > 2 || data[i + 2] !== kClassEtch) continue;
    const key = u32(data, i + 4);
    if (!key || key > kKeyMax || seen.has(key)) continue;
    const parent = u32(data, i + 12);
    if (!parent || !branches.has(parent) || board.fpDefKeys.has(parent)) continue;
    const layer = data[i + 3] ?? 0;
    if (layer >= board.copperCount) continue;
    const minX = board.units.rawToMm(i32(data, i + 28));
    const minY = board.units.rawToMm(i32(data, i + 32));
    const maxX = board.units.rawToMm(i32(data, i + 36));
    const maxY = board.units.rawToMm(i32(data, i + 40));
    if (!(maxX > minX && maxY > minY)) continue;
    if (!inBoard(minX, minY, box) || !inBoard(maxX, maxY, box)) continue;
    const netName =
      (index ? index.netName(parent) : "") ||
      netByBranch.get(parent) ||
      netByKey.get(parent) ||
      "";
    pours.push({
      layerIndex: layer,
      netName,
      sourceKey: key,
      pts: rectPts(minX, minY, maxX, maxY),
      holes: [],
    });
    seen.add(key);
    added++;
  }
  return added;
}

function scanEtch(board: AllegroBoard, data: Buffer): AllegroPoly[] {
  const units = board.units;
  const layout16 = board.segLayout16;
  const shapeFirstOff = layout16 ? kShapeFirstOff16 : kShapeFirstOff17;
  const { netByKey, netByBranch } = netMaps(board, data);
  // Native16：用对象索引识别 BRANCH→NET（含空名 NET）；17.x 无此索引需求。
  let nativeIndex: NativeIndex | null = null;
  if (layout16) {
    const { names, objectStart } = readStringTable(data);
    if (names.size > 0 && objectStart < data.length) {
      nativeIndex = new NativeIndex(data, names, objectStart);
    }
  }
  const netLinkedKeys = new Set<number>();
  const box = makeBoardBox(board);
  const soft = expandBoxPct(box, 35);
  const exempt = collectExempt(data);
  const layout = makeSegLayout(layout16);
  const lines = indexSegNodes(data, soft, layout, exempt);
  const arcs = cloneSegMap(lines);
  indexArcNodes(data, soft, makeArcLayout(layout16), units, exempt, arcs);

  const spanMaxX = Math.max(1500000, (box.xMax - box.xMin) * 2);
  const spanMaxY = Math.max(1500000, (box.yMax - box.yMin) * 2);
  const placeSpanX = Math.max(1, box.coreXMax - box.coreXMin);
  const placeSpanY = Math.max(1, box.coreYMax - box.coreYMin);
  const spanMinX = Math.min(kSpanMin, Math.max(2000, Math.trunc(placeSpanX / 2)));
  const spanMinY = Math.min(kSpanMin, Math.max(2000, Math.trunc(placeSpanY / 2)));
  const placeArea = placeSpanX * placeSpanY;
  const etch: PourCand[] = [];
  let official = blankOutline();
  let boardPick = blankOutline();
  let rejectedOpen = 0;
  let rejectedBox = 0;
  let rejectedCore = 0;

  const overlap = (minX: number, maxX: number, minY: number, maxY: number) => {
    const ix0 = Math.max(minX, box.coreXMin);
    const ix1 = Math.min(maxX, box.coreXMax);
    const iy0 = Math.max(minY, box.coreYMin);
    const iy1 = Math.min(maxY, box.coreYMax);
    if (ix1 <= ix0 || iy1 <= iy0) return 0;
    return (ix1 - ix0) * (iy1 - iy0);
  };

  for (let i = 0; i + kShapeSize <= data.length; i++) {
    // Match V5 ScanShapes: type byte only. byte1 may be 0 or flags (e.g. 2);
    // closed-ring / findSeg rejects ASCII false positives.
    if (data[i] !== kTypeShape) continue;
    const layerClass = data[i + 2]!;
    if (layerClass !== kClassEtch && layerClass !== kClassBoard) continue;
    const key = u32(data, i + 4);
    if (!key || key > kKeyMax) continue;
    const subclass = data[i + 3]!;
    const first = u32(data, i + shapeFirstOff);
    // 对齐 V5 readRing：先试混合段图（byKeyArc），失败再试纯直线（byKey）。
    // 不可在 arcs 缺首段时直接 reject——板框/ETCH 真环可能只在 lines 图可闭合
    //（41 L8 缺岛；BOARD 坏弧断链）。
    let ring = findSeg(arcs, first, key)
      ? walkSegRing(first, key, arcs, units)
      : null;
    let ringOk = !!ring && isClosedRing(ring.xs, ring.ys, units);
    if (
      !ringOk &&
      (layerClass === kClassBoard || layerClass === kClassEtch) &&
      findSeg(lines, first, key)
    ) {
      ring = walkSegRing(first, key, lines, units);
      ringOk = !!ring && isClosedRing(ring.xs, ring.ys, units);
    }
    if (!ringOk) {
      rejectedOpen++;
      continue;
    }
    let minX = ring.xs[0]!;
    let maxX = minX;
    let minY = ring.ys[0]!;
    let maxY = minY;
    let allIn = true;
    for (let k = 0; k < ring.xs.length; k++) {
      const x = ring.xs[k]!;
      const y = ring.ys[k]!;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
      if (!inBoard(x, y, soft)) allIn = false;
    }
    const spanX = maxX - minX;
    const spanY = maxY - minY;
    const area = spanX * spanY;
    const officialOutline =
      layerClass === kClassBoard && (subclass === kSubOutline || subclass === kSubDesignOut);
    if (officialOutline && ring.xs.length >= 3 && area > official.score) {
      official = {
        score: area,
        poly: {
          layerIndex: subclass,
          netName: "",
          holes: [],
          pts: makePolyPts(ring.xs, ring.ys, ring.arcs, units, false),
        },
        minX,
        maxX,
        minY,
        maxY,
      };
    }
    if (!allIn) {
      if (layerClass === kClassEtch) rejectedBox++;
      continue;
    }
    const spanOk =
      spanX >= spanMinX && spanY >= spanMinY && spanX <= spanMaxX && spanY <= spanMaxY;
    const score = overlap(minX, maxX, minY, maxY);
    if (spanOk && score > 0 && score * 4 >= placeArea && layerClass === kClassBoard && score > boardPick.score) {
      boardPick = {
        score,
        poly: {
          layerIndex: subclass,
          netName: "",
          holes: [],
          pts: makePolyPts(ring.xs, ring.ys, ring.arcs, units, false),
        },
        minX,
        maxX,
        minY,
        maxY,
      };
    }
    if (layerClass !== kClassEtch) continue;
    if (board.fpDefKeys.has(u32(data, i + kShapeParentOff))) continue;
    if (spanX < 100 || spanY < 100 || spanX > spanMaxX || spanY > spanMaxY) continue;
    // 勿在此用 placement-core overlap 拒绝（14：L6/L7 平面 y<core 的 4 块真 pour 被
    // 误杀，V5 全保留）。板内归属统一由扫描后的 insideOutline(pourBox=core∪板框)
    // 过滤，与 V5 ScanShapeEmit 同口径；原点附近假阳性由中心+溢出检验挡住。
    const nativeCurves = ring.arcs.some((edge) => edge.isArc);
    if (!nativeCurves && ringIsBadPour(ring.xs, ring.ys, units)) continue;
    const pts = makePolyPts(ring.xs, ring.ys, ring.arcs, units, true);
    if (pts.length < 3) continue;
    const link = shapeNetLink(data, i, netByKey, netByBranch, nativeIndex);
    if (link.linked) netLinkedKeys.add(key);
    etch.push({
      shapeKey: key,
      minX,
      maxX,
      minY,
      maxY,
      poly: {
        layerIndex: subclass,
        netName: link.name,
        sourceKey: key,
        pts,
        holes: [],
      },
    });
  }

  const holes = attachVoids(data, arcs, units, etch, layout16);
  const bareDropped = dropBarePlanes(etch, placeSpanX, placeSpanY);
  // SHAPE sourceKey is unique in-file. Byte-scan collisions can reuse a real key
  // with a different first-seg and emit a fragment ring; keep one per key
  // (most voids, then largest AABB) — identity dedupe, same as V5 ScanShapeEmit.
  {
    const best = new Map<number, number>();
    for (let i = 0; i < etch.length; i++) {
      const key = etch[i]!.poly.sourceKey ?? 0;
      if (!key) continue;
      const prev = best.get(key);
      if (prev === undefined) {
        best.set(key, i);
        continue;
      }
      const cand = etch[i]!;
      const cur = etch[prev]!;
      const holeGain = cand.poly.holes.length - cur.poly.holes.length;
      if (holeGain > 0) {
        best.set(key, i);
        continue;
      }
      if (holeGain < 0) continue;
      const a = Math.max(0, cand.maxX - cand.minX) * Math.max(0, cand.maxY - cand.minY);
      const b = Math.max(0, cur.maxX - cur.minX) * Math.max(0, cur.maxY - cur.minY);
      if (a > b) best.set(key, i);
    }
    if (best.size > 0) {
      const keep = new Set<number>();
      for (const idx of best.values()) keep.add(idx);
      for (let i = 0; i < etch.length; i++) {
        if (!(etch[i]!.poly.sourceKey ?? 0)) keep.add(i);
      }
      const uniq: PourCand[] = [];
      for (let i = 0; i < etch.length; i++) {
        if (keep.has(i)) uniq.push(etch[i]!);
      }
      etch.length = 0;
      etch.push(...uniq);
    }
  }
  // BOARD LINE 的 OUTLINE / DESIGN_OUTLINE 是金标板框源；SHAPE 扫描收不到这类记录。
  const lineOutlines: AllegroPoly[] = [];
  for (let i = 0; i + kLineSize <= data.length; i++) {
    if (data[i] !== kTypeLine || data[i + 1] !== 0 || data[i + 2] !== kClassBoard) continue;
    const subclass = data[i + 3]!;
    if (subclass !== kSubOutline && subclass !== kSubDesignOut) continue;
    const key = u32(data, i + 4);
    if (!key || key > kKeyMax) continue;
    const first = u32(data, i + (layout16 ? 20 : 24));
    let ring = findSeg(arcs, first, key) ? walkSegRing(first, key, arcs, units) : null;
    let ringOk = !!ring && isClosedRing(ring.xs, ring.ys, units);
    if (!ringOk && findSeg(lines, first, key)) {
      ring = walkSegRing(first, key, lines, units);
      ringOk = !!ring && isClosedRing(ring.xs, ring.ys, units);
    }
    if (!ring || ring.xs.length < 2) continue;
    const closed = ringOk;
    let minX = ring.xs[0]!;
    let maxX = minX;
    let minY = ring.ys[0]!;
    let maxY = minY;
    for (let k = 0; k < ring.xs.length; k++) {
      minX = Math.min(minX, ring.xs[k]!);
      maxX = Math.max(maxX, ring.xs[k]!);
      minY = Math.min(minY, ring.ys[k]!);
      maxY = Math.max(maxY, ring.ys[k]!);
    }
    const area = (maxX - minX) * (maxY - minY);
    const firstNode = findSeg(arcs, first, key) ?? findSeg(lines, first, key);
    const poly: AllegroPoly = {
      layerIndex: subclass,
      netName: "",
      holes: [] as AllegroPoly["holes"],
      pts: makePolyPts(ring.xs, ring.ys, ring.arcs, units, false),
      lineWidthMm: firstNode && firstNode.width > 0 ? units.rawToMm(firstNode.width) : 0,
    };
    if (poly.pts.length >= 2) lineOutlines.push(poly);
    if (closed && area > official.score) {
      official = {
        score: area,
        poly,
        minX,
        maxX,
        minY,
        maxY,
      };
    }
  }
  // Prefer true BOARD/OUTLINE. boardPick is a large board-class shell heuristic and
  // can be a truncated island (board 46: pick yMax≪core → BOTTOM edge pours fail
  // insideOutline). Always union soft(+35%) with placement core so edge Dynamic
  // Shapes stay. **勿**在无板框时把 pourBox 收成纯 core：样板 14 outline=0 时曾把
  // L6 负 y 岛（net133，y≈−35…−11）误杀 → via_suppressed 过杀 Ø0.508 约百闪、LYR6 XOR~1500。
  const outline = official.poly && official.poly.pts.length >= 3 ? official : boardPick;
  let pourBox: BoardBox = {
    ...soft,
    xMin: Math.min(soft.xMin, box.coreXMin),
    xMax: Math.max(soft.xMax, box.coreXMax),
    yMin: Math.min(soft.yMin, box.coreYMin),
    yMax: Math.max(soft.yMax, box.coreYMax),
    fromPlace: box.fromPlace,
  };
  if (outline.poly && outline.poly.pts.length >= 3) {
    const outArea = Math.max(1, outline.maxX - outline.minX) * Math.max(1, outline.maxY - outline.minY);
    if (outArea * 2 >= placeArea) {
      pourBox = {
        ...soft,
        xMin: Math.min(outline.minX, soft.xMin, box.coreXMin),
        xMax: Math.max(outline.maxX, soft.xMax, box.coreXMax),
        yMin: Math.min(outline.minY, soft.yMin, box.coreYMin),
        yMax: Math.max(outline.maxY, soft.yMax, box.coreYMax),
        fromPlace: box.fromPlace,
      };
    }
  }
  // Keep near-board planes (TOP/BOTTOM GND). Gold artwork fills Dynamic Shape as
  // LPD plane + LPC clearances; dropping the plane makes TOP XOR ~board area.
  // Incomplete VOIDs still leave residual XOR; prefer plane over empty.
  const keptPolys: AllegroPoly[] = [];
  let rejectedPlane = 0;
  for (const cand of etch) {
    if (!insideOutline(pourBox, cand)) continue;
    keptPolys.push(cand.poly);
  }
  // Do not AABB-clip ETCH tracks to outline: V5 keeps all segs; clipping
  // dropped board-28 BOTTOM ~half of D01 vs gold (2627→1452).
  board.pours = keptPolys;
  bindPourNets17(board);
  // Native16：无 BRANCH/NET 对象链的空名 ETCH SHAPE 多为字节扫描假阳性。
  // 有正式 BRANCH→NET（含 string-table 空名）则保留几何，与 V5 不按空名丢 pour 对齐。
  let unnamedDrop = 0;
  if (layout16) {
    const kept: AllegroPoly[] = [];
    for (const p of keptPolys) {
      if (p.netName.trim() || netLinkedKeys.has(p.sourceKey ?? 0)) {
        kept.push(p);
        continue;
      }
      unnamedDrop++;
    }
    keptPolys.length = 0;
    keptPolys.push(...kept);
    board.pours = keptPolys;
  }
  // ETCH FRECTANGLE(0x0e)：金标铺成 G36 实心矩形（45 L4/L5 GND 岛）。
  // 只收 parent 为 BRANCH 的记录，避免 0x0e 字节扫描假阳性。
  const frectAdded = appendEtchFrects(board, data, keptPolys, nativeIndex, netByKey, netByBranch);
  board.pours = keptPolys;
  // PlotNeg LPD 外框：官方板框优先，否则 boardPick（与 V5 ScanShapeEmit 一致）。
  // PlotNeg 外框仍是单个官方板框；多段 BOARD LINE 链只给铜胶片描边用（filmOutlines）。
  board.outlines = [];
  board.filmOutlines = [];
  if (outline.poly && outline.poly.pts.length >= 3) {
    board.outlines.push(outline.poly);
  }
  board.filmOutlines.push(...(lineOutlines.length ? lineOutlines : board.outlines));
  const byLayer = new Map<number, number>();
  let named = 0;
  for (const pour of keptPolys) {
    byLayer.set(pour.layerIndex, (byLayer.get(pour.layerIndex) ?? 0) + 1);
    if (pour.netName) named++;
  }
  const layers = [...byLayer.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([layer, n]) => `${layer}:${n}`)
    .join(",");
  const tag = layout16 ? "pours16" : "pours17";
  board.notes.push(
    `${tag}: etch=${keptPolys.length} holes=${holes} named=${named} unnamedDrop=${unnamedDrop} openReject=${rejectedOpen} boxReject=${rejectedBox} coreReject=${rejectedCore} planeReject=${rejectedPlane} bareDrop=${bareDropped} frect=${frectAdded} layers=${layers} outline=${outline.poly ? outline.poly.pts.length : 0}`,
  );
  return keptPolys;
}

/** Fill ETCH pours for Native16 and 17.x (tracks kept; no outline AABB clip). */
export function readPours(board?: AllegroBoard, data?: Buffer): AllegroPoly[] {
  if (!board || !data) return [];
  return scanEtch(board, data);
}
