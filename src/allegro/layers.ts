/** ETCH layer list (AllegroLayerMap.cpp) and V5 conductor ids. */

import { isLayout142, isLayout15 } from "./layout25.js";
import { u32 } from "./buf.js";
import { mmToStore } from "../kicad/layers.js";

export { mmToStore };

export function copperLayerId(layerIndex: number, copperCount: number): number {
  const copper = Math.max(2, copperCount);
  const first = 0;
  const last = first + copper - 1;
  if (layerIndex <= 0) return first;
  if (layerIndex >= copper - 1) return last;
  return first + layerIndex;
}

/**
 * Explicit ETCH subclass names for supported magics.
 * Unsupported versions return [] without error. Structural errors throw.
 *
 * 16.0 (`0x130200`), 16.2 (`0x130400`) and 16.3 (`0x130c00`) store inline 32-byte ETCH names.
 * 16.5/16.6 keep the same +0x45c tail key with 12-byte string-table entries.
 */
/** Explicit ETCH subclass entry (12-byte: name key + flags + reserved). */
export type EtchLayerEntry = {
  name: string;
  /** Allegro ETCH attribute word (entry +4). */
  flags: number;
  /**
   * Cadence CONDUCTOR vs PLANE: ETCH flags bit 0x8000 set → conductor/signal;
   * clear → plane (matches audit stackup TYPE on 04/06/08/10/46).
   */
  layerType: "signal" | "plane";
};

/**
 * Decode ETCH layer-type flag. Bit 0x8000 marks CONDUCTOR; absent → PLANE.
 * Outer TOP/BOTTOM also carry 0x8000 (and extra role bits).
 */
export function etchLayerTypeFromFlags(flags: number): "signal" | "plane" {
  return flags & 0x8000 ? "signal" : "plane";
}

/** 14.2/15.x class tables use `00 a8 NN 00` plus 32-byte inline names, not the 16.x `0x2A` key. */
function readEtchLayerEntries15(data: Buffer): EtchLayerEntry[] {
  const hits: EtchLayerEntry[][] = [];
  for (let at = 0x1200; at + 4 + 2 * 36 <= data.length; at += 4) {
    if (data[at] !== 0 || data[at + 1] !== 0xa8 || data[at + 3] !== 0) continue;
    const count = data[at + 2]!;
    if (count < 2 || count > 64 || at + 4 + count * 36 > data.length) continue;
    const parsed: EtchLayerEntry[] = [];
    const seen = new Set<string>();
    let valid = true;
    for (let i = 0; i < count; i++) {
      const off = at + 4 + i * 36;
      const name = data.subarray(off, off + 32).toString("latin1").replace(/\0[\s\S]*$/, "").trim();
      if (!name || seen.has(name)) {
        valid = false;
        break;
      }
      seen.add(name);
      const flags = u32(data, off + 32);
      parsed.push({ name, flags, layerType: etchLayerTypeFromFlags(flags) });
    }
    if (!valid || parsed[0]?.name !== "TOP" || parsed[parsed.length - 1]?.name !== "BOTTOM") continue;
    hits.push(parsed);
  }
  if (hits.length !== 1) throw new Error("ETCH 显式层列表缺失");
  return hits[0]!;
}

/** Full ETCH table with per-layer flags; empty when magic unsupported. */
export function readEtchLayerEntries(
  data: Buffer,
  names: Map<number, string>,
  objectStart: number,
): EtchLayerEntry[] {
  if (data.length < 4) throw new Error("Allegro 头部截断");
  const magic = u32(data, 0) & 0xffffff00;
  if (isLayout142(magic) || isLayout15(magic)) return readEtchLayerEntries15(data);
  // 16.0/16.2/16.3 keep 32-byte inline names; 16.5/16.6 share the 12-byte keyed layout.
  const inlineNames = magic === 0x00130200 || magic === 0x00130400 || magic === 0x00130c00;
  const v166 = magic === 0x00131500 || magic === 0x00131000;
  const v172 = magic >= 0x00140400 && magic <= 0x00140700;
  const v174 = magic === 0x00140900 || magic === 0x00140e00 || magic === 0x00141500;
  const v18 = magic >= 0x00150000 && magic <= 0x00160100;
  if (!inlineNames && !v166 && !v172 && !v174 && !v18) return [];
  const entries = inlineNames || v166 || v172 ? 4 : 8;
  const entrySize = inlineNames ? 36 : 12;
  if (objectStart < 0x1200 || objectStart > data.length || objectStart % 4) {
    throw new Error("Allegro 对象区边界无效");
  }
  if (0x45c + 4 > data.length) throw new Error("Allegro 头部截断");
  const key = u32(data, 0x45c);
  let found = -1;
  let count = 0;
  for (let at = objectStart; at + 12 <= data.length; at += 4) {
    const tag = u32(data, at);
    if ((tag & 0xffff) !== 0x2a) continue;
    const size = tag >>> 16;
    const tail = at + entries + size * entrySize;
    if (!size || tail + 4 > data.length) continue;
    if (u32(data, tail) !== key) continue;
    if (found >= 0) throw new Error("ETCH 层引用存在多个候选");
    found = at;
    count = size;
  }
  if (!key || found < 0) throw new Error("ETCH 显式层列表缺失");
  const parsed: EtchLayerEntry[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < count; i++) {
    const off = found + entries + i * entrySize;
    const name = inlineNames
      ? data.subarray(off, off + 32).toString("latin1").replace(/\0[\s\S]*$/, "").trim()
      : (names.get(u32(data, off)) ?? "").trim();
    const flags = u32(data, off + (inlineNames ? 32 : 4));
    if (!name || seen.has(name)) {
      throw new Error(`ETCH 层名缺失或重复：${name || i}`);
    }
    seen.add(name);
    parsed.push({
      name,
      flags,
      layerType: etchLayerTypeFromFlags(flags),
    });
  }
  return parsed;
}

