import type { CurvePoint, CurveRing } from "../../geometry/curveTypes";

/** 与 V5 CopperRingCodec 相同的 PCBRING1 小端整数及 FNV-1a 合同。 */
export class CopperRingCodec {
  private checksum(data: Buffer) {
    // FNV-1a 的乘数为 2^40 + 435。低字乘积小于 2^41，可精确取得向高字的进位。
    let hi = 0xcbf29ce4, lo = 0x84222325;
    for (let i = 0; i < data.length; i++) {
      if (i >= 16 && i < 24) continue;
      const word = (lo ^ data[i]) >>> 0;
      const product = word * 435;
      hi = (Math.imul(hi, 435) + (word << 8) + Math.floor(product / 0x100000000)) >>> 0;
      lo = product >>> 0;
    }
    return (BigInt(hi) << 32n) | BigInt(lo);
  }
  bytes(raw: unknown): Buffer {
    if (raw instanceof Uint8Array) return Buffer.from(raw);
    if (typeof raw === "string") return Buffer.from(raw.replace(/^\\b/, "").trim(), "base64");
    if (raw == null) return Buffer.alloc(0);
    throw new Error("copper.ring_payload_type");
  }
  private checkedCount(data: Buffer) {
    if (data.length < 72 || (data.length - 24) % 16 || data.toString("latin1", 0, 8) !== "PCBRING1")
      throw new Error("copper.ring_payload_size");
    const count = (data.length - 24) / 16;
    if (data.readBigUInt64LE(8) !== BigInt(count) || data.readBigUInt64LE(16) !== this.checksum(data))
      throw new Error("copper.ring_payload_checksum");
    return count;
  }
  decode(raw: unknown): CurvePoint[] {
    const data = this.bytes(raw);
    const count = this.checkedCount(data);
    return Array.from({ length: count }, (_, index) => {
      const x = Number(data.readBigInt64LE(24 + index * 16)), y = Number(data.readBigInt64LE(32 + index * 16));
      if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) throw new Error("copper.ring_coordinate_range");
      return { x, y };
    });
  }

  // 发布前已经校验过有向闭环和 32 位整数坐标。按 PCBRING1 写 64 位符号扩展，
  // 不为每个顶点创建 BigInt 或临时点数组。其他来源仍用通用的 encode。
  encodeRing(ring: CurveRing): Buffer {
    const data = this.allocate(ring.length);
    for (let i = 0, offset = 24; i < ring.length; i++, offset += 16) {
      const { x, y } = ring[i].a;
      if (x !== (x | 0) || y !== (y | 0)) throw new Error("copper.ring_coordinate_range");
      data.writeInt32LE(x, offset);
      data.writeInt32LE(x >> 31, offset + 4);
      data.writeInt32LE(y, offset + 8);
      data.writeInt32LE(y >> 31, offset + 12);
    }
    data.writeBigUInt64LE(this.checksum(data), 16);
    return data;
  }

  // 独立从 SQLite 返回的 BLOB 读回。比较完整 64 位值和顺序，不能仅比较校验和。
  verifyRing(raw: unknown, ring: CurveRing): boolean {
    if (!(raw instanceof Uint8Array)) return false;
    const data = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
    if (this.checkedCount(data) !== ring.length) return false;
    for (let i = 0, offset = 24; i < ring.length; i++, offset += 16) {
      const { x, y } = ring[i].a;
      if (data.readInt32LE(offset) !== x || data.readInt32LE(offset + 4) !== (x >> 31) ||
          data.readInt32LE(offset + 8) !== y || data.readInt32LE(offset + 12) !== (y >> 31)) return false;
    }
    return true;
  }

  private allocate(count: number) {
    if (count < 3 || count > (0x7fffffff - 24) / 16) throw new Error("copper.ring_payload_size");
    const data = Buffer.alloc(24 + count * 16);
    data.write("PCBRING1", 0, "ascii");
    data.writeBigUInt64LE(BigInt(count), 8);
    return data;
  }
  encode(points: CurvePoint[]): Buffer {
    const data = this.allocate(points.length);
    points.forEach((p, index) => {
      if (!Number.isSafeInteger(p.x) || !Number.isSafeInteger(p.y)) throw new Error("copper.ring_coordinate_range");
      data.writeBigInt64LE(BigInt(p.x), 24 + index * 16);
      data.writeBigInt64LE(BigInt(p.y), 32 + index * 16);
    });
    data.writeBigUInt64LE(this.checksum(data), 16);
    return data;
  }
}
