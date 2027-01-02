import { isLayout25, isNative16Family } from "./layout25.js";
/**
 * 17.x ETCH tracks (ScanTracks.cpp): byte scan TRACK/LINE + SEGMENT chain.
 */

import { readArcTriple, i32, u32 } from "./buf.js";
import {
  etchSubclassLayer,
  kClassEtch,
  kKeyMax,
  kSegSize,
  kTrackBranchOff,
  kTrackSize,
  kTypeArc,
  kTypeBranch,
  kTypeSegD,
  kTypeSegH,
  kTypeSegV,
  kClassVia,
  kTypeTrack,
  kTypeVia,
  kViaSize,
  kWidthMin,
  viaSubclassInRange,
} from "./scanLimits.js";
import { inBoard, makeBoardBox, makeSegLayout, type BoardBox, type SegLayout } from "./scanLayout.js";
import type { AllegroBoard, AllegroSeg } from "./types.js";

const kTypeLine = 0x14;
const kLineSize = 44;
const kFigParentOff = 12;

export function scanBranches17(
  data: Buffer,
  netByKey: Map<number, string>,
): Map<number, string> {
  const netByBranch = new Map<number, string>();
  if (!netByKey.size) return netByBranch;
  const kBranchSize = 64;
  for (let i = 0; i + kBranchSize <= data.length; i++) {
    // BRANCH 使用完整记录头 04 00 00 00，与 Native16 对象索引一致。
    // 其它记录的 04 29 00 00 可紧邻真实 NET 键，但没有 BRANCH 身份。
    if (data[i] !== kTypeBranch || u32(data, i) !== kTypeBranch) continue;
    const key = u32(data, i + 4);
    if (key === 0 || key > kKeyMax || netByBranch.has(key)) continue;
    const a = u32(data, i + 8);
    const b = u32(data, i + 12);
    let name = netByKey.get(a) ?? "";
    if (!name) name = netByKey.get(b) ?? "";
    if (name) netByBranch.set(key, name);
  }
  return netByBranch;
}

export function scanTrackKeys17(
  data: Buffer,
  netByBranch: Map<number, string>,
  fpDefKeys: Set<number>,
  _box: BoardBox,
  _layout: SegLayout,
): { subclassByKey: Map<number, number>; netByTrack: Map<number, string> } {
  const subclassByKey = new Map<number, number>();
  const netByTrack = new Map<number, string>();
  for (let i = 0; i + kTrackSize <= data.length; i++) {
    if (data[i] !== kTypeTrack) continue;
    // 17.2 还存在置 0x200 的板级 TRACK，子段仍从 +56 的链首按父键归属。
    if (data[i+1] !== 0 && !(data[i+1] === 2 && i%4 === 0 && u32(data,0) === 0x140400)) continue;
    if (data[i + 2] !== kClassEtch) continue;
    const key = u32(data, i + 4);
    if (key === 0 || key > kKeyMax) continue;
    const subclass = data[i + 3]!;
    const layer = etchSubclassLayer(subclass);
    if (layer == null) continue;
    // 17.2 的 TRACK 与 LINE 一样可以归属封装定义。定义内的局部走线不能在板原点再次成像。
    const branch = u32(data, i + kTrackBranchOff);
    if (u32(data,0) === 0x140400 && fpDefKeys.has(branch)) continue;
    subclassByKey.set(key, layer);
    const net = netByBranch.get(branch);
    if (net) netByTrack.set(key, net);
  }
  for (let i = 0; i + kLineSize <= data.length; i++) {
    // Match V5 ScanTracks: LINE head byte1 must be 0 (not subtype 2).
    if (data[i] !== kTypeLine || data[i + 1] !== 0) continue;
    if (data[i + 2] !== kClassEtch) continue;
    const key = u32(data, i + 4);
    if (key === 0 || key > kKeyMax || subclassByKey.has(key)) continue;
    const subclass = data[i + 3]!;
    const layer = etchSubclassLayer(subclass);
    if (layer == null) continue;
    const parent = u32(data, i + kFigParentOff);
    if (parent !== 0 && fpDefKeys.has(parent)) continue;
    subclassByKey.set(key, layer);
  }
  // Do not invent TRACK parents from in-box segment tips — V5 ScanTracks only
  // keeps byte-scanned ETCH TRACK/LINE keys (board 04 false L5/L2/L9 segs).
  return { subclassByKey, netByTrack };
}

