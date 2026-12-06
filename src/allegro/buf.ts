/** Little-endian readers for Allegro `.brd` buffers. Out of range reads return 0. */

export function u32(data: Buffer, at: number): number {
  if (at < 0 || at + 4 > data.length) return 0;
  return data.readUInt32LE(at);
}

export function i32(data: Buffer, at: number): number {
  if (at < 0 || at + 4 > data.length) return 0;
  return data.readInt32LE(at);
}

export function f32(data: Buffer, at: number): number {
  if (at < 0 || at + 4 > data.length) return 0;
  return data.readFloatLE(at);
}

/**
 * Allegro ARC stores each IEEE double with the high 32-bit word first
 * (each word itself little-endian). Three consecutive fields: cx, cy, radius.
 */
export function readArcTriple(
  data: Buffer,
  offset: number,
): { x: number; y: number; r: number } | null {
  if (offset < 0 || offset + 24 > data.length) return null;
  const values = [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const high = data.readUInt32LE(offset + i * 8);
    const low = data.readUInt32LE(offset + i * 8 + 4);
    const bits = (BigInt(high) << 32n) | BigInt(low);
    const tmp = Buffer.allocUnsafe(8);
    tmp.writeBigUInt64LE(bits);
    const value = tmp.readDoubleLE(0);
    if (!Number.isFinite(value)) return null;
    values[i] = value;
  }
  if (!(values[2]! > 0)) return null;
  return { x: values[0]!, y: values[1]!, r: values[2]! };
}
