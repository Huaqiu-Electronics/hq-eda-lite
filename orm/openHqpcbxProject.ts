/**
 * File → 打开：校验 .hqpcbx 完整性，按数据字典版本执行
 * orm/generated/HQPCBLite_Table_Initialization.sql，导入工程表并建立 RTree。
 */
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { bindPositional, parseColumnSpec, splitPipe } from "./codec/plainText";
import { isCopperNull } from "./copperLayout";
import { indexAreaFigures } from "./hqpcbxTable";
import { RTreeDAO, createRTreeRow } from "./RTreeJS";
import type { RTreeRow } from "./RTreeJS";
import { parseSections, type BoardSections } from "../src/board/sections";
import { safeRealpath } from "../src/board/boardEdit";
import { TableId } from "../src/kicad/write/ids";

export const OPEN_PROJECT_OK = "打开工程文件成功";
export const OPEN_PROJECT_FAIL = "打开工程文件失败。";
export const OPEN_PROJECT_DAMAGED = "工程数据损坏，不能打开。";
export const DICTIONARY_SCRIPT_NAME = "HQPCBLite_Table_Initialization.sql";

export interface OpenedTextProject {
  ok: boolean;
  message: string;
  detail?: string;
  database?: DatabaseSync;
  dictVersion?: string;
  tableCount?: number;
  rowCount?: number;
  rtreeCount?: number;
}

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const openedProjects = new Map<string, DatabaseSync>();

type Column = { name: string; type: string; def: string };
type SqlColumn = { name: string; affinity: "INTEGER" | "REAL" | "BLOB" | "TEXT" };

function quote(name: string): string {
  if (!IDENT.test(name)) throw new Error("invalid identifier: " + name);
  return '"' + name + '"';
}

function dictionaryScriptPath(): string {
  const candidates = [
    path.join(__dirname, "generated", DICTIONARY_SCRIPT_NAME),
    path.join(process.cwd(), "orm", "generated", DICTIONARY_SCRIPT_NAME),
    path.resolve(__dirname, "../../orm/generated", DICTIONARY_SCRIPT_NAME),
  ];
  for (const file of candidates) {
    if (fs.existsSync(file)) return file;
  }
  throw new Error("missing dictionary script " + DICTIONARY_SCRIPT_NAME);
}

export function readDictionaryScript(): { version: string; sql: string; path: string } {
  const file = dictionaryScriptPath();
  const sql = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  const matched = sql.match(/^--\s*Version:\s*(\S+)\s*$/m);
  return { version: matched ? matched[1] : "", sql, path: file };
}

function headerColumns(header: string): { name: string; columns: Column[] } | null {
  if (!header.startsWith("begin:")) return null;
  const parts = splitPipe(header.slice(6));
  const name = parts[0] || "";
  if (!IDENT.test(name)) return null;
  const columns: Column[] = [];
  for (const spec of parts.slice(1)) {
    const col = parseColumnSpec(spec);
    if (!col || !IDENT.test(col.name) || !col.type) return null;
    columns.push(col);
  }
  return { name, columns };
}

function nonEmptyLines(text: string): string[] {
  return text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((line) => line.trim() !== "");
}

function dictVersionOf(sections: BoardSections): string | null {
  const section = sections.tables.get("project_meta");
  if (!section) return null;
  const header = headerColumns(section.header);
  if (!header || !header.columns.some((col) => col.name === "key") || !header.columns.some((col) => col.name === "value")) {
    return null;
  }
  for (const line of section.rows) {
    if (!line.trim()) continue;
    const row = bindPositional(header.columns, splitPipe(line, header.columns)) as Record<string, string>;
    if (row.key === "dict_version" && String(row.value || "").trim()) return String(row.value).trim();
  }
  return null;
}