/** PIN and SHAPE start an incidence list at +32. A 17.2 VIA stores that
 * list at +40, beside the padstack key. A TRACK and a contact (0x09) have
 * distinct endpoint layouts. Contacts participate in traversal only and
 * never create an extra stroke. */
export function incident172(data: Buffer, owner: number, at: number,
                           tracks: ReadonlyMap<number,number>, contacts: ReadonlyMap<number,number>,
                           headOff = 32) {
  const seen = new Set<number>();
  // 16.x 的 TRACK / CONTACT 使用旧端点布局，25.1 仅后移 CONTACT。
  const legacy = isNative16Family(u32(data,0));
  const trackOffset = legacy ? 28 : 36;
  const contactOffset = legacy ? 24 : isLayout25(u32(data,0)) ? 32 : 28;
  if (at + headOff + 4 > data.length) return seen;
  let key = u32(data,at+headOff);
  while (key) {
    if (seen.has(key) || tracks.has(key) === contacts.has(key)) return new Set<number>();
    const edge = tracks.get(key) ?? contacts.get(key)!;
    if (edge < 0) return new Set<number>();
    const a = edge + (tracks.has(key) ? trackOffset : contactOffset), b = a+12;
    const first = u32(data,a) === owner, second = u32(data,b) === owner;
    if (!first && !second) return new Set<number>();
    // A track can begin and end on one island. Both slots then name the same successor.
    const next = u32(data,(first ? a : b)+4);
    if (first && second && next !== u32(data,b+4)) return new Set<number>();
    seen.add(key);
    key = next;
  }
  return seen;
}

/** A 17.2 thermal TRACK can declare a single straight bridge between PIN
 * and ETCH SHAPE. Prove both references and the closed child chain before
 * using the source width and position independently of component extents.
 */
