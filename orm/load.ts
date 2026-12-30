/**
 * 装载工程表：.hqpcbx 文本 / .hqpcb SQLite（只读）。
 * 表结构权威在 generated/；本文件只做装载编排。
 */
import fs from "fs";
import { constants } from "node:buffer";
import { textLines } from "./codec/textLines";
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
 * Allegro 等导出的 KV 行：`table|id|key：value|key：value|…`（全角或半角冒号）。
 * @param {string} raw
 * @returns {{ table: string, row: Record<string, string> }|null}
 */
function parseKvHqpcbxLine(raw: string): { table: string; row: Record<string, string> } | null {
  const parts = splitPipe(raw);
  if (parts.length < 2) return null;
  const table = parts[0];
  if (!table || table.includes(":")) return null;
  const row: Record<string, string> = { id: parts[1] };
  for (let i = 2; i < parts.length; i++) {
    const cell = parts[i];
    let idx = cell.indexOf("："); // fullwidth
    let keyLen = 1;
    if (idx < 0) {
      idx = cell.indexOf(":");
      keyLen = 1;
    }
    if (idx <= 0) continue;
    const key = cell.slice(0, idx);
    const val = cell.slice(idx + keyLen);
    if (key) row[key] = val;
  }
  return { table, row };
}

type NetRecord = Record<string, string>;
type NetLine = {
  raw: string;
  columns: { name: string; type: string; def: string }[];
  row: NetRecord;
};

/**
 * DAO 的 |/ 既可能是字面竖线，也可能是分列后以 / 开头的值。
 * 由正式网络类成员或间距规则引用及列位置证明唯一拆分。
 * 同一网络出现在多个类中时，不能用成员表消除歧义。
 */
function bindNetReferences(lines: NetLine[], classes: NetRecord[], spaces: NetRecord[]) {
  if (!lines.length) return;
  const rules = new Set(spaces.map(r => r.rulename).filter(Boolean));
  const membership = new Map<string, string | null>();
  for (const group of classes) {
    for (const id of (group.member || "").split(/\s+/)) {
      if (id) membership.set(id, membership.has(id) ? null : group.name);
    }
  }
  for (const { raw, columns, row } of lines) {
    const name = membership.get(row.id);
    const parts = raw.split("|");
    if (parts[0] !== row.id || !/^[0-9]+$/.test(row.id) ||
        columns[0]?.name !== "id" || columns[0].type !== "INTEGER" ||
        columns[1]?.name !== "netname") continue;
    let end = columns.findIndex(c => c.name === "netclass");
    if (classes.length) {
      // 成员 ID 唯一，且对应的类名只在行尾出现一次。
      if (!name || row.netclass === name || name.includes("|") || name.startsWith("/") ||
          parts[parts.length - 1] !== name || parts.indexOf(name, 1) !== parts.length - 1) continue;
    } else {
      // 无网络类的导入记录只写异网和同网间距。两列必须能分别引用正式间距表。
      // 若更早的分隔也能开始有效规则名，或规则名本身可含竖线，不消解歧义。
      if (columns[2]?.name !== "diffnetspace" || columns[3]?.name !== "samenetspace" ||
          !rules.has(parts[parts.length - 2]) || !rules.has(parts[parts.length - 1]) ||
          parts.slice(2, -2).some(value => !value || rules.has(value)) ||
          Array.from(rules).some(value => value.includes("|"))) continue;
      end = 3;
    }
    if (end < 2 || parts.length <= end + 1 ||
        !columns.slice(1, end + 1).every(c => c.type === "TEXT")) continue;

    // 整数 ID 后的分隔符是强制的。其后即使把所有可转义的 |/ 都解码，
    // 也必须刚好落到类名列。此时少解码任何一处都会使类名错位。
    const fields = parts.slice(0, 2);
    for (const cell of parts.slice(2)) {
      if (cell.startsWith("/")) fields[fields.length - 1] += "|" + cell.slice(1);
      else fields.push(cell);
    }
    if (fields.length === end + 1 && fields[end] === parts[parts.length - 1]) {
      Object.assign(row, bindPositional(columns, fields));
    }
  }
}