/** 帧头、file:finish、表闭合、以及 project_meta.dict_version 齐全才算完整。 */
export function inspectHqpcbx(text: string): { ok: true; dictVersion: string; sections: BoardSections } | { ok: false; detail: string } {
  if (!text || !String(text).trim()) return { ok: false, detail: "empty project" };
  const lines = nonEmptyLines(String(text));
  const header = lines[0] || "";
  if (!header.startsWith("file:hq-pcbx|") || !header.includes("|version:")) {
    return { ok: false, detail: "missing file:hq-pcbx header" };
  }
  if (lines[lines.length - 1] !== "file:finish") {
    return { ok: false, detail: "missing file:finish" };
  }
  let sections: BoardSections;
  try {
    sections = parseSections(String(text).replace(/^\uFEFF/, ""));
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
  if (sections.tables.size === 0) return { ok: false, detail: "no project tables" };
  for (const section of sections.tables.values()) {
    if (!headerColumns(section.header)) return { ok: false, detail: "invalid table header: " + section.header };
  }
  const dictVersion = dictVersionOf(sections);
  if (!dictVersion) return { ok: false, detail: "missing project_meta.dict_version" };
  return { ok: true, dictVersion, sections };
}

function openDatabase(): DatabaseSync {
  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
  // 工程 id 超过 Number.MAX_SAFE_INTEGER。默认配置下 StatementSync.run()
  // 会把 lastInsertRowid 转成 number 并抛错，因此整库按 BigInt 读写。
  return new DatabaseSync(":memory:", { readBigInts: true });
}

function affinityOf(type: string): SqlColumn["affinity"] {
  const token = type.toUpperCase();
  if (token.includes("INT")) return "INTEGER";
  if (token.includes("REAL") || token.includes("FLOA") || token.includes("DOUB")) return "REAL";
  if (token.includes("BLOB")) return "BLOB";
  return "TEXT";
}

function integerLiteral(value: string): string {
  const token = value.trim();
  if (!/^[+-]?\d+$/.test(token)) throw new Error("invalid integer " + JSON.stringify(value));
  return BigInt(token).toString();
}

function toParam(affinity: SqlColumn["affinity"], value: string): SQLInputValue {
  if (affinity === "INTEGER") {
    const literal = integerLiteral(value);
    const n = BigInt(literal);
    if (n > BigInt(Number.MAX_SAFE_INTEGER) || n < BigInt(Number.MIN_SAFE_INTEGER)) return n;
    return Number(n);
  }
  if (affinity === "REAL") {
    const n = Number(value);
    if (!Number.isFinite(n)) throw new Error("invalid real " + JSON.stringify(value));
    return n;
  }
  if (affinity === "BLOB") {
    const payload = value.startsWith("\\b") ? value.slice(2).trim() : value.trim();
    return payload ? Buffer.from(payload, "base64") : Buffer.alloc(0);
  }
  return value;
}

function tableColumns(db: DatabaseSync, name: string): SqlColumn[] {
  const stmt = db.prepare("PRAGMA table_info(" + quote(name) + ")");
  const rows = stmt.all() as { name?: string; type?: string }[];
  return rows
    .filter((row) => row.name && IDENT.test(row.name))
    .map((row) => ({ name: row.name!, affinity: affinityOf(String(row.type || "")) }));
}

function knownTables(db: DatabaseSync): Set<string> {
  const rows = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
  ).all() as { name: string }[];
  return new Set(rows.map((row) => row.name));
}

function importTables(db: DatabaseSync, sections: BoardSections): { tableCount: number; rowCount: number } {
  const known = knownTables(db);
  let rowCount = 0;
  db.exec("BEGIN");
  try {
    for (const [name, section] of sections.tables) {
      if (!known.has(name)) throw new Error("project table is not in dictionary schema: " + name);
      const header = headerColumns(section.header);
      if (!header) throw new Error("invalid table header: " + name);
      const columns = tableColumns(db, name);
      const byName = new Map(columns.map((col) => [col.name, col]));
      const used = header.columns.filter((col) => byName.has(col.name));
      if (used.length === 0) continue;
      const insert = db.prepare(
        "INSERT INTO " + quote(name) + " (" + used.map((col) => quote(col.name)).join(", ") +
        ") VALUES (" + used.map(() => "?").join(", ") + ")"
      );
      for (const line of section.rows) {
        if (!line.trim()) continue;
        const row = bindPositional(header.columns, splitPipe(line, header.columns));
        insert.run(...used.map(col => {
          const value = row[col.name] ?? "";
          if (isCopperNull(name, col.name, value)) return null;
          return toParam(byName.get(col.name)!.affinity, value);
        }));
        rowCount++;
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* schema stays; connection is discarded by the caller */ }
    throw error;
  }
  return { tableCount: known.size, rowCount };
}

function coord(value: unknown): number {
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (value == null || value === "") return 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function safeInt(value: unknown): number | null {
  if (typeof value === "bigint") {
    if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) return null;
    return Number(value);
  }
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && /^[+-]?\d+$/.test(value)) return safeInt(BigInt(value));
  return null;
}

