import { isLayout25 } from "./layout25.js";
/**
 * 17.x ETCH tracks (ScanTracks.cpp): byte scan TRACK/LINE + SEGMENT chain.
 */

import { f32, i32, u32 } from "./buf.js";
import {
  etchSubclassLayer,
  kArcSize,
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
  kTypeTrack,
  kWidthMax,
  kWidthMin,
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
    if (data[i] !== kTypeTrack || data[i + 1] !== 0) continue;
    if (data[i + 2] !== kClassEtch) continue;
    const key = u32(data, i + 4);
    if (key === 0 || key > kKeyMax) continue;
    const subclass = data[i + 3]!;
    const layer = etchSubclassLayer(subclass);
    if (layer == null) continue;
    subclassByKey.set(key, layer);
    const branch = u32(data, i + kTrackBranchOff);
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

/** Both PIN and SHAPE start an incidence list at +32. A TRACK and a
 * contact (0x09) have distinct endpoint layouts. Contacts participate in
 * traversal only and never create an extra stroke. */
function incident172(data: Buffer, owner: number, at: number,
                           tracks: ReadonlyMap<number,number>, contacts: ReadonlyMap<number,number>) {
  const seen = new Set<number>();
  // 25.1 moves CONTACT endpoints by one word. TRACK endpoints stay fixed.
  const contactOffset = isLayout25(u32(data,0)) ? 32 : 28;
  let key = u32(data,at+32);
  while (key) {
    if (seen.has(key) || tracks.has(key) === contacts.has(key)) return new Set<number>();
    const edge = tracks.get(key) ?? contacts.get(key)!;
    if (edge < 0) return new Set<number>();
    const a = edge + (tracks.has(key) ? 36 : contactOffset), b = a+12;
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
function trackLinks172(data: Buffer, heads: Map<number,number>) {
  const result = new Map<number, { at: number; island: number }>();
  if ((u32(data, 0) & 0xffffff00) !== 0x140400 && !isLayout25(u32(data,0))) return result;
  const tracks = new Map<number,number>(), shapes = new Map<number,number>();
  const contactSize = isLayout25(u32(data,0)) ? 52 : 48;
  const contacts = new Map<number,number>();
  const pins = new Map<number,number>(), ends = new Map<number,number>();
  for (let i = 0; i + 16 <= data.length; i += 4) {
    const tag = u32(data,i), kind = tag & 0x00ffffff;
    let index: Map<number,number>;
    if (kind === 0x060005 && i+kTrackSize <= data.length) index = tracks;
    else if (kind === 0x060009 && i+contactSize <= data.length) index = contacts;
    else if (kind === 0x060028 || kind === 0x060228) index = shapes;
    else if (kind === 0x0c0032 || kind === 0x0c0232) index = pins;
    else if ((tag & ~0x200) >= kTypeSegH && (tag & ~0x200) <= kTypeSegV &&
             i+kSegSize <= data.length && u32(data,i+8) === u32(data,i+12)) index = ends;
    else continue;
    // A repeated key in a type domain cannot identify a unique object.
    const key = u32(data,i+4);
    if (key) index.set(key, index.has(key) ? -1 : i);
  }
  // Share a complete traversal across all spokes of one island.
  const incident = new Map<number,Set<number>>();
  function linked(owner: number, at: number, key: number) {
    if (at+36 > data.length) return false;
    if (!incident.has(at)) incident.set(at,incident172(data,owner,at,tracks,contacts));
    return incident.get(at)!.has(key);
  }
  for (const [key, at] of tracks) {
    if (at < 0) continue;
    // TRACK +56 declares the first segment even for non-thermal paths.
    heads.set(key,u32(data,at+56));
    if (!(u32(data,at+16) & 0x8000)) continue;
    const branch = u32(data,at+12), seg = ends.get(u32(data,at+56)) ?? -1;
    if (!branch || seg < 0 || u32(data,seg+12) !== key) continue;
    // A pad-to-via track may carry the same flag. Both objects must be
    // on this branch and the shape must be on this physical layer.
    const a = u32(data,at+36), b = u32(data,at+48);
    if (shapes.has(a) === shapes.has(b) || pins.has(a) === pins.has(b)) continue;
    const shape = shapes.get(a) ?? shapes.get(b) ?? -1;
    const pin = pins.get(shapes.has(a) ? b : a) ?? -1;
    if (shape < 0 || pin < 0 || data[shape+3] !== data[at+3]) continue;
    if (u32(data,shape+12) !== branch || u32(data,pin+12) !== branch) continue;
    if (linked(u32(data,pin+4),pin,key) && linked(u32(data,shape+4),shape,key)) result.set(key,{ at:seg, island:u32(data,shape+4) });
  }
  return result;
}

/** Follow the declared TRACK chain within its own slots. File offsets are
 * allocation order, so they do not determine path endpoints or sequence.
 * Incomplete chains (including mixed arcs) must not be partially reordered.
 */
function orderTrack172(segs: AllegroSeg[], indices: number[], next: number[], head: number) {
  if (indices.length < 2 || !head) return;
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
  if (remaining.size) return;
  indices.forEach((i,j) => { segs[i] = chain[j]!; });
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
  const bridges = trackLinks172(data,heads);
  for (let i = 0; i + kSegSize <= data.length; i++) {
    const type = data[i]!;
    if (type !== kTypeSegH && type !== kTypeSegD && type !== kTypeSegV) continue;
    if (data[i + 2] !== 0 || data[i + 3] !== 0) continue;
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
    if (bridge === undefined && (width < kWidthMin || width > kWidthMax)) continue;
    if (sx === ex && sy === ey) continue;
    if (type === kTypeSegH && sy !== ey) continue;
    if (type === kTypeSegV && sx !== ex) continue;
    const layerIndex = subclassByKey.get(parent);
    if (layerIndex === undefined) continue;
    if (bridge === undefined && (!inBoard(sx, sy, box) || !inBoard(ex, ey, box))) continue;
    const widthMm = units.rawToMm(width | 0);
    if (!(widthMm > 0)) continue;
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
  for (const [id,indices] of paths) orderTrack172(segs,indices,next,heads.get(id)!);
  return segs;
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

function solveArcCenter(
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
  const cands = [
    [mx - uy * h, my + ux * h],
    [mx + uy * h, my - ux * h],
  ];
  const pick = preferCw ? 1 : 0;
  return { cx: cands[pick]![0]!, cy: cands[pick]![1]!, clockwise: preferCw };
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
  for (let i = 0; i + kArcSize <= data.length; i++) {
    if (data[i] !== kTypeArc || data[i + 1] !== 0) continue;
    const key = u32(data, i + 4);
    const parent = u32(data, i + 12);
    if (key === 0 || key > kKeyMax || seen.has(key)) continue;
    const layerIndex = subclassByKey.get(parent);
    if (layerIndex === undefined) continue;
    const width = u32(data, i + 24);
    if (width < kWidthMin || width > kWidthMax) continue;
    const sx = i32(data, i + 28);
    const sy = i32(data, i + 32);
    const ex = i32(data, i + 36);
    const ey = i32(data, i + 40);
    if (sx === ex && sy === ey) continue;
    const radiusMmF = f32(data, i + 44);
    const radiusMm = units.arcRadiusMm(sx, sy, ex, ey, radiusMmF);
    if (!(radiusMm > 0.05 && radiusMm < 80)) continue;
    const radiusRaw = (radiusMm * units.divOrDef()) / units.unitToMm();
    const solved = solveArcCenter(
      sx,
      sy,
      ex,
      ey,
      radiusRaw,
      units.arcPreferCw(radiusMmF, data[i + 3]!),
    );
    if (!solved) continue;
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
      cxMm: (solved.cx * units.unitToMm()) / units.divOrDef(),
      cyMm: (solved.cy * units.unitToMm()) / units.divOrDef(),
      radiusMm,
      clockwise: solved.clockwise,
      sourceKey: key,
      sourcePathKey: parent,
    });
    written++;
  }
  return written;
}
