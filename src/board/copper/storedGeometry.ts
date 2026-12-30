import type { Row } from "../boardEdit";

/** 持久化轮廓使用的整数 DBU 点和区域。 */
export type CopperPoint = { X: number; Y: number };
export type CopperIsland = { outer: CopperPoint[]; holes: CopperPoint[][] };

/** 仅使用当前修订的 Ready ACTUAL。 */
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
    const revision = Number(row.source_rev || 0);
    const valid = revision > 0 && (!base || revision === Math.max(1, Number(base.source_rev || 0)));
    if (Number(row.fill_state) === 2 && valid) actual.set(pourId, row);
  }
  return { actual };
}
