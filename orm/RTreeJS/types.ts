/**
 * RTree 行、动态 SQL 与批量策略类型。
 * 对齐 orm/RTreeJS 下 C++ RTreePO.h / RTreeDAO 的字段与阈值。
 */

export const RTreeColumn = {
  id: "id",
  minx: "minx",
  maxx: "maxx",
  miny: "miny",
  maxy: "maxy",
  layer: "layer",
  net: "net",
  type: "type",
  parent: "parent",
  shapetype: "shapetype",
} as const;

export const RTREE_WRITE_COLUMNS = [
  RTreeColumn.id,
  RTreeColumn.minx,
  RTreeColumn.maxx,
  RTreeColumn.miny,
  RTreeColumn.maxy,
  RTreeColumn.layer,
  RTreeColumn.net,
  RTreeColumn.type,
  RTreeColumn.parent,
  RTreeColumn.shapetype,
] as const;

export const RTREE_POINT_HIT_COLUMNS = [
  RTreeColumn.id,
  RTreeColumn.layer,
  RTreeColumn.net,
  RTreeColumn.type,
  RTreeColumn.parent,
  RTreeColumn.shapetype,
] as const;

/** 小批量 upsert 上限；超过则读全表合并后重建。 */
export const RTREE_UPSERT_MAX_ROWS = 10000;
/** 更新行数占全表比例达到该值时采用重建策略。 */
export const RTREE_RECREATE_RATIO = 0.5;
/** SQLite RTree 单元：8 字节 id + 4 个 big-endian float。 */
export const RTREE_CELL_BYTES = 24;
/** 2 维 float RTree 默认节点：4 + 51 * 24。 */
export const RTREE_DEFAULT_NODE_SIZE = 1228;
export const RTREE_MAX_DEPTH = 40;
/** shadow `_rowid` 删除语句里每条 SQL 合并的 id 区间数。 */
export const RTREE_DELETE_RANGE_CHUNK = 512;
export const RTREE_DEFAULT_TABLE = "hq_eda_objects_rtree";

export const RTreeBulkUpdateStrategy = {
  /** 小批量：INSERT OR REPLACE。 */
  Upsert: "Upsert",
  /** 大批量：读全表合并后 DROP + 重建 + 打包插入。 */
  RecreateMerged: "RecreateMerged",
} as const;

export type RTreeBulkUpdateStrategy =
  (typeof RTreeBulkUpdateStrategy)[keyof typeof RTreeBulkUpdateStrategy];

export class RTreeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RTreeError";
  }
}

/** RTree 虚表全量列。id <= 0 时由 DAO 分配主键。 */
export interface RTreeRow {
  id: number;
  minx: number;
  maxx: number;
  miny: number;
  maxy: number;
  layer: number;
  net: number;
  type: number;
  parent: number;
  shapetype: number;
}

/** 点命中：id 与辅助列，不含几何。 */
export interface RTreePointHit {
  id: number;
  layer: number;
  net: number;
  type: number;
  parent: number;
  shapetype: number;
}

/**
 * 动态 SQL 参数。INSERT/UPSERT 用 entity + includeColumns；
 * SELECT/COUNT/DELETE 用 WHERE / ORDER / LIMIT；
 * UPDATE 的 minx/maxx/miny/maxy 与 set* 进入 SET。
 */
export interface RTreeDynamicSQL {
  entity?: RTreeRow;
  includeColumns?: Iterable<string> | null;
  id?: number;
  ids?: readonly number[];
  layer?: number;
  net?: number;
  type?: number;
  parent?: number;
  shapetype?: number;
  minxGte?: number;
  maxxLte?: number;
  minyGte?: number;
  maxyLte?: number;
  boxMinx?: number;
  boxMaxx?: number;
  boxMiny?: number;
  boxMaxy?: number;
  pointX?: number;
  pointY?: number;
  orderBy?: string;
  limit?: number;
  offset?: number;
  minx?: number;
  maxx?: number;
  miny?: number;
  maxy?: number;
  setLayer?: number;
  setNet?: number;
  setType?: number;
  setParent?: number;
  setShapetype?: number;
}

export interface RTreePerformanceOptions {
  synchronousOff: boolean;
  journalMode: string;
  tempStoreMemory: boolean;
  cacheSize: number;
  lockingModeExclusive: boolean;
}

export interface RTreeBatchWriteResult {
  insertedCount: number;
  updatedCount: number;
  deletedCount: number;
}

/** object_node 中与平移子树有关的字段。 */
export interface ObjectNodeRecord {
  id: number;
  objectId: number;
  parentNodeId: number;
}

export interface RTreeStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

/** node:sqlite DatabaseSync 的最小表面。 */
export interface RTreeDatabase {
  exec(sql: string): void;
  prepare(sql: string): RTreeStatement;
}

export function benchmarkPerformanceOptions(): RTreePerformanceOptions {
  return {
    synchronousOff: true,
    journalMode: "MEMORY",
    tempStoreMemory: true,
    cacheSize: -256000,
    lockingModeExclusive: true,
  };
}

export function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

export function toInt(value: unknown): number {
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number") return Number.isFinite(value) ? Math.trunc(value) : 0;
  if (value == null || value === "") return 0;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

export function toNum(value: unknown): number {
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (value == null || value === "") return 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export function toBuffer(value: unknown): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  throw new RTreeError("RTree node blob missing.");
}