function idKey(value: unknown): string | null {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number" && Number.isFinite(value)) return String(Math.trunc(value));
  if (typeof value === "string" && /^[+-]?\d+$/.test(value)) return value.replace(/^\+/, "");
  return null;
}

function segmentBox(
  x1: number, y1: number, x2: number, y2: number,
  width = 0, cx = 0, cy = 0, radius = 0,
): { minx: number; maxx: number; miny: number; maxy: number } {
  let minx = Math.min(x1, x2);
  let maxx = Math.max(x1, x2);
  let miny = Math.min(y1, y2);
  let maxy = Math.max(y1, y2);
  if (radius) {
    const r = Math.abs(radius);
    minx = Math.min(minx, cx - r);
    maxx = Math.max(maxx, cx + r);
    miny = Math.min(miny, cy - r);
    maxy = Math.max(maxy, cy + r);
  }
  const pad = Math.abs(width) / 2;
  return { minx: minx - pad, maxx: maxx + pad, miny: miny - pad, maxy: maxy + pad };
}

function originBox(x: number, y: number, w: number, h: number, d = 0) {
  const width = w || d || 0;
  const height = h || d || 0;
  return {
    minx: Math.min(x, x + width),
    maxx: Math.max(x, x + width),
    miny: Math.min(y, y + height),
    maxy: Math.max(y, y + height),
  };
}

interface GeomSpec {
  table: string;
  type: number;
  layer?: string;
  net?: string;
  shape?: string;
  jsonNet?: string;
  mode: "segment" | "bbox" | "point" | "origin" | "label";
  x1?: string;
  y1?: string;
  x2?: string;
  y2?: string;
  width?: string;
  cx?: string;
  cy?: string;
  radius?: string;
  minx?: string;
  miny?: string;
  maxx?: string;
  maxy?: string;
  x?: string;
  y?: string;
  w?: string;
  h?: string;
  d?: string;
  left?: string;
  bottom?: string;
}

const GEOM_TABLES: GeomSpec[] = [
  { table: "trace_segment", type: TableId.TraceSegment, layer: "layer_id", shape: "segment_type", jsonNet: "raw_geom_json", mode: "segment", x1: "x1_mm", y1: "y1_mm", x2: "x2_mm", y2: "y2_mm", width: "width_mm", cx: "cx_mm", cy: "cy_mm", radius: "radius_mm" },
  { table: "trace_path", type: TableId.TracePath, layer: "layer_id", net: "net_id", mode: "segment", x1: "x1_mm", y1: "y1_mm", x2: "x2_mm", y2: "y2_mm", width: "width_mm" },
  { table: "via", type: TableId.Via, layer: "layer_from_id", net: "net_id", mode: "bbox", minx: "bbox_min_x", miny: "bbox_min_y", maxx: "bbox_max_x", maxy: "bbox_max_y", x: "x_mm", y: "y_mm" },
  { table: "copper_pour", type: TableId.CopperPour, layer: "layer_id", net: "net_id", shape: "geometry_type", mode: "bbox", minx: "min_x", miny: "min_y", maxx: "max_x", maxy: "max_y" },
  { table: "copper_pour_segment", type: TableId.CopperPourSegment, shape: "segment_type", mode: "segment", x1: "x1", y1: "y1", x2: "x2", y2: "y2", cx: "cx", cy: "cy", radius: "radius" },
  { table: "area_figure", type: TableId.AreaFigure, layer: "layer_id", shape: "geometry_type", mode: "origin", x: "origin_x_mm", y: "origin_y_mm", w: "width_mm", h: "height_mm", d: "diameter_mm" },
  { table: "area_figure_segment", type: TableId.AreaFigureSegment, shape: "segment_type", mode: "segment", x1: "x1", y1: "y1", x2: "x2", y2: "y2", cx: "cx", cy: "cy", radius: "radius" },
  { table: "component_instance", type: TableId.ComponentInstance, layer: "layer_id", mode: "point", x: "x_mm", y: "y_mm" },
  { table: "component_pin", type: TableId.ComponentPin, layer: "layer_from_id", net: "net_id", mode: "point", x: "abs_x_mm", y: "abs_y_mm" },
  { table: "graphic_path", type: TableId.GraphicPath, layer: "layer_id", mode: "origin", x: "origin_x_mm", y: "origin_y_mm", w: "width_mm", h: "height_mm" },
  { table: "graphic_path_segment", type: TableId.GraphicPathSegment, shape: "segment_type", mode: "segment", x1: "x1_mm", y1: "y1_mm", x2: "x2_mm", y2: "y2_mm", width: "line_width_mm", cx: "cx_mm", cy: "cy_mm", radius: "radius_mm" },
  { table: "graphic_label", type: TableId.GraphicLabel, layer: "layer_id", mode: "label", left: "box_left_mm", bottom: "box_bottom_mm", w: "box_width_mm", h: "box_height_mm", x: "origin_x_mm", y: "origin_y_mm" },
  { table: "graphic_barcode", type: TableId.GraphicBarcode, layer: "layerId", mode: "origin", x: "originXMm", y: "originYMm", w: "areaWidthMm", h: "areaHeightMm" },
  { table: "line_figure", type: TableId.LineFigure, layer: "layer_id", mode: "origin", x: "origin_x_mm", y: "origin_y_mm", w: "width_mm", h: "height_mm" },
  { table: "line_figure_segment", type: TableId.LineFigureSegment, shape: "segment_type", mode: "segment", x1: "x1_mm", y1: "y1_mm", x2: "x2_mm", y2: "y2_mm", cx: "cx_mm", cy: "cy_mm", radius: "radius_mm" },
  { table: "rat", type: TableId.Rat, net: "netId", mode: "segment", x1: "x1Mm", y1: "y1Mm", x2: "x2Mm", y2: "y2Mm" },
];