function trackLinks172(data: Buffer, heads: Map<number,number>, branched: Set<number>) {
  const result = new Map<number, { at: number; island: number }>();
  if ((u32(data, 0) & 0xffffff00) !== 0x140400 && !isLayout25(u32(data,0))) return result;
  const tracks = new Map<number,number>(), shapes = new Map<number,number>();
  const branches = new Map<number,number>();
  const contactSize = isLayout25(u32(data,0)) ? 52 : 48;
  // 只在已核实的 17.2 布局中放行带位 30 的直段。
  const lineMask = u32(data,0) === 0x140400 ? 0x40000200 : 0x200;
  const contacts = new Map<number,number>();
  const pins = new Map<number,number>(), vias = new Map<number,number>(), ends = new Map<number,number>();
  for (let i = 0; i + 16 <= data.length; i += 4) {
    const tag = u32(data,i), kind = tag & 0x00ffffff;
    let index: Map<number,number>;
    if ((kind === 0x060005 || (kind === 0x060205 && u32(data,0) === 0x140400)) && i+kTrackSize <= data.length) index = tracks;
    else if (tag === 4 && u32(data,0) === 0x140400 && i+20 <= data.length) index = branches;
    else if (kind === 0x060009 && i+contactSize <= data.length) index = contacts;
    else if (kind === 0x060028 || kind === 0x060228) index = shapes;
    else if (kind === 0x0c0032 || kind === 0x0c0232) index = pins;
    else if (data[i] === kTypeVia && data[i+1]! <= 2 && data[i+2] === kClassVia &&
             viaSubclassInRange(data[i+3]!) && i+kViaSize <= data.length) index = vias;
    else if ((tag & ~lineMask) >= kTypeSegH && (tag & ~lineMask) <= kTypeSegV &&
             i+kSegSize <= data.length && u32(data,i+8) === u32(data,i+12)) index = ends;
    else continue;
    // A repeated key in a type domain cannot identify a unique object.
    const key = u32(data,i+4);
    if (key) index.set(key, index.has(key) ? -1 : i);
  }
  // Share a complete traversal across all spokes of one island.
  const incident = new Map<number,Set<number>>();
  function linked(owner: number, at: number, key: number, headOff = 32) {
    if (at+headOff+4 > data.length) return false;
    if (!incident.has(at)) incident.set(at,incident172(data,owner,at,tracks,contacts,headOff));
    return incident.get(at)!.has(key);
  }
  for (const [key, at] of tracks) {
    if (at < 0) continue;
    // TRACK +56 declares the first segment even for non-thermal paths.
    heads.set(key,u32(data,at+56));
    // 普通走线须回指唯一的 BRANCH，不能用未登记的父键或封装局部定义。
    if ((branches.get(u32(data,at+12)) ?? -1) >= 0) branched.add(key);
    if (!(u32(data,at+16) & 0x8000)) continue;
    const branch = u32(data,at+12), seg = ends.get(u32(data,at+56)) ?? -1;
    if (!branch || seg < 0 || u32(data,seg+12) !== key) continue;
    // A pad-to-via track may carry the same flag. The other end must be a
    // PIN or a VIA on this branch, and the shape must be on this physical layer.
    const a = u32(data,at+36), b = u32(data,at+48);
    if (shapes.has(a) === shapes.has(b)) continue;
    const shape = shapes.get(a) ?? shapes.get(b) ?? -1;
    const other = shapes.has(a) ? b : a;
    const pin = pins.get(other) ?? -1, via = vias.get(other) ?? -1;
    if (shape < 0 || (pin >= 0) === (via >= 0) || data[shape+3] !== data[at+3]) continue;
    const owner = pin >= 0 ? pin : via;
    if (u32(data,shape+12) !== branch || u32(data,owner+kTrackBranchOff) !== branch) continue;
    if (linked(u32(data,owner+4),owner,key,pin >= 0 ? 32 : 40) && linked(u32(data,shape+4),shape,key))
      result.set(key,{ at:seg, island:u32(data,shape+4) });
  }
  return result;
}

/** Follow the declared TRACK chain within its own slots. File offsets are
 * allocation order, so they do not determine path endpoints or sequence.
 * Incomplete chains (including mixed arcs) must not be partially reordered.
 */
function orderTrack172(segs: AllegroSeg[], indices: number[], next: number[], head: number,
                       detached?: Set<number>) {
  if (!indices.length || !head) return;
  if (indices.length === 1) {
    const i = indices[0]!;
    return segs[i]!.sourceKey === head && next[i] === segs[i]!.sourcePathKey;
  }
  const parent = segs[indices[0]!]!.sourcePathKey;
  const remaining = new Map<number,number>();
  for (const i of indices) {
    const key = segs[i]!.sourceKey;
    if (!key || remaining.has(key)) return;
    remaining.set(key,i);
  }
  const chain: AllegroSeg[] = [];
  let key = head;
  while (key !== parent) {
    const i = remaining.get(key);
    if (i === undefined) return;
    remaining.delete(key);
    const seg = segs[i]!, prev = chain[chain.length-1];
    // Continuity only validates the declared successor, never selects it.
    if (prev && (prev.x2Mm !== seg.x1Mm || prev.y2Mm !== seg.y1Mm)) return;
    chain.push(seg);
    key = next[i]!;
  }
  // 只有从唯一 TRACK 首键走回该 TRACK，才能证明同父的余项不属于这条路径。
  // 断链或重键时不改变段表。混合链的验证副本也要求所有候选都在链上。
  if (!chain.length || (remaining.size && !detached)) return;
  if (detached) for (const i of remaining.values()) detached.add(i);
  let j = 0;
  for (const i of indices) {
    if (!detached?.has(i)) segs[i] = chain[j++]!;
  }
  return true;
}