/**
 * 头部 class 子类名表（0x2A）：header+0x434 = BOARD GEOMETRY（class 1），+8 递增每 class。
 * 记录 subclass 字节即条目序号。16.3 条目为内联 32 字节名称 + 4 字节属性；
 * 16.6+ 条目为 12 字节、首 u32 为名字符串键；其它版本返回 []。
 */
function readClassSubNames(
  data: Buffer,
  names: Map<number, string>,
  objectStart: number,
  layerClass: 1 | 4 | 7 | 9,
): string[] {
  const magic = u32(data, 0) & 0xffffff00;
  const inlineNames = magic === 0x00130200 || magic === 0x00130400 || magic === 0x00130c00;
  const v166 = magic === 0x00131500 || magic === 0x00131000;
  const v172 = magic >= 0x00140400 && magic <= 0x00140700;
  const v174 = magic === 0x00140900 || magic === 0x00140e00 || magic === 0x00141500;
  const v18 = magic >= 0x00150000 && magic <= 0x00160100;
  if (!inlineNames && !v166 && !v172 && !v174 && !v18) return [];
  const entries = inlineNames || v166 || v172 ? 4 : 8;
  const entrySize = inlineNames ? 36 : 12;
  const headerOffset = 0x434 + (layerClass - 1) * 8;
  if (headerOffset + 4 > data.length) return [];
  const key = u32(data, headerOffset);
  if (!key) return [];
  let found = -1;
  let count = 0;
  for (let at = objectStart; at + 12 <= data.length; at += 4) {
    const tag = u32(data, at);
    if ((tag & 0xffff) !== 0x2a) continue;
    const size = tag >>> 16;
    const tail = at + entries + size * entrySize;
    if (!size || tail + 4 > data.length) continue;
    if (u32(data, tail) !== key) continue;
    if (found >= 0) return [];
    found = at;
    count = size;
  }
  if (found < 0) return [];
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const off = found + entries + i * entrySize;
    out.push(inlineNames
      ? data.subarray(off, off + 32).toString("latin1").replace(/\0[\s\S]*$/, "").trim()
      : (names.get(u32(data, off)) ?? "").trim());
  }
  return out;
}

/** BOARD GEOMETRY 子类名，保留源序号。 */
export function readBoardGeometrySubNames(data: Buffer, names: Map<number, string>, objectStart: number): string[] {
  return readClassSubNames(data, names, objectStart, 1);
}

/** DRAWING FORMAT 子类名，用于源图元到正式层的精确映射。 */
export function readDrawingFormatSubNames(data: Buffer, names: Map<number, string>, objectStart: number): string[] {
  return readClassSubNames(data, names, objectStart, 4);
}

export function readEtchLayers(
  data: Buffer,
  names: Map<number, string>,
  objectStart: number,
): string[] {
  return readEtchLayerEntries(data, names, objectStart).map((e) => e.name);
}

/**
 * Conservative ETCH subclass heuristic (avoid net names GND1/SIG10…).
 * Prefer ETCH/-prefixed titles; else TOP/BOTTOM/INNER/Lnn/role-only names.
 */
