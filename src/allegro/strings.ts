/** Allegro string table (AllegroStrings.cpp). Sparse ids, 4-byte aligned records. */

import { u32 } from "./buf.js";
import { isLayout142 } from "./layout25.js";

const kStringOff = 0x1200;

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
    (!isLayout142(magic) && magic < 0x00120000) ||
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
    // 表项以 NUL 结束。AL0224 的 id 1311 正文是 `0\x10`，控制字节仍是源字符串。
    parsed.set(id, raw.toString("latin1"));
    pos = (end + 4) & ~3;
  }
  return { names: parsed, objectStart: pos };
}
