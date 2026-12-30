import type { DatabaseSync } from "node:sqlite";
import type { ProjectTables } from "../../orm";
import { decodeBlobCell } from "../../orm/codec/plainText";
import { HqpcbxTable, indexAreaFigures, type HqpcbxRowFormat } from "../../orm/hqpcbxTable";
import { BoardEdit } from "./boardEdit";
import { BoardSpatialIndex } from "./boardSpatial";
import { parseSections, serializeSections, type BoardSections, type Section } from "./sections";

interface StoredTable {
  table: HqpcbxTable;
  format: HqpcbxRowFormat[];
  linesCache: string[] | null;
}

function sameLines(a: readonly string[], b: readonly string[]) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

// Retain the interchange envelope (comments, section order and newline style).
function copySections(source: BoardSections, rows: (name: string) => string[]): BoardSections {
  const tables = new Map<string, Section>();
  const copies = new Map<Section, Section>();
  for (const [name, section] of source.tables) {
    const copy = { ...section, rows: rows(name) };
    tables.set(name, copy);
    copies.set(section, copy);
  }
  return { tables, newline: source.newline, lines: source.lines.map(line =>
    typeof line === "string" ? line : copies.get(line)!) };
}

export class SqliteBoard {
  private layout: BoardSections;
  private cachedChanges = 0;
  private totalChanges() {
    return Number(this.db.prepare("SELECT total_changes() AS n").get()!.n);
  }
  private tables = new Map<string, StoredTable>();
  readonly spatial: BoardSpatialIndex;

  constructor(private db: DatabaseSync, source: string) {
    const input = parseSections(source);
    this.layout = copySections(input, () => []);
    this.transaction(() => {
      for (const [name, section] of input.tables) {
        const table = this.createTable(name, section);
        this.tables.set(name, {
          table,
          format: table.loadInitial(db, section.rows),
          linesCache: [...section.rows],
        });
      }
      indexAreaFigures(this.db);
    });
    this.spatial = new BoardSpatialIndex(db);
    this.cachedChanges = this.totalChanges();
  }

  /** 在草稿建表事务内对齐正式库的轮廓查询索引，避免逐环读回 ACTUAL 时扫描全部线段。 */
  private createTable(name: string, section: Section) {
    const table = new HqpcbxTable(this.db, name, section.header, section.rows);
    if (name === "copper_pour_contour") {
      const columns = this.db.prepare("PRAGMA table_info(copper_pour_contour)").all().map(row => row.name);
      if (columns.includes("region_id") && columns.includes("seq_no")) {
        this.db.exec("CREATE INDEX idx_copper_contour_region ON copper_pour_contour(region_id, seq_no)");
      }
    }
    if (name === "copper_pour_segment") {
      // 交换文件可能只携带部分列。仅为具备完整索引列的草稿建索引，不改导出格式。
      const columns = this.db.prepare("PRAGMA table_info(copper_pour_segment)").all().map(row => row.name);
      if (columns.includes("contour_id") && columns.includes("seq_no")) {
        this.db.exec("CREATE INDEX idx_copper_segment_contour ON copper_pour_segment(contour_id, seq_no)");
      }
    }
    return table;
  }

  private transaction<T>(run: () => T) {
    this.db.exec("BEGIN");
    try {
      const result = run();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  // Services can write through the shared connection without going through
  // BoardEdit. Refresh both representations before subsequent spatial queries.
  private refreshSqlChanges() {
    if (this.totalChanges() === this.cachedChanges) return;
    for (const stored of this.tables.values()) stored.linesCache = null;
    this.spatial.syncTables(new Set(this.tables.keys()));
    this.cachedChanges = this.totalChanges();
  }

  private snapshot() {
    this.refreshSqlChanges();
    return copySections(this.layout, name => {
      const stored = this.tables.get(name)!;
      if (!stored.linesCache) stored.linesCache = stored.table.lines(stored.format);
      return stored.linesCache;
    });
  }

  readBoard() {
    return new BoardEdit(this.snapshot(), this.spatial);
  }

  /** 同步读取当前草稿连接；调用方不得保留或关闭连接。 */
  readDatabase<T>(read: (db: DatabaseSync) => T): T {
    return read(this.db);
  }

  /** 在现有交换格式表内事务写入；调用方不得改表结构。 */
  editDatabase<T>(update: (db: DatabaseSync) => T): T {
    const result = this.transaction(() => update(this.db));
    this.refreshSqlChanges();
    return result;
  }

  /** 命令级保存点贯穿读取、异步计算和同步发布；调用方须持有工程锁且禁止并发写此连接。
   * 不允许改表结构或外泄连接；任一步失败整批回滚，成功释放后调用方才登记历史。
   */
  async computeDatabase<T>(run: (db: DatabaseSync) => Promise<T>): Promise<T> {
    this.db.exec("SAVEPOINT board_compute");
    let result: T;
    try {
      result = await run(this.db);
      this.db.exec("RELEASE SAVEPOINT board_compute");
    } catch (error) {
      this.db.exec("ROLLBACK TO SAVEPOINT board_compute");
      this.db.exec("RELEASE SAVEPOINT board_compute");
      throw error;
    }
    this.refreshSqlChanges();
    return result;
  }

  exportText() {
    return serializeSections(this.snapshot());
  }

  project(path: string): ProjectTables {
    const cache = new Map<string, Record<string, string>[]>();
    const rows = (name: string) => {
      const stored = this.tables.get(name);
      if (!stored) return [];
      if (!cache.has(name)) cache.set(name, stored.table.rows(stored.format));
      return cache.get(name)!;
    };
    return {
      path, kind: "hqpcbx", rows, tableNames: () => [...this.tables.keys()],
      stepBlob(id) {
        const cell = rows("component_def").find(r => r.id === String(id))?.step;
        return cell && cell.length > 8 ? decodeBlobCell(cell) : null;
      },
    };
  }

  edit<T>(change: (board: BoardEdit) => T) {
    const input = this.snapshot();
    const committed = this.transaction(() => {
      const before = new Map([...input.tables].map(([name, section]) => [name, section.rows]));
      const board = new BoardEdit(input, this.spatial);
      const result = change(board);
      const edited = board.toSections();
      const tables = new Map(this.tables);
      const dirtyTables = new Set<string>();
      for (const [name, section] of edited.tables) {
        const old = before.get(name);
        if (old && sameLines(old, section.rows)) continue;
        dirtyTables.add(name);
        const stored = tables.get(name);
        const table = stored?.table ?? this.createTable(name, section);
        const format = table.write(stored?.format ?? [], old ?? [], section.rows);
        tables.set(name, { table, format, linesCache: [...section.rows] });
      }
      return { result, tables, layout: copySections(edited, () => []), dirtyTables };
    });
    this.tables = committed.tables;
    this.layout = committed.layout;
    if (committed.dirtyTables.size) this.spatial.syncTables(committed.dirtyTables);
    this.cachedChanges = this.totalChanges();
    return committed.result;
  }

  close() { this.db.close(); }
}