/**
 * @param {string} filePath
 * @returns {ProjectTables}
 */
function loadHqpcbx(filePath: string): ProjectTables {
  const abs = path.resolve(filePath);
  // 单个 V8 字符串无法表示的大型工程保持同一列解析语义，只改为分块读行。
  const lines = fs.statSync(abs).size > constants.MAX_STRING_LENGTH
    ? textLines(abs) : fs.readFileSync(abs, "utf8").split(/\r?\n/);
  const bag = new Map<string, Record<string, string>[]>();
  const steps = new Map<string, Buffer>();

  let table: string | null = null;
  let columns: { name: string; def: string; type: string }[] = [];
  let sawBegin = false;
  const netLines: NetLine[] = [];

  for (const raw of lines) {
    if (!raw) continue;
    if (raw.startsWith("begin:")) {
      sawBegin = true;
      const parts = splitPipe(raw.slice(6));
      table = parts[0] || "";
      columns = parts
        .slice(1)
        .map(parseColumnSpec)
        .filter((c): c is NonNullable<typeof c> => !!c)
        .map((c) => ({ name: c.name, def: c.def, type: c.type }));
      if (!bag.has(table)) bag.set(table, []);
      continue;
    }
    if (raw.startsWith("end:")) {
      table = null;
      columns = [];
      continue;
    }
    if (raw.startsWith("file:")) continue;

    // 标准 begin/列位格式
    if (table && columns.length) {
      const row = bindPositional(columns, splitPipe(raw, columns)) as Record<string, string>;
      bag.get(table!)!.push(row);
      // 仅保留有双义分隔符的 DAO 网表行，等类表加载完成后再验证。
      if (table === "constraint_net" && raw.includes("|/") && !raw.includes("\\")) {
        netLines.push({ raw, columns, row });
      }
      if (table === "component_def") {
        const id = row.id;
        const cell = row.step || "";
        if (id && cell && cell.length > 8) {
          try {
            steps.set(id, decodeBlobCell(cell));
          } catch (_) {}
        }
      }
      continue;
    }

    // 无 begin 头：Allegro KV 行
    if (!sawBegin) {
      const kv = parseKvHqpcbxLine(raw);
      if (!kv) continue;
      let list = bag.get(kv.table);
      if (!list) {
        list = [];
        bag.set(kv.table, list);
      }
      list.push(kv.row);
      if (kv.table === "component_def") {
        const id = kv.row.id;
        const cell = kv.row.step || "";
        if (id && cell && cell.length > 8) {
          try {
            steps.set(id, decodeBlobCell(cell));
          } catch (_) {}
        }
      }
    }
  }

  bindNetReferences(netLines, bag.get("constraint_net_class") || [], bag.get("designrule_space") || []);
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
  /** @type {Map<string, Buffer>} */
  const steps = new Map();

  for (const name of VIEW_TABLES) {
    try {
      const stmt = db.prepare("SELECT * FROM " + name);
      stmt.setReadBigInts(true);
      const rows = stmt.all().map((r) => stringifyRow(r));
      bag.set(name, rows);
    } catch (_) {
      bag.set(name, []);
    }
  }

  try {
    const stmt = db.prepare("SELECT id, step FROM component_def");
    stmt.setReadBigInts(true);
    const stepRows = stmt.all();
    for (const r of stepRows) {
      if (r && r.step && r.id != null) {
        const buf = Buffer.isBuffer(r.step) ? r.step : Buffer.from(r.step);
        if (buf.length >= 32) steps.set(String(r.id), buf);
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
    else if (v instanceof Uint8Array) out[k] = "\\b" + Buffer.from(v).toString("base64") + " ";
    else out[k] = String(v);
  }
  return out;
}

function makeProject(
  abs: string,
  kind: string,
  bag: Map<string, Record<string, string>[]>,
  steps: Map<string, Buffer>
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
      return steps.get(String(comDefId)) || null;
    },
  };
}

export { loadHqpcbx, openHqpcb, loadProject };
