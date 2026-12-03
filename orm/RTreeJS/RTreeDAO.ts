/**
 * RTree DAO（node:sqlite）。
 * 写入策略与 C++ RTreeDAO 一致：空表 Morton 打包直写 shadow；
 * 小批量 INSERT OR REPLACE；大批量优先原地改节点 MBR，失败再 DROP 重建。
 * 纯平移只偏移子树并重聚合祖先，不默认全表重建。
 */
import {
  cloneRTreeRow,
  createRTreeRow,
  expandAxisColumnsForWrite,
  hasValidId,
  isValidForInsert,
  isValidForPartialInsert,
  isValidForRtree,
  needsAutoId,
  normalizeBounds,
  normalizeBoundsForColumns,
} from "./bounds";
import { buildShadowPayload, deleteRowsInPlace, fillBoundsFromLeaves, sortRtreeRowsStr, updateRowsInPlace } from "./pack";
import {
  bindEntityParams,
  buildCountSql,
  buildCreateTableSql,
  buildDeleteSql,
  buildDropTableSql,
  buildDynamicUpdateSql,
  buildInsertSql,
  buildSelectAtPointSql,
  buildSelectSql,
  normalizeSelectCriteria,
  orderedWriteColumns,
  resolveInsertColumns,
  selectList,
  sqlIdent,
  validateWriteColumns,
} from "./RTreeSQLBuilder";
import {
  chooseBulkUpdateStrategy,
  computeUpsertDeleteStats,
  mergeRtreeRows,
  mergeUpsertDeleteRows,
  translateObjectBounds,
} from "./RTreeStrategy";
import {
  RTREE_DEFAULT_NODE_SIZE,
  RTREE_DEFAULT_TABLE,
  RTREE_DELETE_RANGE_CHUNK,
  RTreeBulkUpdateStrategy,
  RTreeColumn,
  RTreeError,
  benchmarkPerformanceOptions,
  errorText,
  toBuffer,
  toInt,
  toNum,
  type ObjectNodeRecord,
  type RTreeBatchWriteResult,
  type RTreeDatabase,
  type RTreeDynamicSQL,
  type RTreePerformanceOptions,
  type RTreePointHit,
  type RTreeRow,
} from "./types";

function coalesceIdRanges(ids: Iterable<number>): Array<[number, number]> {
  const sorted = [...ids].filter((id) => Number.isSafeInteger(id)).sort((a, b) => a - b);
  const ranges: Array<[number, number]> = [];
  let i = 0;
  while (i < sorted.length) {
    const lo = sorted[i]!;
    let hi = lo;
    let j = i + 1;
    while (j < sorted.length && sorted[j] === hi + 1) {
      hi = sorted[j]!;
      j++;
    }
    ranges.push([lo, hi]);
    i = j;
  }
  return ranges;
}

export class RTreeDAO {
  private readonly db: RTreeDatabase;
  private readonly table: string;
  private nextAutoId = 0;

  constructor(database: RTreeDatabase, tableName = RTREE_DEFAULT_TABLE) {
    this.db = database;
    this.table = sqlIdent(tableName);
  }

  get tableName(): string {
    return this.table;
  }

  createTable(): void {
    this.exec(buildCreateTableSql(this.table));
  }

  createTableFromSql(createSql: string): void {
    if (!createSql) throw new RTreeError("RTree create SQL is empty.");
    this.exec(createSql.replaceAll("IF NOT EXISTS", ""));
  }

  dropTable(): void {
    this.exec(buildDropTableSql(this.table));
    this.nextAutoId = 0;
  }

  tableExists(): boolean {
    try {
      this.db.prepare(`SELECT ${selectList()} FROM ${this.table} LIMIT 1`).get();
      return true;
    } catch (err) {
      if (/no such table/i.test(errorText(err))) return false;
      throw this.wrap(err);
    }
  }

  applyPerformancePragmas(options?: Partial<RTreePerformanceOptions>): void {
    const opt = { ...benchmarkPerformanceOptions(), ...options };
    if (opt.synchronousOff) this.pragma("PRAGMA synchronous=OFF");
    if (opt.journalMode) this.pragma(`PRAGMA journal_mode=${this.pragmaToken(opt.journalMode)}`);
    if (opt.tempStoreMemory) this.pragma("PRAGMA temp_store=MEMORY");
    if (opt.cacheSize !== 0) this.pragma(`PRAGMA cache_size=${this.pragmaToken(String(opt.cacheSize))}`);
    if (opt.lockingModeExclusive) this.pragma("PRAGMA locking_mode=EXCLUSIVE");
  }