/** 走线成弧及混合链校验共用原始 DBU 参数，不能将损坏的 ARC 当作两点间直线。 */
function trackArc(data: Buffer, i: number, allowClosed = false) {
  const width = u32(data, i + 24);
  // 父 TRACK 已登记。弧宽沿用源记录，不再用原始单位上限截断。
  if (width < kWidthMin) return;
  const sx = i32(data, i + 28);
  const sy = i32(data, i + 32);
  const ex = i32(data, i + 36);
  const ey = i32(data, i + 40);
  if (!allowClosed && sx === ex && sy === ey) return;
  // ARC +44 储存圆心 X 的高字。三项都按高字在前的双精度原板单位解码。
  const circle = readArcTriple(data,i+44);
  if (!circle || (allowClosed && sx === circle.x && sy === circle.y)) return;
  // 端点必须落在源圆心和半径上。载荷里碰巧等于弧头的记录对不上这两个端点。
  const tol = Math.max(1, circle.r * 1e-6);
  if (Math.abs(Math.hypot(sx - circle.x, sy - circle.y) - circle.r) > tol ||
      Math.abs(Math.hypot(ex - circle.x, ey - circle.y) - circle.r) > tol) return;
  return { width, sx, sy, ex, ey, circle };
}

/** 只对含待核直段的 17.2 路径收集弧。临时段仅参与同父链验证，正式弧由原入口输出一次。 */
function verifyMixed172(data: Buffer, units: AllegroBoard["units"], segs: AllegroSeg[], next: number[],
                        paths: Map<number,number[]>, heads: Map<number,number>, pending: Set<number>) {
  const parents = new Set<number>();
  for (const i of pending) {
    const id = segs[i]!.sourcePathKey;
    if (id && paths.has(id)) parents.add(id);
  }
  if (!parents.size) return;
  const arcs = new Map<number, number[]>();
  for (let at=0; at+84<=data.length; at+=4) {
    if ((u32(data,at) & ~0x40000200) !== kTypeArc) continue;
    const owner = u32(data,at+12);
    if (!parents.has(owner) || !u32(data,at+4)) continue;
    const offsets = arcs.get(owner) ?? [];
    offsets.push(at);
    arcs.set(owner,offsets);
  }
  for (const [owner, offsets] of arcs) {
    const slots = paths.get(owner)!;
    const proof = slots.map(i => segs[i]!);
    const links = slots.map(i => next[i]!);
    // 次序只由首键及后继决定。重键、环路或不连续均使整条混合链无法证明。
    for (const at of offsets) {
      const g = trackArc(data, at);
      if (!g || (g.width|0) <= 0) continue;
      proof.push({ ...proof[0]!, sourceKey:u32(data,at+4), isArc:true,
        x1Mm:units.rawToMm(g.sx), y1Mm:units.rawToMm(g.sy),
        x2Mm:units.rawToMm(g.ex), y2Mm:units.rawToMm(g.ey) });
      links.push(u32(data,at+8));
    }
    if (proof.length>slots.length && orderTrack172(proof, proof.map((_,i)=>i), links, heads.get(owner)!))
      for (const i of slots) pending.delete(i);
  }
}

