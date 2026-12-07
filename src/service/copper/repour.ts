import type { DatabaseSync } from "node:sqlite";
import { CopperBatch } from "./batch";

/** 兼容已有单区调用；正式执行统一走 V5 原生重铺的 TS 批次链。 */
export function repourSolidCopper(db: DatabaseSync, pourId: string) {
  return new CopperBatch().run(db, [pourId])[0];
}
