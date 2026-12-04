/** OLE Compound File Binary reader (mirrors AltiumCfb.cpp). */

import fs from "node:fs";
import path from "node:path";
import { rd16, rd32, rd64 } from "./util.js";

const kEndOfChain = 0xfffffffe;
const kFreeSect = 0xffffffff;
const kMagic = Buffer.from([0xd0, 0xcf, 0x11, 0xe0]);

interface DirEnt {
  name: string;
  type: number;
  left: number;
  right: number;
  child: number;
  start: number;
  size: bigint;
}

function sectorFileOff(sect: number, sectorSize: number): number {
  return sectorSize + sect * sectorSize;
}

export function isOleCompoundFile(filePath: string): boolean {
  try {
    const fd = fs.openSync(filePath, "r");
    const head = Buffer.alloc(8);
    fs.readSync(fd, head, 0, 8, 0);
    fs.closeSync(fd);
    return head.length >= 4 && head.subarray(0, 4).equals(kMagic);
  } catch {
    return false;
  }
}

export class AltiumCfb {
  private file: Buffer = Buffer.alloc(0);
  private fat: number[] = [];
  private miniFat: number[] = [];
  private miniStream: Buffer = Buffer.alloc(0);
  private dirs: DirEnt[] = [];
  private map = new Map<string, Buffer>();
  private sectorSize = 512;
  private miniSize = 64;
  private miniCut = 4096;
  private open_ = false;

  isOpen(): boolean {
    return this.open_;
  }

  streamNames(): string[] {
    return [...this.map.keys()].sort();
  }

  stream(streamPath: string): Buffer {
    return this.map.get(streamPath) ?? Buffer.alloc(0);
  }

  private readChain(start: number): Buffer {
    const chunks: Buffer[] = [];
    let sect = start;
    let guard = 0;
    while (sect < kEndOfChain && sect !== kFreeSect && guard < 500000) {
      if (sect >= this.fat.length) break;
      const off = sectorFileOff(sect, this.sectorSize);
      if (off < 0 || off + this.sectorSize > this.file.length) break;
      chunks.push(this.file.subarray(off, off + this.sectorSize));
      sect = this.fat[sect]!;
      guard++;
    }
    return Buffer.concat(chunks);
  }

  private readStream(start: number, size: bigint): Buffer {
    if (size === 0n) return Buffer.alloc(0);
    const sizeNum = Number(size);
    if (sizeNum < this.miniCut && this.miniStream.length > 0) {
      const parts: Buffer[] = [];
      let sect = start;
      let left = sizeNum;
      let guard = 0;
      while (left > 0 && sect < kEndOfChain && guard < 500000) {
        if (sect >= this.miniFat.length) break;
        const off = sect * this.miniSize;
        const take = Math.min(this.miniSize, left);
        if (off + take > this.miniStream.length) break;
        parts.push(this.miniStream.subarray(off, off + take));
        left -= take;
        sect = this.miniFat[sect]!;
        guard++;
      }
      return Buffer.concat(parts);
    }
    let raw = this.readChain(start);
    if (raw.length > sizeNum) raw = raw.subarray(0, sizeNum);
    return raw;
  }

  private walk(idx: number, parentPath: string): void {
    if (idx >= kEndOfChain || idx >= this.dirs.length) return;
    const ent = this.dirs[idx]!;
    this.walk(ent.left, parentPath);
    const cur = parentPath === "" ? ent.name : `${parentPath}/${ent.name}`;
    if (ent.type === 2) {
      this.map.set(cur, this.readStream(ent.start, ent.size));
    }
    if (ent.child < kEndOfChain) {
      this.walk(ent.child, ent.type === 5 ? "" : cur);
    }
    this.walk(ent.right, parentPath);
  }

  open(filePath: string): void {
    this.open_ = false;
    this.map.clear();
    this.dirs = [];
    this.fat = [];
    this.miniFat = [];
    this.miniStream = Buffer.alloc(0);

    const abs = path.resolve(filePath);
    this.file = fs.readFileSync(abs);
    if (this.file.length < 512) {
      throw new Error(`文件过短，不是 OLE 复合文档：${abs}`);
    }
    if (!this.file.subarray(0, 4).equals(kMagic)) {
      throw new Error(`不是 OLE 复合文档：${abs}`);
    }

    const base = this.file;
    const sectorShift = rd16(base, 0x1e);
    const miniShift = rd16(base, 0x20);
    this.sectorSize = 1 << sectorShift;
    this.miniSize = 1 << miniShift;
    const fatCount = rd32(base, 0x2c);
    const dirFirst = rd32(base, 0x30);
    this.miniCut = rd32(base, 0x38);
    const miniFatFirst = rd32(base, 0x3c);
    const miniFatCount = rd32(base, 0x40);
    let difatFirst = rd32(base, 0x44);
    const difatCount = rd32(base, 0x48);

    const difat: number[] = [];
    for (let i = 0; i < 109; i++) {
      difat.push(rd32(base, 0x4c + i * 4));
    }
    let sect = difatFirst;
    for (let n = 0; n < difatCount; n++) {
      if (sect >= kEndOfChain) break;
      const off = sectorFileOff(sect, this.sectorSize);
      if (off + this.sectorSize > base.length) break;
      const words = this.sectorSize / 4;
      for (let i = 0; i < words - 1; i++) {
        difat.push(rd32(base, off + i * 4));
      }
      sect = rd32(base, off + (words - 1) * 4);
    }

    for (let i = 0; i < fatCount; i++) {
      if (i >= difat.length) break;
      const fatSect = difat[i]!;
      if (fatSect >= kEndOfChain) break;
      const off = sectorFileOff(fatSect, this.sectorSize);
      if (off + this.sectorSize > base.length) break;
      for (let j = 0; j < this.sectorSize / 4; j++) {
        this.fat.push(rd32(base, off + j * 4));
      }
    }

    const dirRaw = this.readChain(dirFirst);
    for (let i = 0; i + 128 <= dirRaw.length; i += 128) {
      const e = dirRaw.subarray(i, i + 128);
      const nameBytes = rd16(e, 64);
      let name = "";
      if (nameBytes >= 2) {
        const chars = Math.min(32, Math.floor((nameBytes - 2) / 2));
        for (let c = 0; c < chars; c++) {
          name += String.fromCharCode(e.readUInt16LE(c * 2));
        }
      }
      this.dirs.push({
        name,
        type: e[66]!,
        left: rd32(e, 68),
        right: rd32(e, 72),
        child: rd32(e, 76),
        start: rd32(e, 116),
        size: rd64(e, 120),
      });
    }

    const rootIdx = this.dirs.findIndex((d) => d.type === 5);
    if (rootIdx < 0) throw new Error("OLE 缺少 Root Entry。");

    const root = this.dirs[rootIdx]!;
    if (root.size > 0n) {
      this.miniStream = this.readChain(root.start);
      const rootSize = Number(root.size);
      if (this.miniStream.length > rootSize) {
        this.miniStream = this.miniStream.subarray(0, rootSize);
      }
    }

    if (miniFatCount > 0) {
      let s = miniFatFirst;
      let guard = 0;
      while (s < kEndOfChain && guard < 100000) {
        const off = sectorFileOff(s, this.sectorSize);
        if (off + this.sectorSize > base.length) break;
        for (let j = 0; j < this.sectorSize / 4; j++) {
          this.miniFat.push(rd32(base, off + j * 4));
        }
        if (s >= this.fat.length) break;
        s = this.fat[s]!;
        guard++;
      }
    }

    this.walk(root.child, "");
    this.open_ = true;
  }
}