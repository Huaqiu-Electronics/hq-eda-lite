/**
 * 17.x ETCH tracks (ScanTracks.cpp): byte scan TRACK/LINE + SEGMENT chain.
 */

import { f32, i32, u32 } from "./buf.js";
import {
  kArcSize,
  kClassEtch,
  kEtchWidthMaxMm,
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
    if (data[i] !== kTypeBranch) continue;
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
  box: BoardBox,
  layout: SegLayout,
): { subclassByKey: Map<number, number>; netByTrack: Map<number, string> } {
  const subclassByKey = new Map<number, number>();
  const netByTrack = new Map<number, string>();
  for (let i = 0; i + kTrackSize <= data.length; i++) {
    if (data[i] !== kTypeTrack || data[i + 1] !== 0) continue;
    if (data[i + 2] !== kClassEtch) continue;
    const key = u32(data, i + 4);
    if (key === 0 || key > kKeyMax) continue;
    const subclass = data[i + 3]!;
    if (subclass > 64 && subclass !== 245 && subclass !== 246) continue;
    subclassByKey.set(key, subclass);
    const branch = u32(data, i + kTrackBranchOff);
    const net = netByBranch.get(branch);
    if (net) netByTrack.set(key, net);
  }
  for (let i = 0; i + kLineSize <= data.length; i++) {
    if (data[i] !== kTypeLine || (data[i + 1] !== 0 && data[i + 1] !== 2)) continue;
    if (data[i + 2] !== kClassEtch) continue;
    const key = u32(data, i + 4);
    if (key === 0 || key > kKeyMax || subclassByKey.has(key)) continue;
    const subclass = data[i + 3]!;
    if (subclass > 64) continue;
    const parent = u32(data, i + kFigParentOff);
    if (parent !== 0 && fpDefKeys.has(parent)) continue;
    subclassByKey.set(key, subclass);
  }
  inferTrackParentsFromSegments(
    data,
    box,
    layout,
    netByBranch,
    subclassByKey,
    netByTrack,
  );
  return { subclassByKey, netByTrack };
}

/** Parents of in-box segments often lack a byte-scanned ETCH TRACK; resolve header by key. */
function inferTrackParentsFromSegments(
  data: Buffer,
  box: BoardBox,
  layout: SegLayout,
  netByBranch: Map<number, string>,
  subclassByKey: Map<number, number>,
  netByTrack: Map<number, string>,
): void {
  const parents = new Set<number>();
  for (let i = 0; i + kSegSize <= data.length; i++) {
    const type = data[i]!;
    if (type !== kTypeSegH && type !== kTypeSegD && type !== kTypeSegV) continue;
    if (data[i + 2] !== 0 || data[i + 3] !== 0) continue;
    if (data[i + 1] !== 0 && data[i + 1] !== 2) continue;
    const field = i + 4;
    const width = u32(data, field + layout.widthOff);
    if (width < kWidthMin || width > kWidthMax) continue;
    const sx = i32(data, field + layout.xyOff);
    const sy = i32(data, field + layout.xyOff + 4);
    const ex = i32(data, field + layout.xyOff + 8);
    const ey = i32(data, field + layout.xyOff + 12);
    if (sx === ex && sy === ey) continue;
    if (!inBoard(sx, sy, box) || !inBoard(ex, ey, box)) continue;
    parents.add(u32(data, field + 8));
  }
  for (const parent of parents) {
    if (subclassByKey.has(parent)) continue;
    for (let i = 0; i + kTrackSize <= data.length; i++) {
      if (data[i] !== kTypeTrack || u32(data, i + 4) !== parent) continue;
      if (data[i + 2] !== kClassEtch) continue;
      if (data[i + 1] !== 0 && data[i + 1] !== 2) continue;
      const subclass = data[i + 3]!;
      if (subclass > 64 && subclass !== 245 && subclass !== 246) continue;
      subclassByKey.set(parent, subclass);
      const branch = u32(data, i + kTrackBranchOff);
      const net = netByBranch.get(branch);
      if (net) netByTrack.set(parent, net);
      break;
    }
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
    if (width < kWidthMin || width > kWidthMax) continue;
    if (sx === 0 && sy === 0 && ex === 0 && ey === 0) continue;
    if (sx === ex && sy === ey) continue;
    if (type === kTypeSegH && sy !== ey) continue;
    if (type === kTypeSegV && sx !== ex) continue;
    const layerIndex = subclassByKey.get(parent);
    if (layerIndex === undefined) continue;
    if (!inBoard(sx, sy, box) || !inBoard(ex, ey, box)) continue;
    const widthMm = units.rawToMm(width | 0);
    if (widthMm <= 0 || widthMm > kEtchWidthMaxMm) continue;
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
      sourceKey: u32(data, field),
      sourcePathKey: parent,
    });
  }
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
    if (widthMm <= 0 || widthMm > kEtchWidthMaxMm) continue;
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

export function bindPourNets17(board: AllegroBoard): void {
  // Via net census: orphan pour nets (0 vias on board) are usually wrong shapeNet
  // hits (40 L5 net 714 vs real GND 284) — force majority rebind.
  const viaNetCount = new Map<string, number>();
  for (const via of board.vias) {
    const n = via.netName.trim();
    if (!n) continue;
    viaNetCount.set(n, (viaNetCount.get(n) ?? 0) + 1);
  }
  for (const pour of board.pours) {
    if (pour.pts.length < 3) continue;
    const named = pour.netName.trim();
    const orphan = !!named && (viaNetCount.get(named) ?? 0) === 0;
    if (named && !orphan) continue;
    let minX = pour.pts[0]!.xMm;
    let maxX = minX;
    let minY = pour.pts[0]!.yMm;
    let maxY = minY;
    for (const pt of pour.pts) {
      minX = Math.min(minX, pt.xMm);
      maxX = Math.max(maxX, pt.xMm);
      minY = Math.min(minY, pt.yMm);
      maxY = Math.max(maxY, pt.yMm);
    }
    const margin = Math.max(0.05, Math.min(maxX - minX, maxY - minY) * 0.02);
    const votes = new Map<string, number>();
    for (const seg of board.segs) {
      if (!seg.netName.trim() || seg.layerIndex !== pour.layerIndex) continue;
      const mx = 0.5 * (seg.x1Mm + seg.x2Mm);
      const my = 0.5 * (seg.y1Mm + seg.y2Mm);
      if (mx < minX - margin || mx > maxX + margin || my < minY - margin || my > maxY + margin) {
        continue;
      }
      const n = seg.netName.trim();
      votes.set(n, (votes.get(n) ?? 0) + 1);
    }
    for (const via of board.vias) {
      if (!via.netName.trim()) continue;
      if (
        via.xMm < minX - margin ||
        via.xMm > maxX + margin ||
        via.yMm < minY - margin ||
        via.yMm > maxY + margin
      ) {
        continue;
      }
      const n = via.netName.trim();
      votes.set(n, (votes.get(n) ?? 0) + 2);
    }
    let best = "";
    let bestVotes = 0;
    for (const [name, count] of votes) {
      if (count > bestVotes) {
        bestVotes = count;
        best = name;
      }
    }
    if (bestVotes >= 2 && best) pour.netName = best;
  }
}