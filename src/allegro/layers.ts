/** ETCH layer list (AllegroLayerMap.cpp) and V5 conductor ids. */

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
 */
export function readEtchLayers(
  data: Buffer,
  names: Map<number, string>,
  objectStart: number,
): string[] {
  if (data.length < 4) throw new Error("Allegro 头部截断");
  const magic = u32(data, 0) & 0xffffff00;
  const v166 = magic === 0x00131500;
  const v172 = magic >= 0x00140400 && magic <= 0x00140700;
  const v174 = magic === 0x00140900 || magic === 0x00140e00 || magic === 0x00141500;
  const v18 = magic >= 0x00150000 && magic <= 0x00160100;
  if (!v166 && !v172 && !v174 && !v18) return [];
  const entries = v166 || v172 ? 4 : 8;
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
    const tail = at + entries + size * 12;
    if (!size || tail + 4 > data.length) continue;
    if (u32(data, tail) !== key) continue;
    if (found >= 0) throw new Error("ETCH 层引用存在多个候选");
    found = at;
    count = size;
  }
  if (!key || found < 0) throw new Error("ETCH 显式层列表缺失");
  const parsed: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < count; i++) {
    const nameId = u32(data, found + entries + i * 12);
    const name = (names.get(nameId) ?? "").trim();
    if (!name || seen.has(name)) {
      throw new Error(`ETCH 层名缺失或重复：${nameId}`);
    }
    seen.add(name);
    parsed.push(name);
  }
  return parsed;
}
