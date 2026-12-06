/** Allegro string table (AllegroStrings.cpp). Sparse ids, 4-byte aligned records. */

import { u32 } from "./buf.js";

const kStringOff = 0x1200;

function bytesOk(raw: Buffer): boolean {
  for (const byte of raw) {
    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0d && byte !== 0x0a) return false;
  }
  return true;
}

/**
 * @returns object-area start. On failure the map is empty and objectStart is data.length.
 */
export function readStringTable(data: Buffer): {
  names: Map<number, string>;
  objectStart: number;
} {
  const fail = () => ({ names: new Map<number, string>(), objectStart: data.length });
  let pos = kStringOff;
  if (pos + 4 > data.length) return fail();
  const magic = u32(data, 0) & 0xffffff00;
  const countAt = magic >= 0x00150000 ? 0x34 : 0x194;
  if (countAt + 4 > data.length) return fail();
  const count = u32(data, countAt);
  if (
    magic < 0x00130000 ||
    magic > 0x00160100 ||
    count > Math.floor((data.length - pos) / 8)
  ) {
    return fail();
  }
  const parsed = new Map<number, string>();
  for (let i = 0; i < count; i++) {
    if (pos + 5 > data.length) return fail();
    const id = u32(data, pos);
    if (parsed.has(id)) return fail();
    const end = data.indexOf(0, pos + 4);
    if (end < 0) return fail();
    const raw = data.subarray(pos + 4, end);
    if (!bytesOk(raw)) return fail();
    parsed.set(id, raw.toString("latin1"));
    pos = (end + 4) & ~3;
  }
  return { names: parsed, objectStart: pos };
}
