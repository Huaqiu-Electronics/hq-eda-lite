/**
 * RTree 动态 SQL。WHERE 与绑定值按同一顺序生成，对齐 RTreeSqlBuilder。
 */
import { RTREE_POINT_HIT_COLUMNS, RTREE_WRITE_COLUMNS, RTreeColumn, RTreeError, type RTreeDynamicSQL, type RTreeRow } from "./types";

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ORDER_BY =
  /^[A-Za-z_][A-Za-z0-9_]*(\s+(ASC|DESC))?(\s*,\s*[A-Za-z_][A-Za-z0-9_]*(\s+(ASC|DESC))?)*$/i;

export interface BuiltSql {
  sql: string;
  params: unknown[];
  hasWhere: boolean;
}

export function sqlIdent(name: string): string {
  if (!IDENT.test(name)) throw new RTreeError(`Invalid SQL identifier: ${name}`);
  return name;
}

export function selectList(): string {
  return RTREE_WRITE_COLUMNS.join(", ");
}

export function pointHitSelectList(): string {
  return RTREE_POINT_HIT_COLUMNS.join(", ");
}

export function buildCreateTableSql(tableName: string): string {
  const table = sqlIdent(tableName);
  return (
    `CREATE VIRTUAL TABLE IF NOT EXISTS ${table} USING rtree(` +
    "id, minx, maxx, miny, maxy, +layer, +net, +type, +parent, +shapetype)"
  );
}

export function buildDropTableSql(tableName: string): string {
  return `DROP TABLE IF EXISTS ${sqlIdent(tableName)}`;
}

export function resolveInsertColumns(includeColumns?: Iterable<string> | null): Set<string> {
  const columns = new Set<string>();
  let seen = false;
  if (includeColumns) {
    for (const name of includeColumns) {
      seen = true;
      columns.add(name);
    }
  }
  if (!seen) {
    for (const name of RTREE_WRITE_COLUMNS) columns.add(name);
  }
  columns.add(RTreeColumn.id);
  return columns;
}

export function orderedWriteColumns(includeColumns?: Iterable<string> | null): string[] {
  const columns = resolveInsertColumns(includeColumns);
  return RTREE_WRITE_COLUMNS.filter((name) => columns.has(name));
}

export function validateWriteColumns(columns: ReadonlySet<string>): void {
  if (!columns.has(RTreeColumn.id)) {
    throw new RTreeError(`RTree write requires primary key column '${RTreeColumn.id}'.`);
  }
}

export function bindEntityParams(row: RTreeRow, columns: readonly string[]): unknown[] {
  const source = row as unknown as Record<string, unknown>;
  return columns.map((name) => source[name]);
}

export function buildInsertSql(tableName: string, columns: readonly string[], upsert = false): string {
  const table = sqlIdent(tableName);
  const prefix = upsert ? "INSERT OR REPLACE" : "INSERT";
  const names = columns.map((name) => sqlIdent(name));
  const marks = names.map(() => "?").join(", ");
  return `${prefix} INTO ${table} (${names.join(", ")}) VALUES (${marks})`;
}

function defined(value: number | undefined): value is number {
  return value !== undefined;
}

function assertOrderBy(orderBy: string): string {
  const text = orderBy.trim();
  if (!ORDER_BY.test(text)) throw new RTreeError(`Invalid RTree ORDER BY: ${orderBy}`);
  return text;
}

function appendWhere(po: RTreeDynamicSQL): { clause: string; params: unknown[]; hasWhere: boolean } {
  const parts: string[] = [];
  const params: unknown[] = [];
  const add = (sql: string, ...values: unknown[]) => {
    parts.push(sql);
    params.push(...values);
  };

  if (defined(po.id)) add(`${RTreeColumn.id} = ?`, po.id);
  if (po.ids && po.ids.length > 0) {
    add(`${RTreeColumn.id} IN (${po.ids.map(() => "?").join(", ")})`, ...po.ids);
  }
  if (defined(po.layer)) add(`${RTreeColumn.layer} = ?`, po.layer);
  if (defined(po.net)) add(`${RTreeColumn.net} = ?`, po.net);
  if (defined(po.type)) add(`${RTreeColumn.type} = ?`, po.type);
  if (defined(po.parent)) add(`${RTreeColumn.parent} = ?`, po.parent);
  if (defined(po.shapetype)) add(`${RTreeColumn.shapetype} = ?`, po.shapetype);
  if (defined(po.minxGte)) add(`${RTreeColumn.minx} >= ?`, po.minxGte);
  if (defined(po.maxxLte)) add(`${RTreeColumn.maxx} <= ?`, po.maxxLte);
  if (defined(po.minyGte)) add(`${RTreeColumn.miny} >= ?`, po.minyGte);
  if (defined(po.maxyLte)) add(`${RTreeColumn.maxy} <= ?`, po.maxyLte);

  const hasBoxX = defined(po.boxMinx) && defined(po.boxMaxx);
  const hasBoxY = defined(po.boxMiny) && defined(po.boxMaxy);
  if (hasBoxX && hasBoxY) {
    add(
      `${RTreeColumn.minx} <= ? AND ${RTreeColumn.maxx} >= ? AND ${RTreeColumn.miny} <= ? AND ${RTreeColumn.maxy} >= ?`,
      po.boxMaxx,
      po.boxMinx,
      po.boxMaxy,
      po.boxMiny,
    );
  } else if (hasBoxX) {
    add(`${RTreeColumn.minx} >= ? AND ${RTreeColumn.maxx} <= ?`, po.boxMinx, po.boxMaxx);
  } else if (hasBoxY) {
    add(`${RTreeColumn.miny} >= ? AND ${RTreeColumn.maxy} <= ?`, po.boxMiny, po.boxMaxy);
  }

  if (defined(po.pointX) && defined(po.pointY)) {
    add(
      `${RTreeColumn.minx} <= ? AND ${RTreeColumn.maxx} >= ? AND ${RTreeColumn.miny} <= ? AND ${RTreeColumn.maxy} >= ?`,
      po.pointX,
      po.pointX,
      po.pointY,
      po.pointY,
    );
  }

  if (parts.length === 0) return { clause: "", params, hasWhere: false };
  return { clause: ` WHERE ${parts.join(" AND ")}`, params, hasWhere: true };
}