function netFromJson(value: unknown): number {
  if (typeof value !== "string" || !value.trim()) return 0;
  try {
    const parsed = JSON.parse(value) as { netId?: unknown; net_id?: unknown };
    return safeInt(parsed.netId ?? parsed.net_id) ?? 0;
  } catch {
    return 0;
  }
}

function boundsOf(row: Record<string, unknown>, spec: GeomSpec) {
  if (spec.mode === "segment") {
    return segmentBox(
      coord(row[spec.x1!]), coord(row[spec.y1!]), coord(row[spec.x2!]), coord(row[spec.y2!]),
      spec.width ? coord(row[spec.width]) : 0,
      spec.cx ? coord(row[spec.cx]) : 0,
      spec.cy ? coord(row[spec.cy]) : 0,
      spec.radius ? coord(row[spec.radius]) : 0,
    );
  }
  if (spec.mode === "bbox") {
    const box = {
      minx: coord(row[spec.minx!]),
      miny: coord(row[spec.miny!]),
      maxx: coord(row[spec.maxx!]),
      maxy: coord(row[spec.maxy!]),
    };
    if (!box.minx && !box.miny && !box.maxx && !box.maxy && spec.x && spec.y) {
      const x = coord(row[spec.x]);
      const y = coord(row[spec.y]);
      return { minx: x, maxx: x, miny: y, maxy: y };
    }
    return box;
  }
  if (spec.mode === "point") {
    const x = coord(row[spec.x!]);
    const y = coord(row[spec.y!]);
    return { minx: x, maxx: x, miny: y, maxy: y };
  }
  if (spec.mode === "label") {
    const w = coord(row[spec.w!]);
    const h = coord(row[spec.h!]);
    if (w || h) return originBox(coord(row[spec.left!]), coord(row[spec.bottom!]), w, h);
    const x = coord(row[spec.x!]);
    const y = coord(row[spec.y!]);
    return { minx: x, maxx: x, miny: y, maxy: y };
  }
  return originBox(coord(row[spec.x!]), coord(row[spec.y!]), coord(row[spec.w!]), coord(row[spec.h!]), spec.d ? coord(row[spec.d]) : 0);
}

function selectAll(db: DatabaseSync, name: string): Record<string, unknown>[] {
  const stmt = db.prepare("SELECT * FROM " + quote(name));
  stmt.setReadBigInts(true);
  return stmt.all() as Record<string, unknown>[];
}

