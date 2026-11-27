#!/usr/bin/env node
/**
 * 过渡：从样例 .hqpcbx 的 begin: 头再生 orm/generated 表名与列元数据。
 * 数据字典接通后由字典导出覆盖同目录，本脚本仅作 stub 再生。
 *
 * 用法：node scripts/gen-orm-stub.mjs [path/to.hqpcbx]
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const sample =
  process.argv[2] ||
  path.join(root, "samples", "04_all_basics.hqpcbx");

const GERBER_CORE = [
  "layer",
  "layer_configuration",
  "layer_stack",
  "constraint_net",
  "area_figure",
  "area_figure_contour",
  "area_figure_segment",
  "trace_segment",
  "via",
  "component_pin",
  "symbol_pin_def",
  "graphic_path",
  "graphic_path_segment",
  "graphic_label",
  "copper_pour",
  "copper_pour_contour",
  "copper_pour_region",
  "copper_pour_segment",
  "copper_pour_geometry",
  "pad_geometry",
  "drill_geometry",
  "component_def",
  "component_instance",
];

const text = fs.readFileSync(sample, "utf8");
/** @type {Record<string, {name:string,type:string,def:string}[]>} */
const tables = {};
for (const raw of text.split(/\r?\n/)) {
  if (!raw.startsWith("begin:")) continue;
  const parts = raw.slice(6).split("|");
  const name = parts[0];
  if (tables[name]) continue;
  tables[name] = parts.slice(1).map((spec) => {
    const i = spec.indexOf(":");
    const j = spec.indexOf(":", i + 1);
    return {
      name: spec.slice(0, i),
      type: spec.slice(i + 1, j),
      def: spec.slice(j + 1),
    };
  });
}

const names = [...new Set([...GERBER_CORE, ...Object.keys(tables).sort()])];
const outDir = path.join(root, "orm", "generated");
fs.mkdirSync(outDir, { recursive: true });

fs.writeFileSync(
  path.join(outDir, "tableNames.ts"),
  `/**
 * GENERATED-STUB：表名清单（Scene / Gerber / 只读 ORM）。
 * 数据字典导出后应覆盖为全量表注册。
 * 源：${path.relative(root, sample)}
 */
/** @type {readonly string[]} */
const VIEW_TABLES = Object.freeze(${JSON.stringify(names, null, 2)});

/** Gerber / circuit-json 映射优先表（子集）。 */
const GERBER_TABLES = Object.freeze(${JSON.stringify(GERBER_CORE, null, 2)});

export { VIEW_TABLES, GERBER_TABLES };
`
);

const colsEntries = Object.entries(tables).sort((a, b) =>
  a[0].localeCompare(b[0])
);
const metaBody = colsEntries
  .map(([name, cols]) => {
    const colLit = cols
      .map(
        (c) =>
          `    { name: ${JSON.stringify(c.name)}, sqlType: ${JSON.stringify(c.type)}, defaultValue: ${JSON.stringify(c.def)} }`
      )
      .join(",\n");
    return `  ${JSON.stringify(name)}: {\n    name: ${JSON.stringify(name)},\n    columns: [\n${colLit}\n    ],\n  }`;
  })
  .join(",\n");

fs.writeFileSync(
  path.join(outDir, "tableMeta.ts"),
  `/**
 * GENERATED-STUB：表/列元数据（由 .hqpcbx begin 头或数据字典导出）。
 * 业务层经 getTableMeta / assertColumn 访问，勿硬编码列名散落。
 * 源：${path.relative(root, sample)}
 */

export type SqlType = "INTEGER" | "REAL" | "TEXT" | "BLOB" | string;

export interface ColumnMeta {
  name: string;
  sqlType: SqlType;
  defaultValue: string;
}

export interface TableMeta {
  name: string;
  columns: readonly ColumnMeta[];
}

/** @type {Readonly<Record<string, TableMeta>>} */
const TABLE_META = Object.freeze({
${metaBody}
});

/**
 * @param {string} table
 * @returns {TableMeta | undefined}
 */
function getTableMeta(table) {
  return TABLE_META[String(table)];
}

/**
 * @param {string} table
 * @param {string} column
 * @returns {boolean}
 */
function hasColumn(table, column) {
  const meta = getTableMeta(table);
  if (!meta) return false;
  return meta.columns.some((c) => c.name === column);
}

/**
 * @param {string} table
 * @param {string} column
 */
function assertColumn(table, column) {
  if (!hasColumn(table, column)) {
    throw new Error("orm: unknown column " + table + "." + column);
  }
}

function allTableNames() {
  return Object.keys(TABLE_META);
}

export { TABLE_META, getTableMeta, hasColumn, assertColumn, allTableNames };
`
);

fs.writeFileSync(
  path.join(outDir, "index.ts"),
  `/**
 * GENERATED-STUB：字典导出入口（过渡期聚合手写表名 + 列元数据）。
 */
export { VIEW_TABLES, GERBER_TABLES } from "./tableNames";
export {
  TABLE_META,
  getTableMeta,
  hasColumn,
  assertColumn,
  allTableNames,
} from "./tableMeta";
export type { ColumnMeta, TableMeta, SqlType } from "./tableMeta";
`
);

console.log(
  "orm stub regenerated:",
  names.length,
  "tables from",
  path.relative(root, sample)
);