function appendOrderLimit(po: RTreeDynamicSQL): string {
  let tail = "";
  if (po.orderBy && po.orderBy.trim()) tail += ` ORDER BY ${assertOrderBy(po.orderBy)}`;
  if (po.limit !== undefined && po.limit > 0) {
    if (!Number.isSafeInteger(po.limit)) throw new RTreeError("RTree LIMIT must be an integer.");
    tail += ` LIMIT ${po.limit}`;
    if (po.offset !== undefined && po.offset > 0) {
      if (!Number.isSafeInteger(po.offset)) throw new RTreeError("RTree OFFSET must be an integer.");
      tail += ` OFFSET ${po.offset}`;
    }
  }
  return tail;
}

export function normalizeSelectCriteria(po: RTreeDynamicSQL): RTreeDynamicSQL {
  const query: RTreeDynamicSQL = { ...po, ids: po.ids ? [...po.ids] : undefined };
  if (defined(po.minx) && query.minxGte === undefined) query.minxGte = po.minx;
  if (defined(po.maxx) && query.maxxLte === undefined) query.maxxLte = po.maxx;
  if (defined(po.miny) && query.minyGte === undefined) query.minyGte = po.miny;
  if (defined(po.maxy) && query.maxyLte === undefined) query.maxyLte = po.maxy;
  return query;
}

export function hasWherePredicate(po: RTreeDynamicSQL): boolean {
  return appendWhere(normalizeSelectCriteria(po)).hasWhere || appendWhere(po).hasWhere;
}

export function hasSetColumns(po: RTreeDynamicSQL): boolean {
  return (
    defined(po.minx) ||
    defined(po.maxx) ||
    defined(po.miny) ||
    defined(po.maxy) ||
    defined(po.setLayer) ||
    defined(po.setNet) ||
    defined(po.setType) ||
    defined(po.setParent) ||
    defined(po.setShapetype)
  );
}

export function buildSelectSql(tableName: string, po: RTreeDynamicSQL): BuiltSql {
  const where = appendWhere(po);
  return {
    sql: `SELECT ${selectList()} FROM ${sqlIdent(tableName)}${where.clause}${appendOrderLimit(po)}`,
    params: where.params,
    hasWhere: where.hasWhere,
  };
}

export function buildSelectAtPointSql(tableName: string, po: RTreeDynamicSQL): BuiltSql {
  const where = appendWhere(po);
  const tail = appendOrderLimit({ ...po, orderBy: po.orderBy && po.orderBy.trim() ? po.orderBy : RTreeColumn.id });
  return {
    sql: `SELECT ${pointHitSelectList()} FROM ${sqlIdent(tableName)}${where.clause}${tail}`,
    params: where.params,
    hasWhere: where.hasWhere,
  };
}

export function buildCountSql(tableName: string, po: RTreeDynamicSQL): BuiltSql {
  const where = appendWhere(po);
  return {
    sql: `SELECT COUNT(${RTreeColumn.id}) AS n FROM ${sqlIdent(tableName)}${where.clause}`,
    params: where.params,
    hasWhere: where.hasWhere,
  };
}

export function buildDeleteSql(tableName: string, po: RTreeDynamicSQL): BuiltSql {
  const where = appendWhere(po);
  return {
    sql: `DELETE FROM ${sqlIdent(tableName)}${where.clause}`,
    params: where.params,
    hasWhere: where.hasWhere,
  };
}

export function buildDynamicUpdateSql(tableName: string, po: RTreeDynamicSQL): BuiltSql {
  const sets: string[] = [];
  const params: unknown[] = [];
  const setCol = (name: string, value: number | undefined) => {
    if (!defined(value)) return;
    sets.push(`${name} = ?`);
    params.push(value);
  };
  setCol(RTreeColumn.minx, po.minx);
  setCol(RTreeColumn.maxx, po.maxx);
  setCol(RTreeColumn.miny, po.miny);
  setCol(RTreeColumn.maxy, po.maxy);
  setCol(RTreeColumn.layer, po.setLayer);
  setCol(RTreeColumn.net, po.setNet);
  setCol(RTreeColumn.type, po.setType);
  setCol(RTreeColumn.parent, po.setParent);
  setCol(RTreeColumn.shapetype, po.setShapetype);
  if (sets.length === 0) {
    throw new RTreeError("RTree dynamic update has no SET columns.");
  }
  const where = appendWhere(po);
  return {
    sql: `UPDATE ${sqlIdent(tableName)} SET ${sets.join(", ")}${where.clause}`,
    params: params.concat(where.params),
    hasWhere: where.hasWhere,
  };
}
