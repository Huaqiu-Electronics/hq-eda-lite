/**
 * 装载工程表：.hqpcbx 文本 / .hqpcb SQLite（只读）。
 * 表结构权威在 generated/；本文件只做装载编排。
 */
import fs from "fs";
import path from "path";
import {
  splitPipe,
  parseColumnSpec,
  bindPositional,
  decodeBlobCell,
} from "./codec/plainText";
import { VIEW_TABLES } from "./generated";

export interface ProjectTables {
  path: string;
  kind: string;
  rows: (name: string) => Record<string, string>[];
  tableNames: () => string[];
  stepBlob: (comDefId: string | number) => Buffer | null;
}

/**
 * @param {string} filePath
 * @returns {ProjectTables}
 */
function loadHqpcbx(filePath: string): ProjectTables {
  const abs = path.resolve(filePath);
  const text = fs.readFileSync(abs, "utf8");
  const bag = new Map<string, Record<string, string>[]>();
  const steps = new Map<number, Buffer>();

  let table: string | null = null;
  let columns: { name: string; def: string }[] = [];

  for (const raw of text.split(/\r?\n/)) {
    if (!raw) continue;
    if (raw.startsWith("begin:")) {
      const parts = splitPipe(raw.slice(6));
      table = parts[0] || "";
      columns = parts
        .slice(1)
        .map(parseColumnSpec)
        .filter((c): c is NonNullable<typeof c> => !!c)
        .map((c) => ({ name: c.name, def: c.def }));
      if (!bag.has(table)) bag.set(table, []);
      continue;
    }
    if (raw.startsWith("end:")) {
      table = null;
      columns = [];
      continue;
    }
    if (raw.startsWith("file:")) continue;
    if (!table || !columns.length) continue;
    const row = bindPositional(columns, splitPipe(raw)) as Record<string, string>;
    bag.get(table!)!.push(row);
    if (table === "component_def") {
      const id = Number(row.id || 0);
      const cell = row.step || "";
      if (id && cell && cell.length > 8) {
        try {
          steps.set(Math.trunc(id), decodeBlobCell(cell));
        } catch (_) {}
      }
    }
  }

  return makeProject(abs, "hqpcbx", bag, steps);
}

/**
 * 只读打开 .hqpcb（node:sqlite）；无表时返回空行。
 * @param {string} filePath
 * @returns {ProjectTables}
 */
function openHqpcb(filePath: string): ProjectTables {
  const abs = path.resolve(filePath);
  let DatabaseSync;
  try {
    DatabaseSync = require("node:sqlite").DatabaseSync;
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error("node:sqlite required for .hqpcb ORM open: " + msg);
  }
  const db = new DatabaseSync(abs, { readOnly: true });
  /** @type {Map<string, Record<string,string>[]>} */
  const bag = new Map();
  /** @type {Map<number, Buffer>} */
  const steps = new Map();

  for (const name of VIEW_TABLES) {
    try {
      const stmt = db.prepare("SELECT * FROM " + name);
      const rows = stmt.all().map((r) => stringifyRow(r));
      bag.set(name, rows);
    } catch (_) {
      bag.set(name, []);
    }
  }

  try {
    const stepRows = db.prepare("SELECT id, step FROM component_def").all();
    for (const r of stepRows) {
      if (r && r.step && r.id != null) {
        const buf = Buffer.isBuffer(r.step) ? r.step : Buffer.from(r.step);
        if (buf.length >= 32) steps.set(Math.trunc(Number(r.id)), buf);
      }
    }
  } catch (_) {}

  db.close();
  return makeProject(abs, "hqpcb", bag, steps);
}

/**
 * @param {string} filePath
 * @returns {ProjectTables}
 */
function loadProject(filePath: string): ProjectTables {
  const abs = path.resolve(filePath);
  const ext = path.extname(abs).toLowerCase();
  if (ext === ".hqpcbx") return loadHqpcbx(abs);
  if (ext === ".hqpcb") return openHqpcb(abs);
  throw new Error("orm: unsupported " + ext);
}

/**
 * @param {any} row
 * @returns {Record<string,string>}
 */
function stringifyRow(row: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of Object.keys(row || {})) {
    const v = row[k];
    if (v == null) out[k] = "";
    else if (Buffer.isBuffer(v)) out[k] = "\\b" + v.toString("base64") + " ";
    else out[k] = String(v);
  }
  return out;
}

function makeProject(
  abs: string,
  kind: string,
  bag: Map<string, Record<string, string>[]>,
  steps: Map<number, Buffer>
): ProjectTables {
  return {
    path: abs,
    kind,
    rows(name: string) {
      return bag.get(String(name)) || [];
    },
    tableNames() {
      return [...bag.keys()];
    },
    stepBlob(comDefId: string | number) {
      const id = Math.trunc(Number(comDefId));
      return steps.get(id) || null;
    },
  };
}

export { loadHqpcbx, openHqpcb, loadProject };
