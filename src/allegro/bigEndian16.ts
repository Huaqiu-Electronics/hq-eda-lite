/** Allegro 16.0 大端 BOARD。只在内存中统一字段字节序，后续几何共用 Native16。 */
import { AllegroImportError } from "./types.js";

const strings = 0x1200;
const fixed = new Map<number, number>([
  [0x01,80], [0x04,20], [0x05,60], [0x06,36], [0x07,40], [0x08,24], [0x09,44],
  [0x0d,40], [0x0e,60], [0x0f,56], [0x10,32], [0x11,24], [0x12,24], [0x14,32],
  [0x15,40], [0x16,40], [0x17,40], [0x1b,56], [0x1d,728], [0x1f,992], [0x23,68],
  [0x24,52], [0x26,20], [0x28,68], [0x2b,68], [0x2c,36], [0x2d,64], [0x2e,36],
  [0x30,44], [0x32,76], [0x33,72], [0x35,124], [0x3c,20],
]);
// 0x36 先存容量，随后是实际项数；空槽也占完整记录。
const tableStride = new Map([[3,32], [6,208], [8,32], [11,1016], [15,20]]);

export function isBigEndian16(data: Buffer): boolean {
  // 两个 16 位版本字段独立编码，版本槽仍是原始字节串。
  return data.length >= 0x100 && data.readUInt32BE(0) === 0x02000013 && data.readUInt32BE(8) === 1 &&
    /^(?:all|bat|dbd)v16-0/.test(data.toString("latin1", 0xf8, 0x100));
}

function invalid(at: number): never {
  throw new AllegroImportError("Allegro 16.0 大端记录不支持或不完整，偏移 0x" + at.toString(16));
}

function aligned(n: number): number {
  return Math.ceil(n / 4) * 4;
}

/** 逐条按头字段前进，不能在字符串和坐标内猜测下一个对象头。 */
function recordSize(raw: Buffer, at: number, tag: number): number {
  const word = (offset: number) => at + offset + 4 <= raw.length ? raw.readUInt32BE(at + offset) : invalid(at);
  const sub = raw.readUInt16BE(at + 2);
  switch (tag) {
    case 0x03: {
      const field = word(12);
      switch (field >>> 24) {
        case 0x64: case 0x66: case 0x67: case 0x6a: return 20;
        case 0x65: return 16;
        case 0x68: return 16 + aligned(field & 0xffff);
        case 0x69: return 24;
        default: return invalid(at);
      }
    }
    // PADSTACK 的槽长 28 字节，最后一个槽不含尾部的保留字。
    case 0x1c: return 360 + 84 * (word(48) & 0xffff);
    case 0x21: return word(4);
    case 0x2a: return 8 + 36 * sub;
    case 0x31: return 24 + aligned(word(20) & 0xffff);
    case 0x36: return 28 + word(12) * (tableStride.get(sub) ?? invalid(at));
    case 0x37: return 28 + word(16) * 4;
    default: return fixed.get(tag) ?? invalid(at);
  }
}

function reverseBits(n: number): number {
  let out = 0;
  for (let i = 0; i < 8; i++) out = (out << 1) | ((n >>> i) & 1);
  return out;
}

/** 先按 32 位字段读入，再还原混合结构里的短整数、内联名和位域。 */
function convertRecord(raw: Buffer, data: Buffer, at: number, tag: number, size: number): void {
  const keep = (offset: number, n: number) => raw.copy(data, at + offset, at + offset, at + offset + n);
  const half = (offset: number) => data.writeUInt16LE(raw.readUInt16BE(at + offset), at + offset);
  data.subarray(at, at + size).swap32();
  half(0);
  // 大部分类别、子类是独立的两个字节。计数、表号等则是一个短整数。
  if ([3, 0x21, 0x2a, 0x36].includes(tag)) half(2);
  else keep(2, 2);
  if (tag === 0x03 && raw[at + 12] === 0x68) keep(16, size - 16);
  if (tag === 0x0f) keep(12, 32);
  if (tag === 0x1c) {
    keep(40, 8);
    half(48);
    half(50);
    // 技术槽和铜槽的图元类型在首字节，尺寸和引用仍为完整的四字节字段。
    for (let p = 0x54; p + 24 <= size; p += 28) keep(p, 4);
  }
  if (tag === 0x2a) {
    for (let p = 4; p + 36 <= size - 4; p += 36) {
      keep(p, 36);
      // 导体序号不变，信号层标志在大端位域的最低位。
      for (let k = 33; k < 36; k++) data[at + p + k] = reverseBits(raw[at + p + k]!);
    }
  }
  if (tag === 0x30) {
    half(20);
    keep(22, 2);
  }
  if (tag === 0x31) {
    // 文字属性和含 NUL 的字节数各占一个短整数，不能交换二者位置。
    half(20);
    half(22);
    keep(24, size - 24);
  }
}

/** 仅接受源计数和结束标记同时成立的完整对象流，不修改源文件或摘要输入。 */
export function decodeBigEndian16(raw: Buffer): Buffer {
  if (!isBigEndian16(raw) || raw.length < strings + 4) return invalid(0);
  const count = raw.readUInt32BE(0x14), names = raw.readUInt32BE(0x194);
  if (count < names || count > Math.floor((raw.length - strings) / 8)) return invalid(0x14);
  const data = Buffer.from(raw);
  data.subarray(0, strings).swap32();
  data.writeUInt32LE(0x00130200, 0); // 版本号由两个独立短整数构成。
  raw.copy(data, 0xf8, 0xf8, 0x134);
  raw.copy(data, 0x180, 0x180, 0x184);
  let at = strings;
  // 字符串表只有身份键需要换序，字符串以 NUL 结束并按四字节对齐。
  for (let i = 0; i < names; i++) {
    if (at + 5 > raw.length) return invalid(at);
    data.writeUInt32LE(raw.readUInt32BE(at), at);
    const end = raw.indexOf(0, at + 4);
    if (end < 0) return invalid(at);
    at = aligned(end + 1);
  }
  for (let i = names; i < count; i++) {
    if (at + 8 > raw.length) return invalid(at);
    const tag = raw.readUInt16BE(at);
    const size = recordSize(raw, at, tag);
    if (size < 8 || size % 4 || at + size > raw.length) return invalid(at);
    convertRecord(raw, data, at, tag, size);
    at += size;
  }
  // 结束符后的附属数据不属于对象流，保留原始字节。
  if (at + 4 > raw.length || raw.readUInt32BE(at) !== 0x00270000) return invalid(at);
  data.writeUInt32LE(0x27, at);
  return data;
}
