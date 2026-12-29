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
  // 制片声明与路径是不同的引用域。重复键不挑选首条。
  readonly films = new Map<number, number>();
  readonly packages = new Map<number, number>();
  constructor(
    readonly data: Buffer,
    first: number,
    names: ReadonlyMap<number, string>,
  ) {
    for (let at = first; at + 80 <= data.length; at += 4) {
      const head = u32(data, at);
      const type = head & 255;
      if (((head >>> 8) & 255) > 2 || u32(data, at + 4) === 0) continue;
      const key = u32(data, at + 4);
      // 组记录高位可以带状态。只认低 16 位 0x39，否则同层第二张铜片会从成员链上消失。
      if ((head & 65535) === 0x38 && names.has(u32(data, at+16)) ||
          (head & 65535) === 0x39 || (head & 65535) === 0x3a && !u32(data, at+12)) {
        this.films.set(key, this.films.has(key) ? -1 : at);
      }
      if ((head & 0xffffff) === 0x090014)
        this.packages.set(key, this.packages.has(key) ? -1 : at);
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
      // Like NativeIndex, validate NET +12 against the string table. A key in
      // a reference array is not a second NET. Empty names remain valid.
      // 路径只从已发布的 NET 发起。对象阶段已核验带状态网络的头部链。
      const named = head === 4 || ((head === 0x1b || head === 0x21b) && names.has(u32(data, at + 12)));
      if ((type === 5 || type === 0x14) && ((head >>> 16) & 255) !== 6) continue;
      if (!typed && !named) continue;
      const list = this.records.get(key);
      if (list) list.push(at);
      else this.records.set(key, [at]);
    }
  }

  /** 0x38→0x39 双向引用后，逐项回溯 0x3a 直到本胶片的表头。 */
  packageLayers(copper: number): Map<number, number> {
    const layers = new Map<number, number>();
    const declared = new Set<number>(), ambiguous = new Set<number>();
    for (const [key,at] of this.films) {
      if (at < 0 || (this.word(at) & 65535) !== 0x38) continue;
      const root = this.word(at+12), list = this.films.get(root) ?? -1;
      if (list < 0 || (this.word(list) & 65535) !== 0x39 || this.word(list+8) !== key) continue;
      const seen = new Set<number>(), classes = new Set<number>();
      let cursor = this.word(list+12);
      while (cursor !== root && !seen.has(cursor)) {
        const pos = this.films.get(cursor) ?? -1;
        if (pos < 0 || (this.word(pos) & 65535) !== 0x3a) break;
        seen.add(cursor);
        classes.add(this.word(pos) >>> 16);
        cursor = this.word(pos+8);
      }
      if (cursor !== root) continue;
      // 只接受唯一导体。同一导体多张出片，或同一子类投往多层时不猜归属。
      const etch = [...classes].filter(v => (v & 255) === 6);
      if (etch.length !== 1) continue;
      const layer = etch[0]! >>> 8;
      if (layer >= copper) continue;
      if (declared.has(layer)) ambiguous.add(layer);
      declared.add(layer);
      for (const v of classes) {
        if ((v & 255) !== 9) continue;
        const sub = v >>> 8;
        layers.set(sub, layers.has(sub) ? -1 : layer);
      }
    }
    for (const [sub,lid] of layers) if (lid < 0 || ambiguous.has(lid)) layers.delete(sub);
    return layers;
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
  // 端点必须落在源圆心和半径上。
  const sx = index.word(at + 24) | 0, sy = index.word(at + 28) | 0;
  const ex = index.word(at + 32) | 0, ey = index.word(at + 36) | 0;
  const tol = Math.max(1, arc.r * 1e-6);
  if (Math.abs(Math.hypot(sx - arc.x, sy - arc.y) - arc.r) > tol ||
      Math.abs(Math.hypot(ex - arc.x, ey - arc.y) - arc.r) > tol) return false;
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

/** Read ETCH paths using the same string table that validated the board's NET records. */
export function readTracks(
  board: AllegroBoard,
  data: Buffer,
  objectStart: number,
  names: ReadonlyMap<number, string>,
): void {
  if (!board.segLayout16) {
    readTracks17(board, data);
    return;
  }
  const index = new TrackIndex(data, objectStart, names);
  const paths = new Map<number, string>();
  let skippedNets = 0;
  let brokenBranches = 0;
  // Native16 stores unassigned copper under the header's BRANCH list, separately
  // from the NET records. The list sentinel is the parent, never a synthetic NET.
  const walk = (owner: number, first: number, name: string, target: Map<number, string>): boolean => {
    const branches = new Set<number>();
    let branch = first;
    while (branch && branch !== owner) {
      const at = index.find(branch, owner, 4);
      if (at < 0 || branches.has(branch)) return false;
      branches.add(branch);
      let child = index.word(at + 16);
      const children = new Set<number>();
      while (child && child !== branch) {
        const member = index.find(child, branch, -1);
        if (member < 0 || children.has(child)) return false;
        // TrackIndex only indexes type 5 for ETCH. Other members advance the list only.
        if ((index.word(member) & 255) === 5) target.set(child, name);
        children.add(child);
        child = index.word(member + 8);
      }
      branch = index.word(at + 8);
    }
    return true;
  };
  for (const net of board.nets) {
    const netAt = index.find(net.key, 0, 0x1b);
    if (netAt < 0) {
      skippedNets++;
      continue;
    }
    if (!walk(net.key, index.word(netAt + 24), net.name, paths)) brokenBranches++;
  }
  const sentinel = index.word(0x3c);
  const root = index.word(0x40);
  const unassigned = new Map<number, string>();
  if (sentinel && root) {
    // Never publish a partially traversed header list or overwrite a named path.
    if (walk(sentinel, root, "", unassigned)) {
      for (const key of unassigned.keys()) if (!paths.has(key)) paths.set(key, "");
    } else brokenBranches++;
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
    const start = result.length, previousArcs = arcs;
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
    // Broken or cyclic segment chains cannot define part of a board-level stroke.
    if (unassigned.has(key) && next !== 0 && next !== key) {
      result.length = start;
      arcs = previousArcs;
    }
  }

  let lineSegs = 0;
  let linePaths = 0;
  let skippedLines = 0;
  const layers = index.packageLayers(board.copperCount);
  const placed = new Set(board.comps.map(c => c.key));
  const lineKeys = [...new Set([...index.records.keys(), ...index.packages.keys()])].sort((a,b) => a-b);
  for (const key of lineKeys) {
    const pkg = index.packages.has(key);
    if (pkg && index.records.has(key)) continue;
    const at = pkg ? index.packages.get(key)! : index.find(key, 0, 0x14);
    if (at < 0) continue;
    const head = index.word(at);
    const sub = head >>> 24;
    if (!pkg && (head & 0xffffff) !== 0x060014) continue;
    const layer = pkg ? layers.get(sub) : sub;
    if (layer === undefined || layer >= board.copperCount) continue;
    const parent = index.word(at + 12);
    // PACKAGE 的已放置 LINE 已经是世界坐标，不重新变换，也不继承引脚网名。
    if (pkg && !placed.has(parent)) continue;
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
    if (lineBroken || (next !== 0 && next !== key)) {
      skippedLines++;
      // 制片叠加线必须按完整父链发布，不能留下断链前缀。
      if (pkg) { result.length -= added; continue; }
    }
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