export function scanSegments17(
  data: Buffer,
  subclassByKey: Map<number, number>,
  netByTrack: Map<number, string>,
  box: BoardBox,
  layout: SegLayout,
  units: AllegroBoard["units"],
): AllegroSeg[] {
  const segs: AllegroSeg[] = [];
  const heads = new Map<number,number>(), paths = new Map<number,number[]>();
  const next: number[] = [];
  const branched = new Set<number>(), pending = new Set<number>();
  const bridges = trackLinks172(data,heads,branched);
  for (let i = 0; i + kSegSize <= data.length; i++) {
    const type = data[i]!;
    if (type !== kTypeSegH && type !== kTypeSegD && type !== kTypeSegV) continue;
    // 带位 30 的直段必须字对齐，并沿 TRACK 首段、后继和回链核实。
    const flagged = data[i+3] === 0x40 && !(i%4) && u32(data,0) === 0x140400;
    if (data[i + 2] !== 0 || (data[i + 3] !== 0 && !flagged)) continue;
    if (data[i + 1] !== 0 && data[i + 1] !== 2) continue;
    const field = i + 4;
    const parent = u32(data, field + 8);
    const width = u32(data, field + layout.widthOff);
    const sx = i32(data, field + layout.xyOff);
    const sy = i32(data, field + layout.xyOff + 4);
    const ex = i32(data, field + layout.xyOff + 8);
    const ey = i32(data, field + layout.xyOff + 12);
    if (u32(data, field) === 0 || u32(data, field) > kKeyMax) continue;
    // A confirmed one-segment path cannot own additional detached records.
    const bridge = bridges.get(parent);
    if (bridge !== undefined && (bridge.at !== i || i32(data,field+layout.widthOff) <= 0)) continue;
    // 父键已是登记的 ETCH TRACK。原始单位上限会丢掉 mil 板上宽于 8 mil 的真铜段。
    if (bridge === undefined && width < kWidthMin) continue;
    if (sx === ex && sy === ey) continue;
    if (type === kTypeSegH && sy !== ey) continue;
    if (type === kTypeSegV && sx !== ex) continue;
    const layerIndex = subclassByKey.get(parent);
    if (layerIndex === undefined) continue;
    // 器件放置范围不能裁剪有完整 BRANCH 和 TRACK 段链的导体。
    const outside = !bridge && (!inBoard(sx, sy, box) || !inBoard(ex, ey, box));
    if (outside && (i%4 || !branched.has(parent))) continue;
    const widthMm = units.rawToMm(width | 0);
    if (!(widthMm > 0)) continue;
    if (outside || flagged) pending.add(segs.length);
    if (heads.has(parent)) {
      const positions = paths.get(parent) ?? [];
      positions.push(segs.length);
      paths.set(parent,positions);
      next[segs.length] = u32(data,i+8);
    }
    segs.push({
      x1Mm: units.rawToMm(sx),
      y1Mm: units.rawToMm(sy),
      x2Mm: units.rawToMm(ex),
      y2Mm: units.rawToMm(ey),
      widthMm,
      layerIndex,
      netName: netByTrack.get(parent) ?? "",
      isArc: false,
      cxMm: 0,
      cyMm: 0,
      radiusMm: 0,
      clockwise: false,
      ...(bridge ? { thermalIsland: bridge.island } : {}),
      sourceKey: u32(data, field),
      sourcePathKey: parent,
    });
  }
  // 只有从 +56 经唯一后继连续回到 TRACK 自身，才能提交待核实的段。
  const detached = new Set<number>();
  for (const [id,indices] of paths) {
    const head = heads.get(id)!;
    // 待核实的越界或带标志段需要完整路径。同父段仍指向首键时，只读到了路径后缀。
    // 路径中部的游离候选仍由后继链排除，不改变普通范围内走线的取舍。
    if (pending.size && indices.some(i=>pending.has(i)) && indices.some(i=>next[i]===head)) continue;
    const verified = branched.has(id) ? detached : undefined;
    if (orderTrack172(segs,indices,next,head,verified) && pending.size)
      for (const i of indices) pending.delete(i);
  }
  // 直线扫描阶段尚未发布 ARC，须用同一条完整混合链核实带标志段。
  if (pending.size && u32(data,0)===0x140400) verifyMixed172(data,units,segs,next,paths,heads,pending);
  // 混合链验证仍使用原下标，最后统一回收未归属的扫描候选。
  for (const i of detached) pending.add(i);
  return pending.size ? segs.filter((_,i)=>!pending.has(i)) : segs;
}

export function readTracks17(board: AllegroBoard, data: Buffer): void {
  const netByKey = new Map<number, string>();
  for (const net of board.nets) {
    if (net.key && net.name.trim()) netByKey.set(net.key, net.name.trim());
  }
  const netByBranch = scanBranches17(data, netByKey);
  const box = makeBoardBox(board);
  const layout = makeSegLayout(false);
  const { subclassByKey, netByTrack } = scanTrackKeys17(
    data,
    netByBranch,
    board.fpDefKeys,
    box,
    layout,
  );
  const segs = scanSegments17(data, subclassByKey, netByTrack, box, layout, board.units);
  const copper = Math.max(2, board.copperCount);
  board.segs = segs.filter(
    (s) => s.layerIndex < copper || s.layerIndex === 245 || s.layerIndex === 246,
  );
  const arcs = appendTrackArcs17(data, board, subclassByKey, netByTrack);
  board.notes.push(
    `tracks17: paths=${subclassByKey.size} segments=${board.segs.length} arcs=${arcs} branches=${netByBranch.size}`,
  );
}