function looksEtchLayerName(raw: string, fromEtchPrefix: boolean): boolean {
  const s = raw.trim();
  if (!s || s.length > 48) return false;
  if (/[#.]/.test(s)) return false;
  const lower = s.toLowerCase();
  if (lower === "top" || lower === "bottom") return true;
  if (lower.startsWith("inner")) {
    return lower.length === 5 || (lower.length > 5 && lower[5]! >= "0" && lower[5]! <= "9");
  }
  // L02_GND / L1-TOP / LYR01_TOP — layer index in the name
  if (/^l(yr)?\d+[-_]/i.test(lower)) return true;
  // Bare role names only (no digit suffix — those are usually nets).
  if (
    lower === "power" ||
    lower === "pwr" ||
    lower === "plane" ||
    lower === "signal" ||
    lower === "dummy" ||
    lower === "gnd" ||
    lower === "ground"
  ) {
    return true;
  }
  // With ETCH/ prefix, allow ROLE+digit (ETCH/SIG1) but still reject long net-like tokens.
  if (fromEtchPrefix && /^(power|pwr|plane|sig|signal|dummy|gnd|ground)\d{1,2}$/i.test(lower)) {
    return true;
  }
  return false;
}

/**
 * String-table ETCH name fallback when the explicit +0x45c table is unsupported.
 */
export function fallbackEtchLayersFromNames(names: Map<number, string>): string[] {
  const collect = (etchOnly: boolean): string[] => {
    let top = "";
    let bottom = "";
    const inners: Array<{ num: number; name: string }> = [];
    const mid: string[] = [];
    const seen = new Set<string>();
    for (const raw0 of names.values()) {
      const orig = (raw0 ?? "").trim();
      const fromEtch = orig.toUpperCase().startsWith("ETCH/");
      if (etchOnly && !fromEtch) continue;
      let raw = fromEtch ? orig.slice(5).trim() : orig;
      if (!looksEtchLayerName(raw, fromEtch)) continue;
      const key = raw.toUpperCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const lower = raw.toLowerCase();
      if (lower === "top") top = raw;
      else if (lower === "bottom") bottom = raw;
      else if (lower.startsWith("inner")) {
        let num = 0;
        for (let i = 5; i < lower.length && lower[i]! >= "0" && lower[i]! <= "9"; i++) {
          num = num * 10 + (lower.charCodeAt(i) - 48);
        }
        inners.push({ num, name: raw });
      } else mid.push(raw);
    }
    inners.sort((a, b) => a.num - b.num || a.name.localeCompare(b.name));
    mid.sort((a, b) => a.localeCompare(b));
    const out: string[] = [];
    if (top) out.push(top);
    for (const x of inners) out.push(x.name);
    for (const x of mid) out.push(x);
    if (bottom) out.push(bottom);
    return out;
  };
  // Prefer explicit ETCH/ titles; fall back to TOP/BOTTOM/INNER/Lnn only.
  const etched = collect(true);
  if (etched.length >= 2) return etched;
  const loose = collect(false);
  return loose.length >= 2 ? loose : [];
}

/**
 * Modal padstack copper-slot count (word@+48 hi) — used when ETCH names are absent
 * (Native16 pre-16.6). Prefers the most common count (board layer count); max alone
 * is polluted by odd multi-slot stacks. Returns 0 if none found.
 */
export function peekCopperCountFromPadstacks(data: Buffer, objectStart: number): number {
  const hist = new Map<number, number>();
  for (let at = objectStart; at + 80 <= data.length; at += 4) {
    const head = u32(data, at);
    if ((head & 255) !== 0x1c) continue;
    if (((head >>> 8) & 255) > 2) continue;
    const key = u32(data, at + 4);
    if (!key) continue;
    const count = u32(data, at + 48) >>> 16;
    if (count >= 2 && count <= 32) hist.set(count, (hist.get(count) ?? 0) + 1);
  }
  let best = 0;
  let bestN = 0;
  for (const [count, n] of hist) {
    if (n > bestN || (n === bestN && count > best)) {
      best = count;
      bestN = n;
    }
  }
  return best;
}

/** Synthetic TOP / L2… / BOTTOM names when only a copper count is known. */
export function syntheticEtchLayerNames(count: number): string[] {
  const n = Math.max(2, Math.min(32, count | 0));
  if (n === 2) return ["TOP", "BOTTOM"];
  const out = ["TOP"];
  for (let i = 2; i < n; i++) out.push(`L${i}`);
  out.push("BOTTOM");
  return out;
}

/** MANUFACTURING 的附加绘图也要按本板子类序号校验。 */
export function readManufacturingSubNames(data: Buffer, names: Map<number,string>, start: number): string[] {
  return readClassSubNames(data,names,start,7);
}

/** PACKAGE GEOMETRY 的附加绘图子类逐板编号。 */
export function readPackageSubNames(data: Buffer, names: Map<number,string>, start: number): string[] {
  return readClassSubNames(data,names,start,9);
}
