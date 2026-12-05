import type { Row } from "../boardEdit";
import { decodeBlobCell } from "../../../orm/codec/plainText";

/** 读取 V5 的 PCBRING1 整数 DBU 环，校验完整载荷后才交给调用方。 */
export function decodeCopperRing(data: Uint8Array | string | null | undefined) {
  if (typeof data === "string") {
    if (!data.replace(/^\\b/, "").trim()) return;
    data = decodeBlobCell(data);
  }
  if (!data || data.length < 72 || (data.length - 24) % 16) return;
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (bytes.toString("ascii", 0, 8) !== "PCBRING1") return;
  const count = (bytes.length - 24) / 16;
  if (bytes.readBigUInt64LE(8) !== BigInt(count)) return;
  let hash = 14695981039346656037n;
  for (let i = 0; i < bytes.length; i++) {
    if (i < 16 || i >= 24) hash = BigInt.asUintN(64, (hash ^ BigInt(bytes[i])) * 1099511628211n);
  }
  if (hash !== bytes.readBigUInt64LE(16)) return;
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i < count; i++) {
    const x = Number(bytes.readBigInt64LE(24 + i * 16));
    const y = Number(bytes.readBigInt64LE(32 + i * 16));
    if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) return;
    xs.push(x);
    ys.push(y);
  }
  return { xs, ys };
}

/** 按主铜区选择当前修订的 Ready ACTUAL，兼容导入文件的初始零修订。 */
export function selectActualCopper(rows: Row[]) {
  const bases = new Map<string, Row>();
  const candidates = new Map<string, Row>();
  for (const row of rows) {
    const role = row.geom_role?.toUpperCase();
    if (role === "BASE") bases.set(row.pour_id, row);
    if (role === "ACTUAL") candidates.set(row.pour_id, row);
  }
  const actual = new Map<string, Row>();
  for (const [pourId, row] of candidates) {
    const base = bases.get(pourId);
    if (base && Number(row.fill_state) === 2 &&
        Number(row.source_rev || 0) === Number(base.source_rev || 0)) actual.set(pourId, row);
  }
  return { actual, versioned: new Set([...bases.keys(), ...candidates.keys()]) };
}
