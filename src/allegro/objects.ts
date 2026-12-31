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
    this.linkStatusNets();
    this.definitions();
  }

  word(at: number): number {
    return u32(this.data, at);
  }

  find(type: number, key: number): number {
    const group = this.records.get(type);
    if (!group) return -1;
    const item = group.get(key);
    if (!item || item.length === 0) return -1;
    if (item.length === 1) return item[0]!;
    // 歧义键：FP/PIN 链上同 key 可能有多偏移；取头字段仍合法的候选，避免整链断掉。
    if (type === 0x2d || type === 0x32) {
      for (const at of item) {
        const head = this.word(at);
        if ((head & 255) === type && ((head >>> 8) & 255) <= 2) return at;
      }
    }
    return -1;
  }

  netName(branch: number): string {
    const at = this.find(4, branch);
    if (at < 0) return "";
    const netAt = this.find(0x1b, this.word(at + 12));
    if (netAt < 0) return "";
    return this.names.get(this.word(netAt + 12)) ?? "";
  }

  // 0x21b 与普通 NET 同链。只发布从头部首键可达、且全链回到哨兵的记录。
  private linkStatusNets(): void {
    const extra = this.records.get(0x21b) ?? new Map<number, number[]>();
    this.records.delete(0x21b);
    const nets = this.records.get(0x1b) ?? new Map<number, number[]>();
    const sentinel = this.word(0x64);
    let key = this.word(0x68);
    const seen = new Set<number>();
    while (key && key !== sentinel && !seen.has(key)) {
      if (extra.has(key) && nets.has(key)) return;
      const offsets = extra.get(key) ?? nets.get(key);
      if (offsets?.length !== 1) return;
      seen.add(key);
      key = this.word(offsets[0]! + 8);
    }
    // 断链、循环及链外同值载荷均不能扩大网络集合。
    if (!sentinel || key !== sentinel) return;
    for (const [id, offsets] of extra) if (seen.has(id)) nets.set(id, offsets);
    this.records.set(0x1b, nets);
    // NET +20 的值 4 与 +24 首分支键可能被扫描成同键 BRANCH。只排除已验证 NET 内的载荷。
    const branches = this.records.get(4);
    if (!branches) return;
    for (const id of seen) {
      const net = nets.get(id)![0]!;
      const first = this.word(net + 24), offsets = branches.get(first);
      if (this.word(net + 20) !== 4 || !offsets?.includes(net + 20)) continue;
      const outside = offsets.filter(at => at !== net + 20);
      // 真分支必须由 +12 回指本网络。其余重键仍交给 find 拒绝。
      if (outside.length === 1 && this.word(outside[0]! + 12) !== id) outside.length = 0;
      branches.set(first, outside);
    }
  }

  private indexAt(at: number): void {
    const head = this.word(at);
    // 带状态的网络头先与普通记录隔离，名称键和头部链都要有效。
    const type = head === 0x21b ? head : head & 255;
    const key = this.word(at + 4);
    if (key === 0) return;
    let valid = false;
    if (type === 0x2d || type === 0x32) valid = ((head >>> 8) & 255) <= 2;
    else if (type === 0x33) {
      valid = ((head >>> 16) & 255) === 0x12 && ((head >>> 8) & 255) <= 2;
    } else if ((head & 65535) === type) {
      if (type === 7) valid = this.names.has(this.word(at + 20));
      if (type === 0x1b || type === 0x21b) valid = this.names.has(this.word(at + 12));
      if (type === 0x2b || type === 0x0d) valid = this.names.has(this.word(at + 8));
      if (type === 4) valid = this.word(at + 12) !== 0;
      if (type === 0x1c) {
        const count = this.word(at + 48) >>> 16;
        // count==0 的具名栈（如 NULL）没有铜层，仍须能被引脚引用解析到。
        valid = this.names.has(this.word(at + 12)) && count <= 256;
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
      // 已验证的 place 仍发布：尾端歧义键/断链不应整链丢弃（30 SM-7351-RES-0402 曾丢 663）。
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
      // 空名 NET 仍是合法对象：BRANCH/TRACK 挂在它下面。丢掉会漏 ETCH 铜（50 S1 1.016 mm）。
      const name = index.names.get(index.word(at + 12)) ?? "";
      nets.push({ key, name });
    }
  }

  const comps: AllegroComp[] = [];
  const fpDefKeys = new Set<number>();
  // 全部 FDEF(0x2b) 键都屏蔽 SHAPE 父链：未放置的定义铜是封装模板，
  // 不能当板级 ETCH（09：CHASIS_GND 挂孤儿 FDEF → 近原点伪 pour 撑爆 ROI）。
  const fdefs = index.records.get(0x2b);
  if (fdefs) {
    for (const defKey of fdefs.keys()) {
      if (defKey) fpDefKeys.add(defKey);
    }
  }
  const keys = [...index.owners.keys()].sort((a, b) => a - b);
  for (const key of keys) {
    const at = index.find(0x2d, key);
    if (at < 0) continue;
    const compAt = index.find(7, index.word(at + 12));
    const defKey = index.owners.get(key) ?? 0;
    if (defKey) fpDefKeys.add(defKey);
    if (compAt < 0 || index.word(compAt + 12) !== key) continue;
    const refdes = index.names.get(index.word(compAt + 20)) ?? "";
    if (!refdes) continue;
    const defAt = index.find(0x2b, defKey);
    const onBottom = (index.word(at) >>> 16) === 1;
    comps.push({
      key,
      componentKey: index.word(compAt + 4),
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
