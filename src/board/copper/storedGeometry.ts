import type { Row } from "../boardEdit";
import { CopperRingCodec } from "./ringCodec";

/** 持久化轮廓使用的整数 DBU 点和区域。 */
export type CopperPoint = { X: number; Y: number };
export type CopperIsland = { outer: CopperPoint[]; holes: CopperPoint[][] };

/** 读取 V5 的 PCBRING1 整数 DBU 环，校验完整载荷后才交给调用方。 */
export function decodeCopperRing(data: Uint8Array | string | null | undefined) {
  try {
    // 保留主分支读取接口和无效载荷返回 undefined 的约定，校验统一复用迁移后的编码器。
    const points = new CopperRingCodec().decode(data);
    return { xs: points.map(point => point.x), ys: points.map(point => point.y) };
  } catch { return; }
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
