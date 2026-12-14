import { getTableMeta } from "../../orm/generated/tableMeta";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  bindPositional,
  encodeCell,
  parseColumnSpec,
  splitPipe,
} from "../../orm/codec/plainText";
import type { BoardSpatialIndex } from "./boardSpatial";
import { parseSections, serializeSections, typedId } from "./sections";

export type Row = Record<string, string>;
export type Input = Record<string, unknown>;
export type HttpErrorStatus = 400 | 403 | 404 | 409 | 422 | 500 | 503;
type Section = { header: string; rows: string[] };

export class BoardError extends Error {
  readonly status: HttpErrorStatus;
  readonly details?: Record<string, unknown>;
  constructor(status: HttpErrorStatus, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "BoardError";
    this.status = status;
    this.details = details;
  }
}

export function boardError(
  status: HttpErrorStatus,
  message: string,
  details?: Record<string, unknown>,
) {
  return new BoardError(status, message, details);
}

export function safeRealpath(filePath: string): string {
  const abs = path.resolve(filePath);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

const boardLocks = new Map<string, Promise<unknown>>();

export async function withBoardFileLock<T>(
  filePath: string,
  fn: () => T | Promise<T>,
): Promise<T> {
  const key = safeRealpath(filePath);
  const prev = boardLocks.get(key) ?? Promise.resolve();
  const run = prev.then(
    () => fn(),
    () => fn(),
  );
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  boardLocks.set(key, tail);
  try {
    return await run;
  } finally {
    if (boardLocks.get(key) === tail) {
      boardLocks.delete(key);
    }
  }
}

class EditableTable {
  readonly rows: Row[];
  private readonly indexes = new Map<string, Map<string, Row[]>>();
  readonly touchedIds = new Set<string>();
  // Only stable identity and ownership columns are indexed during a transaction.
  lookup(
    column: "id" | "object_id" | "parent_node_id",
    value: string,
  ): readonly Row[] {
    let index = this.indexes.get(column);
    if (!index) {
      index = new Map();
      for (const row of this.rows) {
        if (!index.has(row[column])) index.set(row[column], []);
        index.get(row[column])!.push(row);
      }
      this.indexes.set(column, index);
    }
    return index.get(value) ?? [];
  }
  private readonly columns;
  private readonly original = new Map<Row, { line: string; values: Row }>();
  constructor(private section: Section) {
    this.columns = splitPipe(section.header.slice(6))
      .slice(1)
      .map(parseColumnSpec);
    if (this.columns.some((c) => !c))
      throw boardError(400, "invalid table header");
    this.rows = section.rows.map((line) => {
      const row = bindPositional(this.columns, splitPipe(line, this.columns.length)) as Row;
      this.original.set(row, { line, values: { ...row } });
      return row;
    });
  }

  add(values: Row) {
    const row = Object.assign(bindPositional(this.columns, []) as Row, values);
    this.rows.push(row);
    if (row.id) this.touchedIds.add(row.id);
    for (const [key, index] of this.indexes) {
      if (!index.has(row[key])) index.set(row[key], []);
      index.get(row[key])!.push(row);
    }
    return row;
  }

  remove(row: Row) {
    const i = this.rows.indexOf(row);
    if (i >= 0) {
      this.rows.splice(i, 1);
      this.indexes.clear();
    }
  }

  flush() {
    this.section.rows = this.rows.map((row) => {
      const old = this.original.get(row);
      if (old && Object.keys(row).every((k) => row[k] === old.values[k]))
        return old.line;
      for (const k of Object.keys(row)) {
        if (!this.columns.some((c) => c!.name === k))
          throw boardError(400, "board schema missing column " + k);
      }
      return this.columns
        .map((c) => (row[c!.name] === c!.def ? "" : encodeCell(row[c!.name])))
        .join("|");
    });
  }
}

export class BoardEdit {
  private readonly sections: ReturnType<typeof parseSections>;
  private readonly tables = new Map<string, EditableTable>();
  private readonly ids = new Map<string, bigint>();
  private siblingOrder?: Map<string, number>;
  readonly spatial?: BoardSpatialIndex;
  constructor(source: string | ReturnType<typeof parseSections>, spatial?: BoardSpatialIndex) {
    this.sections = typeof source === "string" ? parseSections(source) : source;
    this.spatial = spatial;
  }

  hasTable(name: string): boolean {
    return this.sections.tables.has(name);
  }

  table(name: string) {
    let table = this.tables.get(name);
    if (!table) {
      // Older .hqpcbx files predate polygon pads. Add the dictionary sections
      // lazily on the first contour write, preserving the original envelope.
      if (!this.hasTable(name) && (name === "pad_geometry_contour" || name === "pad_geometry_contour_segment")) {
        const columns = getTableMeta(name).columns.map(c => [c.name, c.sqlType, c.defaultValue].join(":"));
        const section = { header: ["begin:" + name, ...columns].join("|"), rows: [], end: "end:" + name };
        const i = this.sections.lines.findIndex(line => typeof line === "string" && line.trim() === "file:finish");
        if (i < 0) throw boardError(400, "missing file:finish");
        this.sections.lines.splice(i, 0, section);
        this.sections.tables.set(name, section);
      }
      const section = this.sections.tables.get(name);
      if (!section) throw boardError(400, "board missing table " + name);
      table = new EditableTable(section);
      this.tables.set(name, table);
    }
    return table;
  }

  rows(name: string): Row[] {
    return this.sections.tables.has(name) ? this.table(name).rows : [];
  }

  markSpatialDirty(tableName: string, id: string) {
    if (!id || !this.sections.tables.has(tableName)) return;
    this.table(tableName).touchedIds.add(id);
  }

  spatialDirtyIds(tableName: string): ReadonlySet<string> {
    return this.tables.get(tableName)?.touchedIds ?? new Set<string>();
  }

  private readMaxId(name: string, type: number): bigint {
    let max = BigInt(typedId(type, 0));
    const typeBig = BigInt(type);
    for (const row of this.rows(name)) {
      if (!/^\d+$/.test(row.id)) continue;
      const id = BigInt(row.id);
      if (id >> 48n === typeBig && id > max) max = id;
    }
    const markerKey = "pcb_lite.max_id." + name;
    for (const row of this.rows("global")) {
      if (row.key !== markerKey || !/^\d+$/.test(row.value)) continue;
      const val = BigInt(row.value);
      if (val >> 48n === typeBig && val > max) max = val;
    }
    return max;
  }

  recordMaxId(name: string, type: number, idStr: string) {
    if (!/^\d+$/.test(idStr)) return;
    const val = BigInt(idStr);
    const typeBig = BigInt(type);
    if (val >> 48n !== typeBig) return;
    const cur = this.ids.get(name) ?? this.readMaxId(name, type);
    const nextMax = val > cur ? val : cur;
    this.ids.set(name, nextMax);
    if (!this.sections.tables.has("global")) {
      const section = {
        header: "begin:global|id:INTEGER:-1|key:TEXT:''|value:TEXT:''",
        rows: [] as string[],
        end: "end:global",
      };
      this.sections.tables.set("global", section);
      const finishIdx = this.sections.lines.findIndex(
        (line) => typeof line === "string" && line.trim() === "file:finish",
      );
      if (finishIdx >= 0) {
        this.sections.lines.splice(finishIdx, 0, section);
      } else {
        const lastIdx = this.sections.lines.length - 1;
        if (lastIdx >= 0 && this.sections.lines[lastIdx] === "") {
          this.sections.lines.splice(lastIdx, 0, section);
        } else {
          this.sections.lines.push(section);
        }
      }
    }
    const markerKey = "pcb_lite.max_id." + name;
    const globalTable = this.table("global");
    const existing = globalTable.rows.find((r) => r.key === markerKey);
    if (existing) {
      existing.value = String(nextMax);
      return;
    }
    let minId = 0;
    for (const r of globalTable.rows) {
      const n = Number(r.id);
      if (Number.isFinite(n) && n < minId) minId = Math.trunc(n);
    }
    const gid = Math.min(-100, minId - 1);
    globalTable.add({
      id: String(gid),
      key: markerKey,
      value: String(nextMax),
    });
  }

  nextId(name: string, type: number) {
    const max = this.ids.get(name) ?? this.readMaxId(name, type);
    const next = String(max + 1n);
    this.recordMaxId(name, type, next);
    return next;
  }

  addNode(objectId: string, parent = "0") {
    const id = this.nextId("object_node", 18);
    if (!this.siblingOrder) {
      this.siblingOrder = new Map();
      for (const node of this.rows("object_node"))
        this.siblingOrder.set(
          node.parent_node_id,
          Math.max(
            this.siblingOrder.get(node.parent_node_id) ?? 0,
            Number(node.sort_order),
          ),
        );
    }
    const order = (this.siblingOrder.get(parent) ?? 0) + 1;
    this.siblingOrder.set(parent, order);
    this.table("object_node").add({
      id,
      object_id: objectId,
      parent_node_id: parent,
      sort_order: String(order),
    });
    return id;
  }

  children(objectId: string) {
    const nodes = this.table("object_node");
    const parent = nodes.lookup("object_id", objectId)[0];
    const children = new Set<string>();
    if (!parent) return children;
    const pending = [parent];
    const visited = new Set([parent.id]);
    while (pending.length) {
      for (const node of nodes.lookup("parent_node_id", pending.pop()!.id)) {
        if (visited.has(node.id))
          throw boardError(409, "cycle in object tree");
        visited.add(node.id);
        children.add(node.object_id);
        pending.push(node);
      }
    }
    return children;
  }

  toSections() {
    for (const table of this.tables.values()) table.flush();
    return this.sections;
  }

  serialize() {
    return serializeSections(this.toSections());
  }
}

export function editBoard<T>(file: string, edit: (board: BoardEdit) => T): T {
  if (path.extname(file).toLowerCase() !== ".hqpcbx")
    throw boardError(403, "editing requires writable .hqpcbx");
  let target: string;
  try {
    target = fs.realpathSync(file);
  } catch {
    throw boardError(404, "board not found: " + file);
  }
  const board = new BoardEdit(fs.readFileSync(target, "utf8"));
  const result = edit(board);
  writeBoardFile(target, board.serialize());
  return result;
}

export function isBoardReadonly(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.W_OK);
    return false;
  } catch {
    return true;
  }
}

