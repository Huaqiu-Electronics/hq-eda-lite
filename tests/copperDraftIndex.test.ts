import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { SqliteBoard } from "../src/board/sqliteBoard";
import { openHqpcbxText } from "../orm/openHqpcbxProject";
import { HqpcbxTable } from "../orm/hqpcbxTable";
import { readFileSync } from "node:fs";

test("initial bulk load preserves SQLite coercion, 64-bit IDs, blob spelling and subsequent edits", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const rows = Array.from({ length: 300 }, (_, i) =>
      [String(9007199254740993n + BigInt(i)), i % 2 ? "01" : "3.5", "1.00", "A\\|B", "\\bAQI= "].join("|"));
    rows[0] = "42||-0.000|plain";
    const make = (name: string) => new HqpcbxTable(db, name,
      "begin:" + name + "|id:INTEGER:-1|value:INTEGER:0|angle:REAL:0.0|label:TEXT:''|data:BLOB:", rows);
    const fast = make("fast"), slow = make("slow");
    const a = fast.loadInitial(db, rows), b = slow.write([], [], rows);
    assert.deepEqual(a, b);
    assert.deepEqual(fast.rows(a), slow.rows(b));
    assert.deepEqual(fast.lines(a), rows);
    db.exec("UPDATE fast SET angle=2.25 WHERE id=42; UPDATE slow SET angle=2.25 WHERE id=42");
    assert.deepEqual(fast.lines(a), slow.lines(b));
  } finally { db.close(); }
});

test("area reads use ordered parent indexes on opened projects and editable drafts", () => {
  const text = readFileSync("samples/copper_solid_compare.hqpcbx", "utf8");
  const db = new DatabaseSync(":memory:");
  const project = openHqpcbxText(text).database!;
  try {
    const draft = new SqliteBoard(db, text);
    for (const connection of [db, project]) for (const [table, parent] of [
      ["area_figure_contour", "area_figure_id"], ["area_figure_segment", "contour_id"],
    ]) {
      const sql = `SELECT * FROM ${table} WHERE ${parent} = ? ORDER BY seq_no, id`;
      const plan = connection.prepare("EXPLAIN QUERY PLAN " + sql).all("1").map(r => r.detail).join(" ");
      assert.match(plan, /SEARCH .* USING INDEX idx_area_/);
      assert.doesNotMatch(plan, /TEMP B-TREE/);
    }
    assert.equal(draft.exportText(), text);
  } finally { db.close(); project.close(); }
});

test("partial area sections do not require index columns", () => {
  const text = "begin:area_figure_contour|id:INTEGER:-1|area_figure_id:INTEGER:0\n1|2\nend:area_figure_contour";
  const db = new DatabaseSync(":memory:");
  try {
    assert.equal(new SqliteBoard(db, text).exportText(), text);
    assert.equal(db.prepare("PRAGMA index_list(area_figure_contour)").all().length, 0);
  } finally { db.close(); }
});

test("draft contour reads use the segment index without changing interchange order", () => {
  // 故意打乱行序并设置同序号，分别检查 SQL 稳定排序和文本原序。
  const text = [
    "begin:copper_pour_segment|id:INTEGER:-1|contour_id:INTEGER:0|seq_no:INTEGER:0",
    "3|8|2", "2|8|1", "1|8|1", "4|9|1", "end:copper_pour_segment", "",
  ].join("\n");
  const db = new DatabaseSync(":memory:");
  try {
    const board = new SqliteBoard(db, text);
    const sql = "SELECT * FROM copper_pour_segment WHERE contour_id=? ORDER BY seq_no,id";
    const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all("8");
    assert.ok(plan.some(row => String(row.detail).includes("idx_copper_segment_contour")));
    assert.deepEqual(db.prepare(sql).all("8").map(row => row.id), [1, 2, 3]);
    assert.equal(board.exportText(), text);
  } finally { db.close(); }
});

test("partial segment tables remain readable without an index", () => {
  // 老交换文件缺列时，打开和导出不能因索引失败。
  const text = "begin:copper_pour_segment|id:INTEGER:-1\n1\nend:copper_pour_segment";
  const db = new DatabaseSync(":memory:");
  try {
    const board = new SqliteBoard(db, text);
    assert.equal(board.exportText(), text);
    assert.equal(db.prepare("PRAGMA index_list(copper_pour_segment)").all().length, 0);
  } finally { db.close(); }
});
