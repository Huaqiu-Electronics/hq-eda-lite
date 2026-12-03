/**
 * SQLite RTree 节点的 big-endian 单元编码。
 * 坐标按 float32 向外取整，避免 double→float 截断后查询漏命中。
 */
import { RTREE_CELL_BYTES, RTreeError } from "./types";

const scratch = new DataView(new ArrayBuffer(4));

export function toFloat32(value: number): number {
  scratch.setFloat32(0, value, true);
  return scratch.getFloat32(0, true);
}

function bitsOfFloat32(value: number): number {
  scratch.setFloat32(0, value, true);
  return scratch.getUint32(0, true);
}

function float32FromBits(bits: number): number {
  scratch.setUint32(0, bits >>> 0, true);
  return scratch.getFloat32(0, true);
}

/** std::nextafterf */
export function nextAfterF(x: number, y: number): number {
  if (Number.isNaN(x) || Number.isNaN(y)) return NaN;
  const xf = toFloat32(x);
  const yf = toFloat32(y);
  if (xf === yf) return yf;
  if (xf === 0) {
    const minSub = float32FromBits(1);
    return yf > 0 ? minSub : -minSub;
  }
  let bits = bitsOfFloat32(xf);
  const towardPosInf = yf > xf;
  if (xf > 0) bits = towardPosInf ? bits + 1 : bits - 1;
  else bits = towardPosInf ? bits - 1 : bits + 1;
  return float32FromBits(bits);
}

export function rtreeValueDown(value: number): number {
  let f = toFloat32(value);
  if (f > value) f = nextAfterF(f, Number.NEGATIVE_INFINITY);
  return f;
}

export function rtreeValueUp(value: number): number {
  let f = toFloat32(value);
  if (f < value) f = nextAfterF(f, Number.POSITIVE_INFINITY);
  return f;
}

export function getBE16(buf: Buffer, offset: number): number {
  return ((buf[offset]! << 8) | buf[offset + 1]!) & 0xffff;
}

export function putBE16(buf: Buffer, offset: number, value: number): void {
  buf[offset] = (value >> 8) & 0xff;
  buf[offset + 1] = value & 0xff;
}

export function getBE64(buf: Buffer, offset: number): number {
  let u = 0n;
  for (let i = 0; i < 8; i++) u = (u << 8n) | BigInt(buf[offset + i]!);
  if (u > 0x7fffffffffffffffn) u -= 0x10000000000000000n;
  if (u > BigInt(Number.MAX_SAFE_INTEGER) || u < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new RTreeError(`RTree id exceeds JS safe integer: ${u.toString()}`);
  }
  return Number(u);
}

export function putBE64(buf: Buffer, offset: number, value: number): void {
  if (!Number.isSafeInteger(value)) {
    throw new RTreeError(`RTree integer out of range: ${value}`);
  }
  let u = BigInt(value);
  if (u < 0n) u += 0x10000000000000000n;
  for (let i = 0; i < 8; i++) {
    buf[offset + i] = Number((u >> BigInt(56 - 8 * i)) & 0xffn);
  }
}

export function getBEF32(buf: Buffer, offset: number): number {
  return buf.readFloatBE(offset);
}

export function putBEF32(buf: Buffer, offset: number, value: number): void {
  buf.writeFloatBE(value, offset);
}

/** Morton 码：低 16 位 x/y 交错，x 在偶数位。 */
export function mortonInterleave(x: number, y: number): number {
  let code = 0;
  for (let bit = 0; bit < 16; bit++) {
    code |= ((x >>> bit) & 1) << (2 * bit);
    code |= ((y >>> bit) & 1) << (2 * bit + 1);
  }
  return code >>> 0;
}

export interface RTreeCell {
  id: number;
  minx: number;
  maxx: number;
  miny: number;
  maxy: number;
}

export function readNodeHeader(blob: Buffer): { depth: number; cellCount: number } {
  if (blob.length < 4) return { depth: 0, cellCount: 0 };
  return { depth: getBE16(blob, 0), cellCount: getBE16(blob, 2) };
}

export function readCells(blob: Buffer): RTreeCell[] {
  if (blob.length < 4) return [];
  const count = getBE16(blob, 2);
  const cells: RTreeCell[] = [];
  for (let c = 0; c < count; c++) {
    const off = 4 + c * RTREE_CELL_BYTES;
    if (off + RTREE_CELL_BYTES > blob.length) break;
    cells.push({
      id: getBE64(blob, off),
      minx: getBEF32(blob, off + 8),
      maxx: getBEF32(blob, off + 12),
      miny: getBEF32(blob, off + 16),
      maxy: getBEF32(blob, off + 20),
    });
  }
  return cells;
}

export function writeCell(buf: Buffer, offset: number, id: number, minx: number, maxx: number, miny: number, maxy: number): void {
  putBE64(buf, offset, id);
  putBEF32(buf, offset + 8, minx);
  putBEF32(buf, offset + 12, maxx);
  putBEF32(buf, offset + 16, miny);
  putBEF32(buf, offset + 20, maxy);
}