/** 只读时建议的另存文件名，保留 .hqpcbx 后缀。 */
export function saveAsFileName(filePath: string): string {
  const base = path.basename(filePath).replace(/\.hqpcbx$/i, "") || "project";
  return base + "_另存.hqpcbx";
}

export function readonlySaveMessage(filePath: string): string {
  return "源文件为只读，不能保存。可以另存为 " + saveAsFileName(filePath) + "。";
}

/** 由保存目录和工程文件名得到目标 .hqpcbx。都省略时写回源文件。 */
export function resolveProjectSavePath(source: string, input: Record<string, unknown> = {}): string {
  const rawName = String(input.name ?? input.fileName ?? input.filename ?? "").trim();
  const rawDir = String(input.directory ?? input.dir ?? "").trim();
  const explicit = String(input.path ?? input.dest ?? input.to ?? "").trim();
  if (!rawName && !rawDir && !explicit) return source;

  let fileName = "";
  if (rawName) {
    if (rawName !== path.basename(rawName) || rawName.includes(".."))
      throw boardError(400, "invalid project name");
    if (rawName.toLowerCase().endsWith(".hqpcbx")) fileName = rawName;
    else if (path.extname(rawName)) throw boardError(400, "project name must end with .hqpcbx");
    else fileName = rawName + ".hqpcbx";
  }

  if (fileName) {
    let directory = rawDir;
    if (!directory && explicit) {
      const resolved = path.resolve(explicit);
      directory = resolved.toLowerCase().endsWith(".hqpcbx") ? path.dirname(resolved) : resolved;
    }
    if (!directory) directory = path.dirname(source);
    return path.join(path.resolve(directory), fileName);
  }

  const resolved = path.resolve(explicit || rawDir);
  if (resolved.toLowerCase().endsWith(".hqpcbx")) return resolved;
  return path.join(resolved, path.basename(source));
}

