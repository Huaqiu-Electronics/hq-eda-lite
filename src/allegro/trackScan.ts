/**
 * NativeTrack16: NET→BRANCH→TRACK copper strokes plus ETCH LINE (0x14).
 * Arc centers stay in raw units until scaled; clockwise is head bit 0x40000000.
 */

import { readArcTriple, u32 } from "./buf.js";
import type { AllegroBoard, AllegroSeg } from "./types.js";
import type { AllegroUnits } from "./units.js";
import { readTracks17 } from "./trackScan17.js";

class TrackIndex {
  readonly records = new Map<number, number[]>();
  constructor(
    readonly data: Buffer,
    first: number,
  ) {
    for (let at = first; at + 80 <= data.length; at += 4) {
      const head = u32(data, at);
      const type = head & 255;
      if (((head >>> 8) & 255) > 2 || u32(data, at + 4) === 0) continue;
      const typed =
        type === 1 ||
        type === 5 ||
        type === 0x14 ||
        type === 0x15 ||
        type === 0x16 ||
        type === 0x17 ||
        type === 0x28 ||
        type === 0x32 ||
        type === 0x33 ||
        type === 0x2e ||
        type === 0x0e;
      const named = head === 4 || head === 0x1b;
      if ((type === 5 || type === 0x14) && ((head >>> 16) & 255) !== 6) continue;
      if (!typed && !named) continue;
      const key = u32(data, at + 4);
      const list = this.records.get(key);
      if (list) list.push(at);
      else this.records.set(key, [at]);
    }
  }

  word(at: number): number {
    return u32(this.data, at);
  }

  find(key: number, owner: number, type: number): number {
    const list = this.records.get(key);
    if (!list) return -1;
    let result = -1;
    for (const at of list) {
      if (type >= 0 && (this.word(at) & 255) !== type) continue;
      if (owner !== 0 && this.word(at + 12) !== owner) continue;
      if (type === 0x28 && ((this.word(at) >>> 16) & 255) !== 6) continue;
      if (result >= 0) return -1;
      result = at;
    }
    return result;
  }
}

function segment(
  index: TrackIndex,
  at: number,
  units: AllegroUnits,
  seg: AllegroSeg,
): boolean {
  const head = index.word(at);
  const type = head & 255;
  if (type !== 1 && type !== 0x15 && type !== 0x16 && type !== 0x17) return false;
  seg.sourceKey = index.word(at + 4);
  seg.widthMm = units.rawToMm(index.word(at + 20) | 0);
  seg.x1Mm = units.rawToMm(index.word(at + 24) | 0);
  seg.y1Mm = units.rawToMm(index.word(at + 28) | 0);
  seg.x2Mm = units.rawToMm(index.word(at + 32) | 0);
  seg.y2Mm = units.rawToMm(index.word(at + 36) | 0);
  if (!(seg.widthMm > 0)) return false;
  seg.isArc = type === 1;
  if (!seg.isArc) return seg.x1Mm !== seg.x2Mm || seg.y1Mm !== seg.y2Mm;
  const arc = readArcTriple(index.data, at + 40);
  if (!arc) return false;
  const scale = units.unitToMm() / units.divOrDef();
  seg.cxMm = arc.x * scale;
  seg.cyMm = arc.y * scale;
  seg.radiusMm = arc.r * scale;
  seg.clockwise = (head & 0x40000000) !== 0;
  return true;
}

function blankSeg(): AllegroSeg {
  return {
    x1Mm: 0,
    y1Mm: 0,
    x2Mm: 0,
    y2Mm: 0,
    widthMm: 0,
    layerIndex: 0,
    netName: "",
    isArc: false,
    cxMm: 0,
    cyMm: 0,
    radiusMm: 0,
    clockwise: false,
    sourceKey: 0,
    sourcePathKey: 0,
  };
}