  restoreDefaultPragmas(): void {
    for (const sql of [
      "PRAGMA synchronous=NORMAL",
      "PRAGMA journal_mode=DELETE",
      "PRAGMA temp_store=DEFAULT",
      "PRAGMA cache_size=0",
      "PRAGMA locking_mode=NORMAL",
    ]) {
      this.pragma(sql);
    }
  }

  insert(entity: RTreeRow): RTreeRow {
    return this.dynamicInsert({ entity });
  }

  dynamicInsert(po: RTreeDynamicSQL): RTreeRow {
    if (!po.entity) throw new RTreeError("RTree insert requires an entity.");
    const columns = resolveInsertColumns(po.includeColumns);
    expandAxisColumnsForWrite(po.entity, columns);
    validateWriteColumns(columns);
    this.prepareInsertRow(po.entity, columns);
    const ordered = orderedWriteColumns(columns);
    this.run(buildInsertSql(this.table, ordered, false), bindEntityParams(po.entity, ordered));
    return po.entity;
  }

  /**
   * 空表优先 Morton 打包直写 shadow；失败或表非空时 STR 排序后逐行 INSERT。
   * id <= 0 的行会分配主键并写回。
   */
  batchInsert(rows: RTreeRow[]): void {
    if (rows.length === 0) throw new RTreeError("No RTree entities to insert.");
    if (!this.tableExists()) this.createTable();
    this.prepareInsertRows(rows);
    if (this.count() === 0) {
      try {
        this.bulkLoadPacked(rows);
        return;
      } catch {
        sortRtreeRowsStr(rows);
        this.executeBatchWrite(rows, false);
        return;
      }
    }
    sortRtreeRowsStr(rows);
    this.executeBatchWrite(rows, false);
  }

  upsert(entity: RTreeRow): RTreeRow {
    return this.dynamicUpsert({ entity });
  }

  dynamicUpsert(po: RTreeDynamicSQL): RTreeRow {
    if (!po.entity) throw new RTreeError("RTree upsert requires an entity.");
    const columns = resolveInsertColumns(po.includeColumns);
    expandAxisColumnsForWrite(po.entity, columns);
    validateWriteColumns(columns);
    this.prepareUpsertRow(po.entity, columns);
    const ordered = orderedWriteColumns(columns);
    this.run(buildInsertSql(this.table, ordered, true), bindEntityParams(po.entity, ordered));
    return po.entity;
  }

  batchUpsert(rows: RTreeRow[]): void {
    if (rows.length === 0) throw new RTreeError("No RTree entities to upsert.");
    this.prepareUpsertRows(rows);
    this.executeBatchWrite(rows, true);
  }

  /**
   * 同一 id 同时出现在 upsert 与 delete 时按删除处理。
   * 操作量小走 DELETE + INSERT OR REPLACE；操作量大则合并后打包重建。
   */
  batchUpsertAndDelete(upsertRows: readonly RTreeRow[], deleteIds: readonly number[]): RTreeBatchWriteResult {
    const deleteSet = new Set(deleteIds);
    if (upsertRows.length === 0 && deleteSet.size === 0) {
      throw new RTreeError("Empty batch (no upsert/delete).");
    }
    const prepared = upsertRows.map((row) => cloneRTreeRow(row));
    if (prepared.length > 0) this.prepareUpsertRows(prepared);
    const filtered = prepared.filter((row) => !deleteSet.has(row.id));
    const existing = this.selectAll();
    const existingIds = new Set(existing.map((row) => row.id));
    const stats = computeUpsertDeleteStats(existingIds, prepared, deleteSet);
    const strategy = chooseBulkUpdateStrategy(filtered.length + deleteSet.size, existing.length);
    if (strategy === RTreeBulkUpdateStrategy.Upsert) {
      if (deleteIds.length > 0) this.executeBatchDelete(deleteIds);
      if (filtered.length > 0) this.executeBatchWrite(filtered, true);
      return stats;
    }
    this.recreateAndInsertRows(mergeUpsertDeleteRows(existing, prepared, deleteSet));
    return stats;
  }