export function writeBoardFile(target: string, data: string) {
  const tmp = target + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(tmp, data, { flag: "wx", mode: fs.statSync(target, { throwIfNoEntry: false })?.mode });
    fs.renameSync(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function numberArg(value: unknown, name: string) {
  if (typeof value !== "number" || !Number.isFinite(value))
    throw boardError(400, name + " must be a finite number");
  return value;
}

export function dbu(value: number) {
  const n = Math.round(value * 1e6);
  if (!Number.isSafeInteger(n))
    throw boardError(400, "coordinate out of range");
  return n;
}

export function targetPosition(row: Row, args: Input) {
  if (
    (args.x !== undefined || args.y !== undefined) &&
    (args.dx !== undefined || args.dy !== undefined)
  )
    throw boardError(400, "use absolute or relative coordinates");
  if (args.x !== undefined || args.y !== undefined)
    return {
      x: args.x === undefined ? Number(row.x_mm) : dbu(numberArg(args.x, "x")),
      y: args.y === undefined ? Number(row.y_mm) : dbu(numberArg(args.y, "y")),
    };
  return {
    x: dbu(
      Number(row.x_mm) / 1e6 +
        (args.dx !== undefined ? numberArg(args.dx, "dx") : 0),
    ),
    y: dbu(
      Number(row.y_mm) / 1e6 +
        (args.dy !== undefined ? numberArg(args.dy, "dy") : 0),
    ),
  };
}
