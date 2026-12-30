import type { DatabaseSync, SQLInputValue, SQLOutputValue, StatementSync } from "node:sqlite";
import { isCopperNull } from "./copperLayout";
import { bindPositional, encodeCell, parseColumnSpec, splitPipe } from "./codec/plainText";

type Column = NonNullable<ReturnType<typeof parseColumnSpec>>;
type Row = Record<string, string>;

/** 区域按父对象逐环、逐段读取。正式工程和编辑草稿都在导入完成后建立内存索引。 */
export function indexAreaFigures(db: DatabaseSync) {
  for (const [table, parent, index] of [
    ["area_figure_contour", "area_figure_id", "idx_area_contour_figure"],
    ["area_figure_segment", "contour_id", "idx_area_segment_contour"],
  ]) {
    // 旧交换文件允许缺表或缺列。
    const columns = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));
    if ([parent, "seq_no", "id"].every(key => columns.has(key))) {
      db.exec(`CREATE INDEX IF NOT EXISTS ${index} ON ${table}(${parent}, seq_no, id)`);
    }
  }
}

function identifier(name: string) {
  return '"' + name.replace(/"/g, '""') + '"';
}

function toSql(table: string, column: Column, value: string): SQLInputValue {
  if (isCopperNull(table, column.name, value)) return null;
  if (column.type === "INTEGER" && /^[+-]?\d+$/.test(value)) {
    const n = BigInt(value);
    if (BigInt.asIntN(64, n) !== n) throw new Error("integer outside SQLite range: " + column.name);
    return n;
  }
  if (column.type === "REAL" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  if (column.type === "BLOB") {
    const base64 = value.startsWith("\\b") ? value.slice(2) : value;
    return Buffer.from(base64.trim(), "base64");
  }
  return value;
}

function fromSql(value: SQLOutputValue | SQLInputValue) {
  if (value instanceof Uint8Array) return "\\b" + Buffer.from(value).toString("base64") + " ";
  return value == null ? "" : String(value);
}

function defaultLiteral(table: string, column: Column) {
  const value = toSql(table, column, column.def);
  if (value === null) return "NULL";
  if (value instanceof Uint8Array) return "X'" + Buffer.from(value).toString("hex") + "'";
  if (typeof value === "bigint" || typeof value === "number") return String(value);
  return "'" + String(value).replace(/'/g, "''") + "'";
}

interface Format {
  key: string;
  // Keep noncanonical input spelling only, e.g. trailing empty cells or 1.00.
  spelling?: { raw: string; normalized: string };
}

export class HqpcbxTable {
  private readonly columns: Column[];
  private readonly primary?: Column;
  private readonly table: string;
  private readonly insert: StatementSync;
  private readonly insertSql: string;
  private readonly update: StatementSync;
  private readonly remove: StatementSync;
  private readonly select: StatementSync;

  constructor(db: DatabaseSync, readonly name: string, header: string, originalLines: readonly string[]) {
    this.table = identifier(name);
    this.columns = splitPipe(header.slice(6)).slice(1).map(spec => {
      const col = parseColumnSpec(spec);
      if (!col || !col.name || !/^(INTEGER|REAL|TEXT|BLOB)$/i.test(col.type))
        throw new Error("invalid .hqpcbx column in " + name + ": " + spec);
      return { ...col, type: col.type.toUpperCase() };
    });
    const idIndex = this.columns.findIndex(c => c.name === "id");
    if (idIndex >= 0) {
      const id = this.columns[idIndex];
      const keys = new Set<string>();
      for (const line of originalLines) {
        // 大表通常以整数 ID 开头。仅取第一列，避免为主键检查再次解码整行和 BLOB。
        const end = idIndex === 0 && id.type === "INTEGER" ? line.indexOf("|") : -1;
        const value = (end > 0 && !line.includes("|/") ? line.slice(0, end) : splitPipe(line)[idIndex]) || id.def;
        if (id.type === "INTEGER" && !/^[+-]?\d+$/.test(value)) break;
        keys.add(fromSql(toSql(name, id, value)));
      }
      // Legacy sections with repeated or noninteger IDs keep their file-order row identity.
      if ((id.type === "TEXT" || id.type === "INTEGER") && keys.size === originalLines.length)
        this.primary = id;
    }
    const declarations = this.columns.map(c =>
      identifier(c.name) + " " + c.type + (c === this.primary ? " PRIMARY KEY" : "") + " DEFAULT " + defaultLiteral(name, c));
    db.exec("CREATE TABLE " + this.table + " (" + declarations.join(", ") + ")");
    const cols = this.columns.map(c => identifier(c.name));
    const insertCols = this.primary ? cols : ["rowid", ...cols];
    const placeholders = insertCols.map(() => "?").join(",");
    this.insertSql = "INSERT INTO " + this.table + " (" + insertCols.join(",") + ") VALUES (" + placeholders + ")";
    this.insert = db.prepare(this.insertSql + " RETURNING *");
    this.insert.setReadBigInts(true);
    const key = this.primary ? identifier(this.primary.name) : "rowid";
    const assignments = cols.map(c => c + "=?").join(",");
    this.update = db.prepare("UPDATE " + this.table + " SET " + assignments + " WHERE " + key + "=? RETURNING *");
    this.update.setReadBigInts(true);
    this.remove = db.prepare("DELETE FROM " + this.table + " WHERE " + key + "=?");
    this.select = db.prepare("SELECT " + (this.primary ? "" : "rowid,") + cols.join(",") + " FROM " + this.table);
    this.select.setReadBigInts(true);
  }

  private normalized(values: string[]) {
    return this.columns.map((c, i) => values[i] === c.def ? "" : encodeCell(values[i])).join("|");
  }

  /** 只用于新建空表的首次装入。已按列亲和性绑定的值直接生成拼写提示，
   * 可能被 SQLite 二次转换的旧数值文本仍由 RETURNING 确认实际存储值。 */
  loadInitial(db: DatabaseSync, lines: readonly string[]): Format[] {
    if (!this.primary || this.primary.type !== "INTEGER" || lines.length < 256)
      return this.write([], [], lines);
    const insert = db.prepare(this.insertSql);
    const idIndex = this.columns.indexOf(this.primary);
    return lines.map(line => {
      const cells = splitPipe(line, this.columns);
      let readBack = false;
      const values = this.columns.map((column, i) => {
        const value = toSql(this.name, column, cells[i] || column.def);
        if (typeof value === "string" && (column.type !== "TEXT" || value.includes("\0"))) readBack = true;
        return value;
      });
      const key = fromSql(values[idIndex]);
      let normalized: string;
      if (readBack) {
        const stored = this.insert.get(...values)!;
        normalized = this.normalized(this.columns.map(c => fromSql(stored[c.name])));
      } else {
        insert.run(...values);
        normalized = this.normalized(values.map(fromSql));
      }
      return line === normalized ? { key } : { key, spelling: { raw: line, normalized } };
    });
  }

  // Order and lexical hints belong to the interchange format. Cell values live in SQLite.
  write(before: readonly Format[], oldLines: readonly string[], lines: readonly string[]): Format[] {
    // SQL 业务写入可新增或删除记录；格式索引须与当前快照对齐后再判定 INSERT/UPDATE。
    const keyColumn = this.primary?.name ?? "rowid";
    const current = Array.from(this.orderedRows(before), ({ row, entry }) =>
      entry ?? { key: String(row[keyColumn]) });
    const old = new Map(current.map((entry, i) => [entry.key, { entry, line: oldLines[i] }]));
    const retained = new Set<string>();
    const format = lines.map((line, i) => {
      if (oldLines[i] === line && current[i]) {
        if (retained.has(current[i].key)) throw new Error("duplicate key in " + this.name);
        retained.add(current[i].key);
        return current[i];
      }
      const row = bindPositional(this.columns, splitPipe(line, this.columns));
      const values = this.columns.map(c => toSql(this.name, c, row[c.name]));
      const key = this.primary ? fromSql(values[this.columns.indexOf(this.primary)]) : String(i + 1);
      if (retained.has(key)) throw new Error("duplicate key in " + this.name + ": " + key);
      retained.add(key);
      const previous = old.get(key);
      if (previous?.line === line) return previous.entry;
      const stored = previous
        ? this.update.get(...values, key)
        : this.insert.get(...(this.primary ? values : [key, ...values]));
      const normalized = this.normalized(this.columns.map(c => fromSql(stored![c.name])));
      return line === normalized ? { key } : { key, spelling: { raw: line, normalized }};
    });
    for (const key of old.keys()) if (!retained.has(key)) this.remove.run(key);
    return format;
  }

  private *orderedRows(format: readonly Format[]) {
    const key = this.primary?.name ?? "rowid";
    const records = new Map(this.select.all().map(row => [String(row[key]), row] as const));
    for (const entry of format) {
      const row = records.get(entry.key);
      if (row) yield { row, entry };
      records.delete(entry.key);
    }
    for (const row of records.values()) yield { row, entry: undefined };
  }

  lines(format: readonly Format[]) {
    return Array.from(this.orderedRows(format), ({ row, entry }) => {
      const normalized = this.normalized(this.columns.map(c => fromSql(row[c.name])));
      const spelling = entry?.spelling;
      if (!spelling) return normalized;
      if (spelling.normalized === normalized) return spelling.raw;
      if (!this.name.startsWith("constraint_")) return normalized;

      // 约束编辑只改动个别字段。SQLite 把 REAL 默认值 0.0 读成 0，
      // 沿用未变字段的原始空白、小数精度及省略的尾列，避免整行被改写。
      const cells = splitPipe(spelling.raw, this.columns);
      const before = splitPipe(spelling.normalized, this.columns);
      const after = splitPipe(normalized, this.columns);
      for (let i = 0; i < after.length; i++) {
        if (before[i] !== after[i]) cells[i] = after[i];
      }
      return cells.map(encodeCell).join("|");
    });
  }

  rows(format: readonly Format[]): Row[] {
    return Array.from(this.orderedRows(format), ({ row }) =>
      Object.fromEntries(this.columns.map(c => [c.name, fromSql(row[c.name])])));
  }

}

export type HqpcbxRowFormat = Format;
