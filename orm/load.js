/**
 * 装载工程表：.hqpcbx 文本 / .hqpcb SQLite（只读）。
 * 表结构权威在 generated/；本文件只做装载编排。
 */
"use strict";

const fs = require("fs");
const path = require("path");
const {
  splitPipe,
  parseColumnSpec,
  bindPositional,
  decodeBlobCell,
} = require("./codec/plainText");
const { VIEW_TABLES } = require("./generated");

/**
 * @typedef {object} ProjectTables
 * @property {string} path
 * @property {string} kind  hqpcbx | hqpcb
 * @property {(name:string)=>Record<string,string>[]} rows
 * @property {()=>string[]} tableNames
 * @property {(comDefId:string|number)=>Buffer|null} stepBlob
 */

/**
 * @param {string} filePath
 * @returns {ProjectTables}
 */
function loadHqpcbx(filePath) {
  const abs = path.resolve(filePath);
  const text = fs.readFileSync(abs, "utf8");
  /** @type {Map<string, Record<string,string>[]>} */
  const bag = new Map();
  /** @type {Map<number, Buffer>} */
  const steps = new Map();

  let table = null;
  /** @type {{name:string,def:string}[]} */
  let columns = [];

  for (const raw of text.split(/\r?\n/)) {
    if (!raw) continue;
    if (raw.startsWith("begin:")) {
      const parts = splitPipe(raw.slice(6));
      table = parts[0] || "";
      columns = parts
        .slice(1)
        .map(parseColumnSpec)
        .filter(Boolean)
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
    const row = bindPositional(columns, splitPipe(raw));
    bag.get(table).push(row);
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
function openHqpcb(filePath) {
  const abs = path.resolve(filePath);
  let DatabaseSync;
  try {
    DatabaseSync = require("node:sqlite").DatabaseSync;
  } catch (e) {
    throw new Error(
      "node:sqlite required for .hqpcb ORM open: " + (e && e.message ? e.message : e)
    );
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
function loadProject(filePath) {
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
function stringifyRow(row) {
  /** @type {Record<string,string>} */
  const out = {};
  for (const k of Object.keys(row || {})) {
    const v = row[k];
    if (v == null) out[k] = "";
    else if (Buffer.isBuffer(v)) out[k] = "\\b" + v.toString("base64") + " ";
    else out[k] = String(v);
  }
  return out;
}

/**
 * @param {string} abs
 * @param {string} kind
 * @param {Map<string, Record<string,string>[]>} bag
 * @param {Map<number, Buffer>} steps
 * @returns {ProjectTables}
 */
function makeProject(abs, kind, bag, steps) {
  return {
    path: abs,
    kind,
    rows(name) {
      return bag.get(String(name)) || [];
    },
    tableNames() {
      return [...bag.keys()];
    },
    stepBlob(comDefId) {
      const id = Math.trunc(Number(comDefId));
      return steps.get(id) || null;
    },
  };
}

module.exports = {
  loadHqpcbx,
  openHqpcb,
  loadProject,
};