  update(entity: RTreeRow): void {
    if (!hasValidId(entity)) throw new RTreeError("RTree update requires a valid id.");
    this.applyRowUpdates([entity]);
  }

  batchUpdate(rows: readonly RTreeRow[]): void {
    this.applyRowUpdates(rows);
  }

  dynamicUpdate(po: RTreeDynamicSQL): void {
    const built = buildDynamicUpdateSql(this.table, po);
    if (!built.hasWhere) {
      throw new RTreeError("RTree dynamic update requires at least one WHERE condition.");
    }
    this.run(built.sql, built.params);
  }

  /**
   * 纯平移。优先 shadow 原地改脏节点；失败再 batchUpdate；仍失败才 drop 后按已偏移的全表重建。
   * objectIds 中的非正 id 忽略。位移为零或表不存在时直接返回。
   */
  translateObjects(objectIds: readonly number[], dx: number, dy: number, allNodes?: readonly ObjectNodeRecord[]): void {
    if (objectIds.length === 0 || (dx === 0 && dy === 0)) return;
    if (!this.tableExists()) return;
    const nodes = allNodes && allNodes.length > 0 ? allNodes : this.loadObjectNodes();
    const plan = translateObjectBounds(this.selectAll(), nodes, objectIds, dx, dy);
    if (plan.dirty.length === 0) return;
    try {
      const patched = updateRowsInPlace(this.readNodeBlobs(), plan.dirty, false);
      if (patched.ok === false) throw new RTreeError(patched.error);
      this.writeDirtyNodes(patched.dirty);
      return;
    } catch {
      try {
        this.batchUpdate(plan.dirty.map((row) => cloneRTreeRow(row)));
        return;
      } catch {
        this.dropTable();
        this.createTable();
        this.batchInsert(plan.rows.map((row) => cloneRTreeRow(row)));
      }
    }
  }

  deleteById(id: number): void {
    this.dynamicDelete({ id });
  }

  /**
   * QSQLITE：优先 shadow 原地删。叶被摘空或 shadow 写失败时，过滤全表后打包重建。
   */
  batchDeleteByIds(ids: readonly number[]): void {
    if (ids.length === 0) throw new RTreeError("No RTree ids to delete.");
    const deleteSet = new Set(ids);
    try {
      const removed = deleteRowsInPlace(this.readNodeBlobs(), deleteSet);
      if (removed.ok === false) throw new RTreeError(removed.error);
      this.withShadowWrites(() => {
        this.transaction(() => {
          this.replaceNodeBlobs(removed.blobs);
          this.deleteRowids(deleteSet);
        });
      });
      return;
    } catch {
      const remaining = this.selectAll().filter((row) => !deleteSet.has(row.id));
      this.recreateTableWithRows(remaining);
    }
  }

  dynamicDelete(po: RTreeDynamicSQL): void {
    const built = buildDeleteSql(this.table, normalizeSelectCriteria(po));
    if (!built.hasWhere) {
      throw new RTreeError("RTree dynamic delete requires at least one WHERE condition.");
    }
    this.run(built.sql, built.params);
  }

  selectById(id: number): RTreeRow {
    const rows = this.dynamicSelect({ id });
    if (rows.length === 0) throw new RTreeError(`RTree entity not found for id ${id}.`);
    return rows[0]!;
  }

  selectIntersecting(minx: number, maxx: number, miny: number, maxy: number): RTreeRow[];
  selectIntersecting(po: RTreeDynamicSQL): RTreeRow[];
  selectIntersecting(minxOrPo: number | RTreeDynamicSQL, maxx?: number, miny?: number, maxy?: number): RTreeRow[] {
    if (typeof minxOrPo === "number") {
      this.assertBox(minxOrPo, maxx ?? NaN, miny ?? NaN, maxy ?? NaN);
      return this.selectIntersecting({ boxMinx: minxOrPo, boxMaxx: maxx, boxMiny: miny, boxMaxy: maxy });
    }
    const po = minxOrPo;
    if (po.boxMinx === undefined || po.boxMaxx === undefined || po.boxMiny === undefined || po.boxMaxy === undefined) {
      throw new RTreeError("RTree intersect query requires boxMinx/boxMaxx/boxMiny/boxMaxy.");
    }
    this.assertBox(po.boxMinx, po.boxMaxx, po.boxMiny, po.boxMaxy);
    const orderBy = po.orderBy && po.orderBy.trim() ? po.orderBy : RTreeColumn.id;
    return this.dynamicSelect({ ...po, orderBy });
  }

