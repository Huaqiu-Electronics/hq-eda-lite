/** 16.5/16.6 object index, nets, and placed components (AllegroNative16.cpp). */

import { u32 } from "./buf.js";
import type { AllegroBoard, AllegroComp, AllegroNet } from "./types.js";
import type { AllegroUnits } from "./units.js";

export class NativeIndex {
  /** type → key → record offsets. Ambiguous keys stay as multiple offsets. */
  readonly records = new Map<number, Map<number, number[]>>();
  /** Placed instance key → footprint definition key. */
  readonly owners = new Map<number, number>();

  constructor(
    readonly data: Buffer,
    readonly names: Map<number, string>,
    readonly objectStart: number,
  ) {
    for (let at = objectStart; at + 120 <= data.length; at += 4) this.indexAt(at);
    this.definitions();
  }

  word(at: number): number {
    return u32(this.data, at);
  }

  find(type: number, key: number): number {
    const group = this.records.get(type);
    if (!group) return -1;
    const item = group.get(key);
    return item && item.length === 1 ? item[0]! : -1;
  }

  netName(branch: number): string {
    const at = this.find(4, branch);
    if (at < 0) return "";
    const netAt = this.find(0x1b, this.word(at + 12));
    if (netAt < 0) return "";
    return this.names.get(this.word(netAt + 12)) ?? "";
  }

  private indexAt(at: number): void {
    const head = this.word(at);
    const type = head & 255;
    const key = this.word(at + 4);
    if (key === 0) return;
    let valid = false;
    if (type === 0x2d || type === 0x32) valid = ((head >>> 8) & 255) <= 2;
    else if (type === 0x33) {
      valid = ((head >>> 16) & 255) === 0x12 && ((head >>> 8) & 255) <= 2;
    } else if ((head & 65535) === type) {
      if (type === 7) valid = this.names.has(this.word(at + 20));
      if (type === 0x1b) valid = this.names.has(this.word(at + 12));
      if (type === 0x2b || type === 0x0d) valid = this.names.has(this.word(at + 8));
      if (type === 4) valid = this.word(at + 12) !== 0;
      if (type === 0x1c) {
        const count = this.word(at + 48) >>> 16;
        valid = this.names.has(this.word(at + 12)) && count > 0 && count <= 256;
      }
    }
    if (!valid) return;
    let byKey = this.records.get(type);
    if (!byKey) {
      byKey = new Map();
      this.records.set(type, byKey);
    }
    const list = byKey.get(key);
    if (list) list.push(at);
    else byKey.set(key, [at]);
  }

  private definitions(): void {
    const defs = this.records.get(0x2b);
    if (!defs) return;
    for (const defKey of defs.keys()) {
      const at = this.find(0x2b, defKey);
      if (at < 0) continue;
      let current = this.word(at + 36);
      const seen = new Set<number>();
      while (current !== 0 && current !== defKey && !seen.has(current)) {
        const place = this.find(0x2d, current);
        if (place < 0) break;
        seen.add(current);
        current = this.word(place + 8);
      }
      if (current !== 0 && current !== defKey) continue;
      for (const key of seen) this.owners.set(key, defKey);
    }
  }
}

const DEG = 0.017453292519943295;

export function readObjects(index: NativeIndex, units: AllegroUnits): {
  nets: AllegroNet[];
  comps: AllegroComp[];
  fpDefKeys: Set<number>;
  note: string;
} {
  const nets: AllegroNet[] = [];
  const netRecs = index.records.get(0x1b);
  const sentinel = index.word(0x64);
  if (netRecs) {
    for (const key of netRecs.keys()) {
      const at = index.find(0x1b, key);
      if (at < 0) continue;
      const next = index.word(at + 8);
      if (next !== 0 && next !== sentinel && index.find(0x1b, next) < 0) continue;
      const name = index.names.get(index.word(at + 12)) ?? "";
      if (name) nets.push({ key, name });
    }
  }

  const comps: AllegroComp[] = [];
  const fpDefKeys = new Set<number>();
  const keys = [...index.owners.keys()].sort((a, b) => a - b);
  for (const key of keys) {
    const at = index.find(0x2d, key);
    if (at < 0) continue;
    const compAt = index.find(7, index.word(at + 12));
    const defKey = index.owners.get(key) ?? 0;
    fpDefKeys.add(defKey);
    if (compAt < 0 || index.word(compAt + 12) !== key) continue;
    const refdes = index.names.get(index.word(compAt + 20)) ?? "";
    if (!refdes) continue;
    const defAt = index.find(0x2b, defKey);
    const onBottom = (index.word(at) >>> 16) === 1;
    comps.push({
      key,
      definitionKey: defKey,
      refdes,
      packageName: defAt < 0 ? "" : (index.names.get(index.word(defAt + 8)) ?? ""),
      xMm: units.rawToMm(index.word(at + 28) | 0),
      yMm: units.rawToMm(index.word(at + 32) | 0),
      angleDeg: (index.word(at + 24) | 0) / 1000,
      onBottom,
      flipLocalX: onBottom,
      layerIndex: -1,
    });
  }
  return {
    nets,
    comps,
    fpDefKeys,
    note: `objects16: explicit nets=${nets.length} placed=${comps.length} definitions=${fpDefKeys.size}`,
  };
}

export { DEG };