/** 17.2 ETCH LINE +24 的单弧链。拒绝同键 TRACK、重复 LINE 及弧键歧义。 */
function singleArcLines(data: Buffer) {
  const heads = new Map<number,number>(), arcs = new Map<number,number>();
  for (let i=0; i+kLineSize<=data.length; i+=4) {
    const tag = u32(data,i), kind = tag & 0xffffff;
    if (kind===0x60014 || kind===0x60005 || kind===0x60205) {
      const id=u32(data,i+4);
      heads.set(id,kind===0x60014 && !heads.has(id) ? u32(data,i+24) : 0);
    } else if ((tag & ~0x40000200)===kTypeArc && i+84<=data.length) {
      const id=u32(data,i+4);
      arcs.set(id,arcs.has(id) ? -1 : i);
    }
  }
  const result = new Map<number,number>();
  for (const [parent,key] of heads) {
    const at=arcs.get(key) ?? -1;
    // 首段同时为尾段，next 和 parent 都须指向同一条已登记的描边。
    if (parent && key && at>=0 && u32(data,at+8)===parent && u32(data,at+12)===parent)
      result.set(parent,at);
  }
  return result;
}

/** ETCH arcs whose parent is a scanned TRACK (AllegroArcScan, 17.x field offsets). */
function appendTrackArcs17(
  data: Buffer,
  board: AllegroBoard,
  subclassByKey: Map<number, number>,
  netByTrack: Map<number, string>,
): number {
  if (!subclassByKey.size) return 0;
  const units = board.units;
  const seen = new Set<number>();
  let written = 0;
  let fullLines: Map<number,number> | undefined;
  // 17.2/25.1 ARC 按四字节对齐，圆参数后还有四个包围盒坐标。
  for (let i = 0; i + 84 <= data.length; i += 4) {
    // 17.2 的 0x200 是段状态位，弧的顺逆仍由 0x40000000 单独声明。
    const head = u32(data,i);
    const mask = u32(data,0) === 0x140400 ? 0x40000200 : 0x40000000;
    if ((head & ~mask) !== kTypeArc) continue;
    const key = u32(data, i + 4);
    const parent = u32(data, i + 12);
    if (key === 0 || key > kKeyMax || seen.has(key)) continue;
    const layerIndex = subclassByKey.get(parent);
    if (layerIndex === undefined || layerIndex >= board.copperCount) continue;
    // 只在实际出现等端点弧时核实 LINE 单弧链。普通 TRACK 不引入零长段。
    const full = i32(data,i+28)===i32(data,i+36) && i32(data,i+32)===i32(data,i+40);
    if (full) {
      if (u32(data,0)!==0x140400) continue;
      fullLines ??= singleArcLines(data);
      if (fullLines.get(parent)!==i) continue;
    }
    const geometry = trackArc(data, i, full);
    if (!geometry) continue;
    const { width, sx, sy, ex, ey, circle } = geometry;
    const scale = units.unitToMm() / units.divOrDef();
    const widthMm = units.rawToMm(width | 0);
    if (!(widthMm > 0)) continue;
    seen.add(key);
    board.segs.push({
      x1Mm: units.rawToMm(sx),
      y1Mm: units.rawToMm(sy),
      x2Mm: units.rawToMm(ex),
      y2Mm: units.rawToMm(ey),
      widthMm,
      layerIndex,
      netName: netByTrack.get(parent) ?? "",
      isArc: true,
      cxMm: circle.x * scale,
      cyMm: circle.y * scale,
      radiusMm: circle.r * scale,
      // 方向独立于圆心的符号，不能从弦重新选择劣弧。
      clockwise: !!(head & 0x40000000),
      sourceKey: key,
      sourcePathKey: parent,
    });
    written++;
  }
  return written;
}