  selectAtPoint(x: number, y: number): RTreePointHit[];
  selectAtPoint(po: RTreeDynamicSQL): RTreePointHit[];
  selectAtPoint(xOrPo: number | RTreeDynamicSQL, y?: number): RTreePointHit[] {
    const po = typeof xOrPo === "number" ? { pointX: xOrPo, pointY: y } : xOrPo;
    if (po.pointX === undefined || po.pointY === undefined) {
      throw new RTreeError("RTree point query requires pointX/pointY.");
    }
    const built = buildSelectAtPointSql(this.table, po);
    return this.rows(built.sql, built.params).map((rec) => ({
      id: toInt(rec.id),
      layer: toInt(rec.layer),
      net: toInt(rec.net),
      type: toInt(rec.type),
      parent: toInt(rec.parent),
      shapetype: toInt(rec.shapetype),
    }));
  }

  /** 优先直读 _rowid + _node；失败时回退虚表扫描。 */
  selectAll(): RTreeRow[] {
    try {
      return this.loadAllFromShadow();
    } catch {
      return this.dynamicSelect({});
    }
  }

  dynamicSelect(po: RTreeDynamicSQL = {}): RTreeRow[] {
    const built = buildSelectSql(this.table, normalizeSelectCriteria(po));
    return this.rows(built.sql, built.params).map((rec) => rowFromRecord(rec));
  }

  count(po: RTreeDynamicSQL = {}): number {
    const built = buildCountSql(this.table, normalizeSelectCriteria(po));
    const row = this.one(built.sql, built.params);
    if (!row) throw new RTreeError("RTree count query returned no rows.");
    return toInt(row.n);
  }

  beginTransaction(): void {
    this.exec("BEGIN");
  }

