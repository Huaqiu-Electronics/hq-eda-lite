import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { SqliteBoard } from "../src/board/sqliteBoard";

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