/** Replace board.segs with chain-proven tracks and ETCH lines. Throws on a broken chain. */
export function readTracks(board: AllegroBoard, data: Buffer, objectStart: number): void {
  if (!board.segLayout16) {
    readTracks17(board, data);
    return;
  }
  const index = new TrackIndex(data, objectStart);
  const paths = new Map<number, string>();
  let skippedNets = 0;
  let brokenBranches = 0;
  for (const net of board.nets) {
    const netAt = index.find(net.key, 0, 0x1b);
    if (netAt < 0) {
      // Ambiguous / missing NET record — skip copper paths for this net.
      skippedNets++;
      continue;
    }
    let branch = index.word(netAt + 24);
    const branches = new Set<number>();
    while (branch !== 0 && branch !== net.key && !branches.has(branch)) {
      const at = index.find(branch, net.key, 4);
      if (at < 0) break;
      branches.add(branch);
      let child = index.word(at + 16);
      const children = new Set<number>();
      while (child !== 0 && child !== branch && !children.has(child)) {
        const member = index.find(child, branch, -1);
        if (member < 0) break;
        const type = index.word(member) & 255;
        if (type === 5 && ((index.word(member) >>> 16) & 255) === 6) {
          paths.set(child, net.name);
        }
        children.add(child);
        child = index.word(member + 8);
      }
      if (child !== 0 && child !== branch) {
        brokenBranches++;
        break;
      }
      branch = index.word(at + 8);
    }
    if (branch !== 0 && branch !== net.key) {
      brokenBranches++;
    }
  }

  const keys = [...paths.keys()].sort((a, b) => a - b);
  const result: AllegroSeg[] = [];
  let arcs = 0;
  let skippedTracks = 0;
  for (const key of keys) {
    const at = index.find(key, 0, 5);
    if (at < 0) {
      skippedTracks++;
      continue;
    }
    // Match V5 NativeTrack16: thermal TRACK (bit 0x8000 at +16) must resolve a
    // unique conductor SHAPE owner at +28/+40; else soft-skip (no Direct/Relief guess).
    const thermal = (index.word(at + 16) & 0x8000) !== 0;
    let owner = 0;
    let thermalBad = false;
    if (thermal) {
      for (const end of [index.word(at + 28), index.word(at + 40)]) {
        const shape = index.find(end, 0, 0x28);
        if (shape < 0 || ((index.word(shape) >>> 16) & 255) !== 6) continue;
        if (owner !== 0 && owner !== end) {
          thermalBad = true;
          break;
        }
        owner = end;
      }
      if (thermalBad || owner === 0) {
        skippedTracks++;
        continue;
      }
    }
    const layer = index.word(at) >>> 24;
    if (layer >= board.copperCount) {
      skippedTracks++;
      continue;
    }
    let next = index.word(at + 48);
    const seen = new Set<number>();
    while (next !== 0 && next !== key && !seen.has(next)) {
      const segAt = index.find(next, key, -1);
      const seg = blankSeg();
      seg.sourcePathKey = key;
      seg.netName = paths.get(key) ?? "";
      seg.layerIndex = layer;
      if (segAt < 0 || !segment(index, segAt, board.units, seg)) {
        skippedTracks++;
        break;
      }
      seen.add(next);
      if (seg.isArc) arcs++;
      result.push(seg);
      next = index.word(segAt + 8);
    }
  }

  let lineSegs = 0;
  let linePaths = 0;
  let skippedLines = 0;
  const lineKeys = [...index.records.keys()].sort((a, b) => a - b);
  for (const key of lineKeys) {
    const at = index.find(key, 0, 0x14);
    if (at < 0) continue;
    const head = index.word(at);
    if (((head >>> 8) & 255) !== 0 || ((head >>> 16) & 255) !== 6) continue;
    const layer = (head >>> 24) & 255;
    if (layer >= board.copperCount) continue;
    const parent = index.word(at + 12);
    if (parent !== 0 && board.fpDefKeys.has(parent)) continue;
    let next = index.word(at + 20);
    const seen = new Set<number>();
    let added = 0;
    let lineBroken = false;
    while (next !== 0 && next !== key && !seen.has(next)) {
      const segAt = index.find(next, key, -1);
      const seg = blankSeg();
      seg.sourcePathKey = key;
      seg.layerIndex = layer;
      if (segAt < 0 || !segment(index, segAt, board.units, seg)) {
        lineBroken = true;
        break;
      }
      seen.add(next);
      result.push(seg);
      added++;
      next = index.word(segAt + 8);
    }
    if (lineBroken || (next !== 0 && next !== key)) skippedLines++;
    if (added > 0) {
      linePaths++;
      lineSegs += added;
    }
  }

  board.segs = result;
  board.notes.push(
    `tracks16: exact paths=${keys.length} segments=${result.length} arcs=${arcs} lines=${linePaths} line_segs=${lineSegs}` +
      (skippedNets || brokenBranches || skippedTracks || skippedLines
        ? ` soft_skip nets=${skippedNets} branches=${brokenBranches} tracks=${skippedTracks} lines=${skippedLines}`
        : ""),
  );
}