  commitTransaction(): void {
    try {
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* 提交失败后尽力回滚 */
      }
      throw this.wrap(err);
    }
  }

  rollbackTransaction(): void {
    this.exec("ROLLBACK");
  }

  private applyRowUpdates(rows: readonly RTreeRow[]): void {
    if (rows.length === 0) throw new RTreeError("No RTree entities to update.");
    const total = this.count();
    const strategy = chooseBulkUpdateStrategy(rows.length, total);
    if (strategy === RTreeBulkUpdateStrategy.Upsert) {
      if (rows.length === 1) {
        this.upsert(cloneRTreeRow(rows[0]!));
        return;
      }
      this.batchUpsert(rows.map((row) => cloneRTreeRow(row)));
      return;
    }
    const requireFullCoverage = rows.length >= total;
    const patches = rows.map((row) => {
      const copy = cloneRTreeRow(row);
      normalizeBounds(copy);
      return copy;
    });
    try {
      const patched = updateRowsInPlace(this.readNodeBlobs(), patches, requireFullCoverage);
      if (patched.ok === false) throw new RTreeError(patched.error);
      // 几何写在 _node；layer/net/type/parent/shapetype 写回 _rowid，同一次事务提交。
      this.writeDirtyNodes(patched.dirty, patches);
      return;
    } catch {
      if (rows.length >= total) {
        const target = rows.map((row) => cloneRTreeRow(row));
        this.prepareUpsertRows(target);
        this.recreateTableWithRows(target);
        return;
      }
      const patches = rows.map((row) => cloneRTreeRow(row));
      this.prepareUpsertRows(patches);
      this.recreateTableWithRows(mergeRtreeRows(this.selectAll(), patches));
    }
  }

  private recreateAndInsertRows(rows: RTreeRow[]): void {
    if (rows.length === 0) throw new RTreeError("No RTree rows to recreate.");
    const prepared = rows.map((row) => cloneRTreeRow(row));
    this.prepareUpsertRows(prepared);
    this.recreateTableWithRows(prepared);
  }

  private recreateTableWithRows(rows: readonly RTreeRow[]): void {
    this.dropTable();
    this.createTable();
    if (rows.length === 0) return;
    const copy = rows.map((row) => cloneRTreeRow(row));
    try {
      this.bulkLoadPacked(copy);
    } catch {
      sortRtreeRowsStr(copy);
      this.executeBatchWrite(copy, false);
    }
  }

  private bulkLoadPacked(rows: readonly RTreeRow[]): void {
    if (rows.length === 0) throw new RTreeError("No RTree rows to bulk load.");
    const payload = buildShadowPayload(rows, this.probeNodeSize());
    if (!payload) throw new RTreeError("Failed to build packed RTree in memory.");
    const nodeTable = `${this.table}_node`;
    const rowidTable = `${this.table}_rowid`;
    const parentTable = `${this.table}_parent`;
    this.withShadowWrites(() => {
      this.transaction(() => {
        this.db.prepare(`DELETE FROM ${nodeTable}`).run();
        this.db.prepare(`DELETE FROM ${rowidTable}`).run();
        this.db.prepare(`DELETE FROM ${parentTable}`).run();
        const nodeInsert = this.db.prepare(`INSERT INTO ${nodeTable}(nodeno, data) VALUES (?, ?)`);
        for (const node of payload.nodes) nodeInsert.run(node.nodeno, node.data);
        const rowInsert = this.db.prepare(
          `INSERT INTO ${rowidTable}(rowid, nodeno, a0, a1, a2, a3, a4) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const ref of payload.rowRefs) {
          const row = rows[ref.index]!;
          rowInsert.run(row.id, ref.nodeno, row.layer, row.net, row.type, row.parent, row.shapetype);
        }
        const parentInsert = this.db.prepare(`INSERT INTO ${parentTable}(nodeno, parentnode) VALUES (?, ?)`);
        for (const pair of payload.parents) parentInsert.run(pair.nodeno, pair.parentnode);
      });
    });
  }

  private probeNodeSize(): number {
    const existing = this.readExistingNodeSize();
    if (existing >= 28) return existing;
    // 空表还没有根节点。插一行再删，读出当前 SQLite 实际使用的节点尺寸。
    try {
      if (this.count() !== 0) return RTREE_DEFAULT_NODE_SIZE;
      const columns = orderedWriteColumns();
      this.run(buildInsertSql(this.table, columns, false), [1, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
      try {
        const probed = this.readExistingNodeSize();
        if (probed >= 28) return probed;
      } finally {
        this.run(`DELETE FROM ${this.table} WHERE ${RTreeColumn.id} = ?`, [1]);
      }
    } catch {
      /* 保持默认尺寸 */
    }
    return RTREE_DEFAULT_NODE_SIZE;
  }

  private readExistingNodeSize(): number {
    try {
      const row = this.one(`SELECT length(data) AS n FROM ${this.table}_node WHERE nodeno = 1`);
      if (!row || row.n == null) return 0;
      return toInt(row.n);
    } catch {
      return 0;
    }
  }

  private executeBatchWrite(rows: readonly RTreeRow[], upsert: boolean): void {
    const columns = orderedWriteColumns();
    validateWriteColumns(new Set(columns));
    const stmt = this.db.prepare(buildInsertSql(this.table, columns, upsert));
    for (const row of rows) {
      if (!isValidForRtree(row)) {
        throw new RTreeError(`RTree row has invalid id or bounds (id=${row.id}).`);
      }
      try {
        stmt.run(...bindEntityParams(row, columns));
      } catch (err) {
        throw this.wrap(err);
      }
    }
  }

  private executeBatchDelete(ids: readonly number[]): void {
    if (ids.length === 0) return;
    const built = buildDeleteSql(this.table, { ids });
    this.run(built.sql, built.params);
  }

  private readNodeBlobs(): Map<number, Buffer> {
    const blobs = new Map<number, Buffer>();
    for (const rec of this.rows(`SELECT nodeno, data FROM ${this.table}_node`)) {
      blobs.set(toInt(rec.nodeno), toBuffer(rec.data));
    }
    return blobs;
  }

  private replaceNodeBlobs(blobs: Map<number, Buffer>): void {
    const table = `${this.table}_node`;
    this.db.prepare(`DELETE FROM ${table}`).run();
    const insert = this.db.prepare(`INSERT INTO ${table}(nodeno, data) VALUES (?, ?)`);
    for (const nodeno of [...blobs.keys()].sort((a, b) => a - b)) {
      insert.run(nodeno, blobs.get(nodeno));
    }
  }

  private deleteRowids(ids: ReadonlySet<number>): void {
    const ranges = coalesceIdRanges(ids);
    const table = `${this.table}_rowid`;
    for (let base = 0; base < ranges.length; base += RTREE_DELETE_RANGE_CHUNK) {
      const slice = ranges.slice(base, base + RTREE_DELETE_RANGE_CHUNK);
      const parts = slice.map(([lo, hi]) => (lo === hi ? `rowid=${lo}` : `rowid BETWEEN ${lo} AND ${hi}`));
      if (parts.length === 0) continue;
      this.db.prepare(`DELETE FROM ${table} WHERE ${parts.join(" OR ")}`).run();
    }
  }

  private writeDirtyNodes(dirty: Map<number, Buffer>, auxRows?: readonly RTreeRow[]): void {
    if (dirty.size === 0 && (!auxRows || auxRows.length === 0)) return;
    this.withShadowWrites(() => {
      const updateNode = this.db.prepare(`UPDATE ${this.table}_node SET data=? WHERE nodeno=?`);
      const updateAux = auxRows
        ? this.db.prepare(`UPDATE ${this.table}_rowid SET a0=?, a1=?, a2=?, a3=?, a4=? WHERE rowid=?`)
        : undefined;
      this.transaction(() => {
        for (const [nodeno, data] of dirty) updateNode.run(data, nodeno);
        if (updateAux && auxRows) {
          for (const row of auxRows) {
            updateAux.run(row.layer, row.net, row.type, row.parent, row.shapetype, row.id);
          }
        }
      });
    });
  }

  /**
   * Node 自带的 SQLite 默认打开 defensive，会拒绝改 rtree 的 shadow 表。
   * 直写 _node/_rowid/_parent 期间暂时关掉，结束后恢复。
   */
  private withShadowWrites<T>(work: () => T): T {
    const db = this.db as RTreeDatabase & { enableDefensive?: (enabled: boolean) => void };
    if (typeof db.enableDefensive !== "function") return work();
    db.enableDefensive(false);
    try {
      return work();
    } finally {
      db.enableDefensive(true);
    }
  }

  private loadAllFromShadow(): RTreeRow[] {
    const raw = this.rows(
      `SELECT rowid AS id, a0 AS layer, a1 AS net, a2 AS type, a3 AS parent, a4 AS shapetype ` +
        `FROM ${this.table}_rowid ORDER BY rowid`,
    );
    const entities = raw.map((rec) =>
      createRTreeRow({
        id: toInt(rec.id),
        minx: 0,
        maxx: 0,
        miny: 0,
        maxy: 0,
        layer: toInt(rec.layer),
        net: toInt(rec.net),
        type: toInt(rec.type),
        parent: toInt(rec.parent),
        shapetype: toInt(rec.shapetype),
      }),
    );
    if (entities.length === 0) return entities;
    fillBoundsFromLeaves(entities, this.readNodeBlobs());
    return entities;
  }

  private loadObjectNodes(): ObjectNodeRecord[] {
    return this.rows("SELECT id, object_id, parent_node_id FROM object_node").map((rec) => ({
      id: toInt(rec.id),
      objectId: toInt(rec.object_id),
      parentNodeId: toInt(rec.parent_node_id),
    }));
  }

  private prepareInsertRows(rows: RTreeRow[]): void {
    this.prepareRowsForWrite(rows);
    const explicit = rows.map((row) => hasValidId(row));
    this.assignAutoIds(rows);
    for (let i = 0; i < rows.length; i++) {
      if (explicit[i]) this.assertPrimaryKeyAvailable(rows[i]!.id);
    }
  }

  private prepareInsertRow(row: RTreeRow, columns: Set<string>): void {
    this.prepareRowForWrite(row, columns);
    const explicit = hasValidId(row);
    this.assignAutoId(row);
    if (explicit) this.assertPrimaryKeyAvailable(row.id);
  }

  private prepareUpsertRows(rows: RTreeRow[]): void {
    this.prepareRowsForWrite(rows);
    this.assignAutoIds(rows);
  }

  private prepareUpsertRow(row: RTreeRow, columns: Set<string>): void {
    this.prepareRowForWrite(row, columns);
    this.assignAutoId(row);
  }

  private prepareRowsForWrite(rows: RTreeRow[]): void {
    for (const row of rows) {
      normalizeBounds(row);
      if (!isValidForInsert(row)) {
        throw new RTreeError(`RTree row has invalid bounds or id (id=${row.id}).`);
      }
    }
  }

  private prepareRowForWrite(row: RTreeRow, columns: Set<string>): void {
    normalizeBoundsForColumns(row, columns);
    if (!isValidForPartialInsert(row, columns)) {
      throw new RTreeError(`RTree row has invalid bounds or id (id=${row.id}).`);
    }
  }

  private queryMaxRowId(): number {
    try {
      const shadow = this.one(`SELECT MAX(rowid) AS n FROM ${this.table}_rowid`);
      if (shadow && shadow.n != null) return toInt(shadow.n);
      return 0;
    } catch {
      try {
        const row = this.one(`SELECT MAX(${RTreeColumn.id}) AS n FROM ${this.table}`);
        if (row && row.n != null) return toInt(row.n);
        return 0;
      } catch (err) {
        if (/no such table/i.test(errorText(err))) return 0;
        throw this.wrap(err);
      }
    }
  }

  private assignAutoId(row: RTreeRow): void {
    if (!needsAutoId(row)) return;
    this.nextAutoId = Math.max(this.nextAutoId, this.queryMaxRowId());
    row.id = ++this.nextAutoId;
  }

  private assignAutoIds(rows: RTreeRow[]): void {
    let high = Math.max(this.queryMaxRowId(), this.nextAutoId);
    const used = new Set<number>();
    for (const row of rows) {
      if (!hasValidId(row)) continue;
      if (used.has(row.id)) throw new RTreeError(`Duplicate RTree id in batch: ${row.id}.`);
      used.add(row.id);
      high = Math.max(high, row.id);
    }
    let next = high;
    for (const row of rows) {
      if (needsAutoId(row)) row.id = ++next;
    }
    this.nextAutoId = next;
  }

  private assertPrimaryKeyAvailable(id: number): void {
    const row = this.one(`SELECT COUNT(${RTreeColumn.id}) AS n FROM ${this.table} WHERE ${RTreeColumn.id} = ?`, [id]);
    if (!row) throw new RTreeError("RTree primary key availability check returned no rows.");
    if (toInt(row.n) > 0) throw new RTreeError(`RTree primary key ${id} already exists.`);
  }

  private assertBox(minx: number, maxx: number, miny: number, maxy: number): void {
    if (minx > maxx || miny > maxy) throw new RTreeError("RTree intersect query box has invalid bounds.");
  }

  private transaction(work: () => void): void {
    this.beginTransaction();
    try {
      work();
      this.commitTransaction();
    } catch (err) {
      try {
        this.rollbackTransaction();
      } catch {
        /* 回滚失败时保留原始错误 */
      }
      throw err;
    }
  }

  private pragmaToken(token: string): string {
    if (!/^-?[A-Za-z0-9_]+$/.test(token)) throw new RTreeError(`Invalid PRAGMA value: ${token}`);
    return token;
  }

  private pragma(sql: string): void {
    this.one(sql);
  }

  private exec(sql: string): void {
    try {
      this.db.exec(sql);
    } catch (err) {
      throw this.wrap(err);
    }
  }

  private run(sql: string, params: unknown[]): void {
    try {
      this.db.prepare(sql).run(...params);
    } catch (err) {
      throw this.wrap(err);
    }
  }

  private one(sql: string, params: unknown[] = []): Record<string, unknown> | undefined {
    try {
      const row = this.db.prepare(sql).get(...params);
      if (row == null) return undefined;
      return row as Record<string, unknown>;
    } catch (err) {
      throw this.wrap(err);
    }
  }

  private rows(sql: string, params: unknown[] = []): Record<string, unknown>[] {
    try {
      return this.db.prepare(sql).all(...params) as Record<string, unknown>[];
    } catch (err) {
      throw this.wrap(err);
    }
  }

  private wrap(err: unknown): RTreeError {
    if (err instanceof RTreeError) return err;
    return new RTreeError(errorText(err));
  }
}

export function rowFromRecord(rec: Record<string, unknown>): RTreeRow {
  const row = createRTreeRow({
    id: toInt(rec.id),
    minx: toNum(rec.minx),
    maxx: toNum(rec.maxx),
    miny: toNum(rec.miny),
    maxy: toNum(rec.maxy),
    layer: toInt(rec.layer),
    net: toInt(rec.net),
    type: toInt(rec.type),
    parent: toInt(rec.parent),
    shapetype: toInt(rec.shapetype),
  });
  normalizeBounds(row);
  return row;
}
