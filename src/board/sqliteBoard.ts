import type { DatabaseSync } from "node:sqlite";
import type { ProjectTables } from "../../orm";
import { decodeBlobCell } from "../../orm/codec/plainText";
import { HqpcbxTable, type HqpcbxRowFormat } from "../../orm/hqpcbxTable";
import { BoardEdit } from "./boardEdit";
import { parseSections, serializeSections, type BoardSections, type Section } from "./sections";

interface StoredTable {
  table: HqpcbxTable;
  format: HqpcbxRowFormat[];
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
  private tables = new Map<string, StoredTable>();

  constructor(private db: DatabaseSync, source: string) {
    const input = parseSections(source);
    this.layout = copySections(input, () => []);
    this.transaction(() => {
      for (const [name, section] of input.tables) {
        const table = new HqpcbxTable(db, name, section.header, section.rows);
        this.tables.set(name, { table, format: table.write([], [], section.rows) });
      }
    });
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

  private snapshot() {
    return copySections(this.layout, name => {
      const { table, format } = this.tables.get(name)!;
      return table.lines(format);
    });
  }

  readBoard() {
    return new BoardEdit(this.snapshot());
  }

  /** 同步读取当前草稿连接；调用方不得保留或关闭连接。 */
  readDatabase<T>(read: (db: DatabaseSync) => T): T {
    return read(this.db);
  }

  /** 在现有交换格式表内事务写入；调用方不得改表结构。 */
  editDatabase<T>(update: (db: DatabaseSync) => T): T {
    return this.transaction(() => update(this.db));
  }

  /** 命令级保存点贯穿读取、异步计算和同步发布；调用方须持有工程锁且禁止并发写此连接。
   * 不允许改表结构或外泄连接；任一步失败整批回滚，成功释放后调用方才登记历史。
   */
  async computeDatabase<T>(run: (db: DatabaseSync) => Promise<T>): Promise<T> {
    this.db.exec("SAVEPOINT board_compute");
    try {
      const result = await run(this.db);
      this.db.exec("RELEASE SAVEPOINT board_compute");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK TO SAVEPOINT board_compute");
      this.db.exec("RELEASE SAVEPOINT board_compute");
      throw error;
    }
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
    const committed = this.transaction(() => {
      const input = this.snapshot();
      const before = new Map([...input.tables].map(([name, section]) => [name, section.rows]));
      const board = new BoardEdit(input);
      const result = change(board);
      const edited = board.toSections();
      const tables = new Map(this.tables);
      for (const [name, section] of edited.tables) {
        const old = before.get(name);
        if (old === section.rows) continue;
        const stored = tables.get(name);
        const table = stored?.table ?? new HqpcbxTable(this.db, name, section.header, section.rows);
        const format = table.write(stored?.format ?? [], old ?? [], section.rows);
        tables.set(name, { table, format });
      }
      return { result, tables, layout: copySections(edited, () => []) };
    });
    this.tables = committed.tables;
    this.layout = committed.layout;
    return committed.result;
  }

  close() { this.db.close(); }
}