function buildRTree(db: DatabaseSync): number {
  const parents = new Map<string, number>();
  if (knownTables(db).has("object_node")) {
    for (const row of selectAll(db, "object_node")) {
      const key = idKey(row.object_id);
      if (!key || parents.has(key)) continue;
      parents.set(key, safeInt(row.parent_node_id) ?? 0);
    }
  }
  const present = knownTables(db);
  const seen = new Set<number>();
  const rows: RTreeRow[] = [];
  for (const spec of GEOM_TABLES) {
    if (!present.has(spec.table)) continue;
    for (const row of selectAll(db, spec.table)) {
      const id = safeInt(row.id);
      if (id == null || id <= 0 || seen.has(id)) continue;
      seen.add(id);
      const box = boundsOf(row, spec);
      const net = spec.net ? (safeInt(row[spec.net]) ?? 0) : spec.jsonNet ? netFromJson(row[spec.jsonNet]) : 0;
      rows.push(createRTreeRow({
        id,
        ...box,
        layer: spec.layer ? (safeInt(row[spec.layer]) ?? 0) : 0,
        net,
        type: spec.type,
        parent: parents.get(String(id)) ?? 0,
        shapetype: spec.shape ? (safeInt(row[spec.shape]) ?? 0) : 0,
      }));
    }
  }
  const dao = new RTreeDAO(db);
  dao.createTable();
  if (rows.length) dao.batchInsert(rows);
  return dao.count();
}

/**
 * 打开工程文本。成功时调用方持有 database，须 close，或交给 rememberOpenedProject。
 */
export function openHqpcbxText(text: string): OpenedTextProject {
  const inspected = inspectHqpcbx(text);
  if (inspected.ok === false) return { ok: false, message: OPEN_PROJECT_DAMAGED, detail: inspected.detail };
  let script: { version: string; sql: string };
  try {
    script = readDictionaryScript();
  } catch (error) {
    return { ok: false, message: OPEN_PROJECT_FAIL, detail: error instanceof Error ? error.message : String(error) };
  }
  if (!script.version || script.version !== inspected.dictVersion) {
    return {
      ok: false,
      message: OPEN_PROJECT_FAIL,
      detail: "no initialization script for dictionary version " + inspected.dictVersion,
    };
  }
  const db = openDatabase();
  try {
    db.exec("PRAGMA foreign_keys = OFF");
    db.exec(script.sql);
    const imported = importTables(db, inspected.sections);
    indexAreaFigures(db);
    const rtreeCount = buildRTree(db);
    return {
      ok: true,
      message: OPEN_PROJECT_OK,
      database: db,
      dictVersion: inspected.dictVersion,
      tableCount: imported.tableCount,
      rowCount: imported.rowCount,
      rtreeCount,
    };
  } catch (error) {
    try { db.close(); } catch { /* already failing */ }
    return { ok: false, message: OPEN_PROJECT_FAIL, detail: error instanceof Error ? error.message : String(error) };
  }
}

export function rememberOpenedProject(filePath: string, database: DatabaseSync): void {
  const key = safeRealpath(filePath);
  const prev = openedProjects.get(key);
  if (prev && prev !== database) {
    try { prev.close(); } catch { /* replaced project */ }
  }
  openedProjects.set(key, database);
}

export function closeOpenedProject(filePath: string): void {
  const key = safeRealpath(filePath);
  const db = openedProjects.get(key);
  if (!db) return;
  openedProjects.delete(key);
  try { db.close(); } catch { /* already closed */ }
}

export function openedProject(filePath: string): DatabaseSync | null {
  return openedProjects.get(safeRealpath(filePath)) ?? null;
}

export function openHqpcbxFile(filePath: string): OpenedTextProject {
  const abs = path.resolve(filePath);
  let text: string;
  try {
    text = fs.readFileSync(abs, "utf8");
  } catch (error) {
    return { ok: false, message: OPEN_PROJECT_FAIL, detail: error instanceof Error ? error.message : String(error) };
  }
  const opened = openHqpcbxText(text);
  if (!opened.ok || !opened.database) return opened;
  rememberOpenedProject(abs, opened.database);
  return opened;
}
