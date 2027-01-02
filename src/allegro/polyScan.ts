/** ETCH SHAPE pours (ScanShapes + ScanVoids). Native16 uses first@+32 / segLayout16; 17.x uses +40. */

import { i32, u32 } from "./buf.js";
import { NativeIndex } from "./objects.js";
import { voidCircle } from "./ring16.js";
import { readFilmShapes16 } from "./filmShapes16.js";
import { readStringTable } from "./strings.js";
import { scanBranches17 } from "./trackScan17.js";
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
import { expandBoxPct, inBoard, makeArcLayout, makeBoardBox, makeSegLayout } from "./scanLayout.js";
import {
  cloneSegMap,
  closeRingMm,
  findSeg,
  indexArcNodes,
  indexSegNodes,
  isClosedRing,
  makePolyPts,
  walkSegRing,
  type SegMap,
  type SegNode,
} from "./scanRing.js";
import { emptyPt, type AllegroBoard, type AllegroPoly, type AllegroPt, type AllegroSeg } from "./types.js";
import type { AllegroUnits } from "./units.js";

interface PourCand {
  poly: AllegroPoly;
  shapeKey: number;
  firstVoid: number;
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

function netMaps(board: AllegroBoard, data: Buffer, index: NativeIndex | null): {
  netByKey: Map<number, string>;
  netByBranch: Map<number, string>;
} {
  const netByKey = new Map<number, string>();
  for (const net of board.nets) {
    if (net.key && (board.segLayout16 || net.name.trim())) netByKey.set(net.key, net.name.trim());
  }
  if (board.segLayout16) {
    // BRANCH 与子项的父键都在 +12。仅接受唯一、完整、有 NET 归属的记录。
    const netByBranch = new Map<number, string>();
    const ambiguous = new Set<number>();
    for (const [key, offsets] of index?.records.get(kTypeBranch) ?? []) {
      for (const at of offsets) {
        if (u32(data, at) !== kTypeBranch) continue;
        const name = netByKey.get(u32(data, at + 12));
        if (name === undefined) continue;
        if (netByBranch.has(key)) ambiguous.add(key);
        netByBranch.set(key, name);
      }
    }
    // 歧义键不能根据附近走线或过孔的数量选网。
    for (const key of ambiguous) netByBranch.delete(key);
    return { netByKey, netByBranch };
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
  // BOUNDARY SHAPE 段链 parent 是形状键，板框候选不能被放置软盒截断。
  for (let i = 0; i + kShapeSize <= data.length; i++) {
    if (data[i] !== kTypeShape || data[i + 2] !== kClassBoundary) continue;
    if ((i & 3) || (data[i + 1] !== 0 && data[i + 1] !== 2)) continue;
    const key = u32(data, i + 4);
    if (key) keys.add(key);
  }
  return keys;
}


/** ETCH SHAPE 在两版均以 +12 为父键。+8 是后继，包围盒也没有网络语义。 */
export function shapeNetLink(data: Buffer, at: number, netByBranch: ReadonlyMap<number, string>) {
  const parent = u32(data, at + kShapeParentOff);
  return { name: netByBranch.get(parent) ?? "", linked: netByBranch.has(parent) };
}

/** 单条原生 ARC 也可构成实铜外环。保留原起点、方向和描边，孔仍按独立 VOID 链挂接。 */
export function etchCircle(node: SegNode, owner: number, units: AllegroUnits): AllegroPt[] | undefined {
  if (!node.isArc || !node.exactRadius || !(node.radiusMm > 0) || node.parent !== owner ||
      (node.next !== owner && node.next !== 0) || node.sx !== node.ex || node.sy !== node.ey) return;
  let dx = node.sx - node.centerX, dy = node.sy - node.centerY;
  if (!dx && !dy) return;
  const first = { ...emptyPt(), xMm: units.rawToMm(node.sx), yMm: units.rawToMm(node.sy) };
  // 几何运算保留四分点，写库时只允许同一条无笔宽源弧还原成整圆。
  const arc = { ...first, isArc:true, singleCircle:node.width===0, clockwise:node.clockwise, widthMm:units.rawToMm(node.width),
    cxMm:units.rawToMm(node.centerX), cyMm:units.rawToMm(node.centerY), radiusMm:node.radiusMm };
  const pts = [first], sign = node.clockwise ? -1 : 1;
  // 在源单位中旋转半径向量，避免先将圆心舍入至整数，也不把圆弧离散成折线。
  for (let j = 1; j < 4; j++) {
    [dx,dy] = [-sign*dy, sign*dx];
    pts.push({ ...arc, xMm:units.rawToMm(node.centerX+dx), yMm:units.rawToMm(node.centerY+dy) });
  }
  pts.push(arc);
  return pts;
}

function tryVoidCircle(
  data: Buffer,
  node: SegNode,
  voidKey: number,
  units: AllegroUnits,
  segLayout16: boolean,
): AllegroPt[] | null {
  if (!node.isArc || node.fileOff < 0) return null;
  // 整圆要求相同的源端点及链尾，短弧不按距离补闭。
  if (node.sx !== node.ex || node.sy !== node.ey || (node.next !== voidKey && node.next !== 0)) return null;
  const base = node.fileOff;
  const ext0 = segLayout16 ? 64 : 68;
  if (base + ext0 + 16 > data.length) return null;
  // 原生整圆必须提供有效圆参数。尾部外接框包含描边，不可据此猜中心或半径。
  if (node.parent !== voidKey || !node.exactRadius || !(node.radiusMm > 0) ||
      (node.sx === node.centerX && node.sy === node.centerY)) return null;
  const scale = units.rawToMm(1);
  const cxMm = node.centerX * scale, cyMm = node.centerY * scale, radMm = node.radiusMm;
  return voidCircle(cxMm, cyMm, radMm, units.rawToMm(node.width));
}

function attachVoids(
  data: Buffer,
  byKeyArc: SegMap,
  units: AllegroUnits,
  pours: PourCand[],
  segLayout16: boolean,
): number {
  // 调用前已隔离重键对象，父形和孔还须属于同一物理层。
  const idx = new Map(pours.map(p => [p.shapeKey, p]));
  if (!idx.size) return 0;
  const offsets = new Map<number, number>();
  for (let i = 0; i + kVoidSize <= data.length; i += 4) {
    if (data[i] !== kTypeVoid || data[i + 1] !== 0 || data[i + 2] !== kClassEtch) continue;
    const voidKey = u32(data, i + 4);
    if (!voidKey || voidKey > kKeyMax) continue;
    const parent = u32(data, i + kVoidParentOff);
    const host = idx.get(parent);
    if (!host || host.poly.layerIndex !== data[i + 3]) continue;
    // 同类 VOID 重键时，段的父键也无法区分两个孔。
    offsets.set(voidKey, offsets.has(voidKey) ? -1 : i);
  }
  // 先验证整个孔链再发布成员。孤立回指、跨岛跳转和循环不能发布一个碰巧有效的前缀。
  const linked = new Set<number>();
  for (const host of pours) {
    if (!host.firstVoid) continue;
    const chain = new Set<number>();
    let key = host.firstVoid;
    while (key !== host.shapeKey) {
      const at = offsets.get(key) ?? -1;
      if (at < 0 || chain.has(key) || u32(data,at+kVoidParentOff) !== host.shapeKey) break;
      chain.add(key);
      key = u32(data,at+8);
    }
    if (key === host.shapeKey) for (const member of chain) linked.add(member);
  }
  let total = 0;
  // 源文件顺序决定正式孔序号，链表只证明归属。
  for (const [voidKey,i] of offsets) {
    if (i < 0 || !linked.has(voidKey)) continue;
    const host = idx.get(u32(data,i+kVoidParentOff))!;
    // 版本确定首段槽。另一槽可能是恰好与合法键等值的数据。
    const first = u32(data, i + (segLayout16 ? kVoidFirstOff : kVoidFirstAlt));
    if (!first || !findSeg(byKeyArc, first, voidKey)) continue;
    let hole: AllegroPt[] = [];
    const ring = walkSegRing(first, voidKey, byKeyArc, units, true);
    if (ring) {
      hole = makePolyPts(ring.xs, ring.ys, ring.arcs, units, true);
    } else {
      const arc = findSeg(byKeyArc, first, voidKey);
      if (arc) hole = tryVoidCircle(data, arc, voidKey, units, segLayout16) ?? [];
    }
    closeRingMm(hole);
    if (hole.length < 3) continue;
    host.poly.holes.push(hole);
    total++;
  }
  return total;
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

/** FRECT 首角是旋转中心。17.2 的首角与毫度字段均向后移两个字。 */
export function etchRectangle(data: Buffer, at: number, units: AllegroUnits, native16: boolean) {
  const native172 = !native16 && (u32(data,0) & 0xffffff00) === 0x140400;
  if (at < 0 || at + (native16 ? 60 : native172 ? 68 : kFrectSize) > data.length) return;
  const origin = native16 ? 28 : 36;
  const x = i32(data,at+origin), y = i32(data,at+origin+4);
  const w = i32(data,at+origin+8)-x, h = i32(data,at+origin+12)-y;
  if (w <= 0 || h <= 0) return;
  const angle = native16 || native172 ? i32(data,at+origin+28) : 0;
  const turn = ((angle % 360000) + 360000) % 360000;
  const rad = turn * Math.PI / 180000;
  // 正交旋转使用整数轴向量，避免在存储单位边界引入三角误差。
  const c = [1,0,-1,0][turn / 90000] ?? Math.cos(rad);
  const s = [0,1,0,-1][turn / 90000] ?? Math.sin(rad);
  const point = (u:number,v:number) => ({ ...emptyPt(),
    xMm: units.rawToMm(x+u*c-v*s), yMm: units.rawToMm(y+u*s+v*c) });
  return [point(0,0),point(w,0),point(w,h),point(0,h),point(0,0)];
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
  const recordSize = board.segLayout16 ? 60 : kFrectSize;
  for (let i = 0; i + recordSize <= data.length; i += 4) {
    if (data[i] !== kTypeFrect || (data[i + 1] ?? 0) > 2 || data[i + 2] !== kClassEtch) continue;
    const key = u32(data, i + 4);
    if (!key || key > kKeyMax || seen.has(key)) continue;
    const parent = u32(data, i + 12);
    if (!parent || !branches.has(parent) || board.fpDefKeys.has(parent)) continue;
    const layer = data[i + 3] ?? 0;
    if (layer >= board.copperCount) continue;
    // Native16 的空网也必须由完整、唯一的 BRANCH 父链声明。
    if (board.segLayout16 && !netByBranch.has(parent)) continue;
    const pts = etchRectangle(data,i,board.units,board.segLayout16);
    if (!pts) continue;
    if (!board.segLayout16 && pts.some(p => !inBoard(board.units.mmToRaw(p.xMm),board.units.mmToRaw(p.yMm),box))) continue;
    const netName = board.segLayout16 ? netByBranch.get(parent)! :
      (netByBranch.get(parent) || netByKey.get(parent) || "");
    pours.push({
      layerIndex: layer,
      netName,
      sourceKey: key,
      pts,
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
  const native172 = data.length >= 4 && (u32(data,0) >>> 8) === 0x1404;
  // Native16：用对象索引识别 BRANCH→NET（含空名 NET）；17.x 无此索引需求。
  let nativeIndex: NativeIndex | null = null;
  if (layout16) {
    const { names, objectStart } = readStringTable(data);
    if (names.size > 0 && objectStart < data.length) {
      nativeIndex = new NativeIndex(data, names, objectStart);
    }
  }
  const { netByKey, netByBranch } = netMaps(board, data, nativeIndex);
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
  let anyPick = blankOutline();
  let rejectedOpen = 0;

  const overlap = (minX: number, maxX: number, minY: number, maxY: number) => {
    const ix0 = Math.max(minX, box.coreXMin);
    const ix1 = Math.min(maxX, box.coreXMax);
    const iy0 = Math.max(minY, box.coreYMin);
    const iy1 = Math.min(maxY, box.coreYMax);
    if (ix1 <= ix0 || iy1 <= iy0) return 0;
    return (ix1 - ix0) * (iy1 - iy0);
  };

  for (let i = 0; i + kShapeSize <= data.length; i++) {
    if (data[i] !== kTypeShape) continue;
    const layerClass = data[i + 2]!;
    // 普通和带 0x02 标志的 ETCH/BOUNDARY SHAPE 均按字对齐。
    if ((layerClass === kClassEtch || layerClass === kClassBoundary) &&
        ((i & 3) || (data[i + 1] !== 0 && data[i + 1] !== 2))) continue;
    const subclass = data[i + 3]!;
    const outlineSubclass = subclass === kSubOutline || subclass === kSubDesignOut;
    // BOUNDARY 不作铜皮，但无官方 BOARD 板框时可作为机械外框（AL0043）。
    // 没有正式板框时，17.2 的 PACKAGE KEEPIN 也可能是唯一覆盖放置区的机械边界。
    // 仅允许对齐的闭合候选参与非铜评分，不能把普通封装图形或局部禁布区升为板框。
    const packageLimit = layerClass === 0x0a && subclass === kSubDesignOut && u32(data, 0) === 0x140400
      && !board.fpDefKeys.has(u32(data, i + kShapeParentOff));
    const keepIn = (layerClass === 0x0e && outlineSubclass) || packageLimit;
    if (layerClass !== kClassEtch && layerClass !== kClassBoard && layerClass !== kClassBoundary
        && !(keepIn && data[i + 1] === 0 && (i & 3) === 0)) continue;
    const key = u32(data, i + 4);
    if (!key || key > kKeyMax) continue;
    const first = u32(data, i + shapeFirstOff);
    // 对齐 V5 readRing：先试混合段图（byKeyArc），失败再试纯直线（byKey）。
    // 不可在 arcs 缺首段时直接 reject——板框/ETCH 真环可能只在 lines 图可闭合
    //（41 L8 缺岛；BOARD 坏弧断链）。
    const copper = layerClass === kClassEtch;
    // 17.2 的 BOARD SHAPE 可挂在封装定义下。板框只采用板坐标中的放置副本，
    // 避免同面积的模板先进入评分，把整板取景扩展到封装原点。
    if ((copper || (native172 && layerClass === kClassBoard)) &&
        board.fpDefKeys.has(u32(data, i + kShapeParentOff))) continue;
    const head = findSeg(arcs, first, key);
    const circle = copper && head ? etchCircle(head, key, units) : undefined;
    let ring = head && !circle
      ? walkSegRing(first, key, arcs, units, copper)
      : null;
    let ringOk = !!ring && (copper || isClosedRing(ring.xs, ring.ys, units));
    if (
      !circle && !ringOk &&
      (layerClass === kClassBoard || layerClass === kClassEtch) &&
      findSeg(lines, first, key)
    ) {
      ring = walkSegRing(first, key, lines, units, copper);
      ringOk = !!ring && (copper || isClosedRing(ring.xs, ring.ys, units));
    }
    if (!circle && !ringOk) {
      rejectedOpen++;
      continue;
    }
    // 正式铜岛先于板框选取处理。原生弧的端点跨度不能表示岛的面积。
    if (layerClass === kClassEtch) {
      // 整圆走正式线弧写入路径。只对纯直线环检查原始坐标的零面积退化。
      if (ring && !ring.arcs.some(p => p.isArc)) {
        const {xs,ys} = ring;
        let twiceArea = 0n;
        for (let j = 1; j < xs.length; ++j) {
          twiceArea += BigInt(xs[j-1]!)*BigInt(ys[j]!) - BigInt(ys[j-1]!)*BigInt(xs[j]!);
        }
        if (twiceArea === 0n) continue;
      }
      const pts = circle ?? makePolyPts(ring!.xs, ring!.ys, ring!.arcs, units, true);
      if (pts.length < 3) continue;
      const link = shapeNetLink(data, i, netByBranch);
      if (link.linked) netLinkedKeys.add(key);
      // SHAPE 的首孔槽紧邻首段槽之前，16.x 为 +28，17.x 为 +36。
      etch.push({shapeKey:key, firstVoid:u32(data,i+shapeFirstOff-4),
        poly:{layerIndex:subclass, netName:link.name, sourceKey:key, pts, holes:[]}});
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
    const officialOutline = layerClass === kClassBoard && outlineSubclass;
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
    if (!allIn) continue;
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
    // 非 ETCH 备用板框：BOUNDARY 等闭合环在无官方/BOARD 外框时启用。
    if (spanOk && score > 0 && score * 4 >= placeArea && score > anyPick.score) {
      anyPick = {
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
  }

  // 同键对象无法唯一拥有 VOID。先隔离冲突，再按文件顺序挂孔。
  const uses = new Map<number, number>();
  for (const p of etch) uses.set(p.shapeKey, (uses.get(p.shapeKey) ?? 0) + 1);
  const count = etch.length;
  let write = 0;
  for (const p of etch) if (uses.get(p.shapeKey) === 1) etch[write++] = p;
  etch.length = write;
  if (count !== write) board.notes.push(`ambiguous ETCH records: ${count - write}`);
  const holes = attachVoids(data, arcs, units, etch, layout16);
  // BOARD LINE 的 OUTLINE / DESIGN_OUTLINE 是金标板框源；SHAPE 扫描收不到这类记录。
  const lineOutlines = nativeIndex ? readFilmShapes16(data, nativeIndex.objectStart, units) : [];
  const hasBoardShapes = lineOutlines.length > 0;
  let openOutline172 = false;
  for (let i = 0; i + kLineSize <= data.length; i++) {
    if (data[i] !== kTypeLine || data[i + 1] !== 0 || data[i + 2] !== kClassBoard) continue;
    const subclass = data[i + 3]!;
    if (subclass !== kSubOutline && subclass !== kSubDesignOut) continue;
    // 板级 LINE 的哨兵与 SHAPE 不同，封装局部线不能替代板级胶片轮廓。
    if (hasBoardShapes && u32(data, i + 12) !== u32(data, 0x5c)) continue;
    // 定义侧 OUTLINE 线位于定义坐标系，板上只绘制放置实例的副本。
    if ((nativeIndex || native172) && board.fpDefKeys.has(u32(data, i + 12))) continue;
    const key = u32(data, i + 4);
    if (!key || key > kKeyMax) continue;
    const first = u32(data, i + (layout16 ? 20 : 24));
    let ring = findSeg(arcs, first, key) ? walkSegRing(first, key, arcs, units) : null;
    let ringOk = !!ring && isClosedRing(ring.xs, ring.ys, units);
    // 开放的板框描边可能以直线起笔、经过圆弧再沿拼板边缘延伸。
    // 纯直线图到首弧就会断链，不得用它的前缀覆盖已读到的混合路径。
    if (!ringOk && !ring?.arcs.some(edge => edge.isArc) && findSeg(lines, first, key)) {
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
    if (poly.pts.length >= 2) {
      lineOutlines.push(poly);
      // 17.2 在此用实际的 FD01 记录匹配板级 SHAPE，不能把 EA01 的独立设计框混进来。
      if (native172 && data.length >= 0x7c && !closed && subclass === 0xfd && u32(data,0x5c) &&
          u32(data,i+12) === u32(data,0x5c)) openOutline172 = true;
    }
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
  // 板框与实际铜形分别发布，板框范围不裁切已验证的源岛。
  // 仍由原来的评分选择机械主环，仅在制片路径中保留同层的线和面边界。
  if (openOutline172) {
    const shapes = readFilmShapes16(data,readStringTable(data).objectStart,units);
    for (const shape of shapes) lineOutlines.push(shape);
  }
  const outline = official.poly && official.poly.pts.length >= 3
    ? official
    : (boardPick.poly && boardPick.poly.pts.length >= 3 ? boardPick : anyPick);
  const keptPolys = etch.map(cand => cand.poly);
  // Do not AABB-clip ETCH tracks to outline: V5 keeps all segs; clipping
  // dropped board-28 BOTTOM ~half of D01 vs gold (2627→1452).
  board.pours = keptPolys;
  // 两种布局均保留父分支声明的网络，包括无过孔网络和空网。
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
    `${tag}: etch=${keptPolys.length} holes=${holes} named=${named} unnamedDrop=${unnamedDrop} openReject=${rejectedOpen} frect=${frectAdded} layers=${layers} outline=${outline.poly ? outline.poly.pts.length : 0}`,
  );
  return keptPolys;
}

/** Fill ETCH pours for Native16 and 17.x (tracks kept; no outline AABB clip). */
export function readPours(board?: AllegroBoard, data?: Buffer): AllegroPoly[] {
  if (!board || !data) return [];
  return scanEtch(board, data);
}
