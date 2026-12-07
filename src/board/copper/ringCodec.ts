import type { CurvePoint } from "../../geometry/curveTypes";

/** 与 V5 CopperRingCodec 相同的 PCBRING1 小端整数及 FNV-1a 合同。 */
export class CopperRingCodec {
  private checksum(data: Buffer) {
    let hash = 14695981039346656037n;
    for (let i = 0; i < data.length; i++) if (i < 16 || i >= 24)
      hash = BigInt.asUintN(64, (hash ^ BigInt(data[i])) * 1099511628211n);
    return hash;
  }
  bytes(raw: unknown): Buffer {
    if (raw instanceof Uint8Array) return Buffer.from(raw);
    if (typeof raw === "string") return Buffer.from(raw.replace(/^\\b/, "").trim(), "base64");
    if (raw == null) return Buffer.alloc(0);
    throw new Error("copper.ring_payload_type");
  }
  decode(raw: unknown): CurvePoint[] {
    const data = this.bytes(raw);
    if (data.length < 72 || (data.length - 24) % 16 || data.toString("ascii", 0, 8) !== "PCBRING1")
      throw new Error("copper.ring_payload_size");
    const count = (data.length - 24) / 16;
    if (data.readBigUInt64LE(8) !== BigInt(count) || data.readBigUInt64LE(16) !== this.checksum(data))
      throw new Error("copper.ring_payload_checksum");
    return Array.from({ length: count }, (_, index) => {
      const x = Number(data.readBigInt64LE(24 + index * 16)), y = Number(data.readBigInt64LE(32 + index * 16));
      if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) throw new Error("copper.ring_coordinate_range");
      return { x, y };
    });
  }
  encode(points: CurvePoint[]): Buffer {
    if (points.length < 3 || points.length > (0x7fffffff - 24) / 16) throw new Error("copper.ring_payload_size");
    const data = Buffer.alloc(24 + points.length * 16);
    data.write("PCBRING1", 0, "ascii");
    data.writeBigUInt64LE(BigInt(points.length), 8);
    points.forEach((p, index) => {
      if (!Number.isSafeInteger(p.x) || !Number.isSafeInteger(p.y)) throw new Error("copper.ring_coordinate_range");
      data.writeBigInt64LE(BigInt(p.x), 24 + index * 16);
      data.writeBigInt64LE(BigInt(p.y), 32 + index * 16);
    });
    data.writeBigUInt64LE(this.checksum(data), 16);
    return data;
  }
}
