import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import {
  RTreeDAO,
  RTreeBulkUpdateStrategy,
  RTreeError,
  chooseBulkUpdateStrategy,
  createRTreeRow,
  sortRtreeRowsStr,
  buildShadowPayload,
  deleteRowsInPlace,
  updateRowsInPlace,
  translateObjectBounds,
  normalizeBounds,
  rtreeValueDown,
  rtreeValueUp,
  mortonInterleave,
  readCells,
  getBE16,
  intersectsBox,
  type RTreeDatabase,
  type RTreeRow,
} from "../orm/RTreeJS";

const require = createRequire(__filename);

function box(id: number, minx: number, miny: number, maxx: number, maxy: number, layer = 0): RTreeRow {
  return createRTreeRow({ id, minx, miny, maxx, maxy, layer, net: id, type: 1, parent: 0, shapetype: 1 });
}

test("bounds normalize swapped and non-finite coordinates", () => {
  const row = box(1, 5, 4, 1, Number.NaN);
  normalizeBounds(row);
  assert.deepEqual([row.minx, row.maxx, row.miny, row.maxy], [1, 5, 0, 4]);
});

test("float32 rounding expands the stored box", () => {
  assert.ok(rtreeValueDown(0.1) <= 0.1);
  assert.ok(rtreeValueUp(0.1) >= 0.1);
  assert.equal(rtreeValueDown(1), 1);
  assert.equal(rtreeValueUp(1), 1);
  assert.equal(mortonInterleave(1, 1), 0b11);
});

test("bulk update strategy follows the C++ thresholds", () => {
  assert.equal(chooseBulkUpdateStrategy(0, 10), RTreeBulkUpdateStrategy.Upsert);
  assert.equal(chooseBulkUpdateStrategy(5, 0), RTreeBulkUpdateStrategy.Upsert);
  assert.equal(chooseBulkUpdateStrategy(100, 100), RTreeBulkUpdateStrategy.RecreateMerged);
  assert.equal(chooseBulkUpdateStrategy(10001, 100000), RTreeBulkUpdateStrategy.RecreateMerged);
  assert.equal(chooseBulkUpdateStrategy(10000, 100000), RTreeBulkUpdateStrategy.Upsert);
  assert.equal(chooseBulkUpdateStrategy(5000, 10000), RTreeBulkUpdateStrategy.RecreateMerged);
  assert.equal(chooseBulkUpdateStrategy(4999, 10000), RTreeBulkUpdateStrategy.Upsert);
});

test("STR sort slices by layer, center X, then center Y", () => {
  const rows = [
    box(1, 0, 5, 0, 5, 1),
    box(2, 10, 0, 10, 0, 0),
    box(3, 0, 10, 0, 10, 0),
    box(4, 5, 1, 5, 1, 0),
  ];
  sortRtreeRowsStr(rows);
  assert.deepEqual(rows.map((row) => row.id), [4, 3, 2, 1]);
});

test("packed tree groups morton order and in-place edit rewrites MBRs", () => {
  const rows = [box(1, 0, 0, 10, 10), box(2, 100, 0, 110, 10), box(3, 0, 100, 10, 110), box(4, 100, 100, 110, 110)];
  const payload = buildShadowPayload(rows, 4 + 24 * 2);
  assert.ok(payload);
  assert.equal(getBE16(payload!.nodes[0]!.data, 0) > 0 || payload!.nodes.length === 1, true);
  const root = payload!.nodes.find((node) => node.nodeno === 1)!;
  assert.equal(root.nodeno, 1);
  assert.equal(payload!.parents.length, payload!.nodes.length - 1);
  const blobs = new Map(payload!.nodes.map((node) => [node.nodeno, node.data]));
  const leaves = payload!.nodes.filter((node) => node.nodeno !== 1);
  assert.ok(leaves.length >= 1);
  const leafCells = readCells(leaves[0]!.data);
  assert.equal(leafCells.length, 2);

  const emptied = deleteRowsInPlace(blobs, new Set(leafCells.map((cell) => cell.id)));
  assert.equal(emptied.ok, false);

  const removed = deleteRowsInPlace(blobs, new Set([leafCells[0]!.id]));
  assert.equal(removed.ok, true);
  if (!removed.ok) return;
  const kept = readCells(removed.blobs.get(leaves[0]!.nodeno)!);
  assert.deepEqual(kept.map((cell) => cell.id), [leafCells[1]!.id]);

  const moved = { ...rows.find((row) => row.id === leafCells[1]!.id)! };
  moved.maxx += 500;
  const patched = updateRowsInPlace(blobs, [moved], false);
  assert.equal(patched.ok, true);
  if (!patched.ok) return;
  assert.ok(patched.dirty.has(leaves[0]!.nodeno));
  const parent = readCells(patched.dirty.get(1)!);
  assert.ok(parent.some((cell) => cell.maxx >= moved.maxx - 1));
});

test("translate shifts the subtree and reaggregates only the ancestor union", () => {
  const rows = [box(1, 0, 0, 30, 10), box(2, 0, 0, 10, 10), box(3, 20, 0, 30, 10)];
  const nodes = [
    { id: 10, objectId: 1, parentNodeId: 0 },
    { id: 11, objectId: 2, parentNodeId: 10 },
    { id: 12, objectId: 3, parentNodeId: 10 },
  ];
  const plan = translateObjectBounds(rows, nodes, [2], 5, 0);
  const byId = new Map(plan.rows.map((row) => [row.id, row]));
  assert.deepEqual([byId.get(2)!.minx, byId.get(2)!.maxx], [5, 15]);
  assert.deepEqual([byId.get(3)!.minx, byId.get(3)!.maxx], [20, 30]);
  assert.deepEqual([byId.get(1)!.minx, byId.get(1)!.maxx], [5, 30]);
  assert.deepEqual(plan.dirty.map((row) => row.id).sort((a, b) => a - b), [1, 2]);
  assert.throws(() => translateObjectBounds(rows, nodes, [99], 1, 0), /object_node row not found/);
});

function openRtree(): RTreeDatabase | null {
  try {
    const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (path: string) => RTreeDatabase & { close(): void } };
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE VIRTUAL TABLE __rtree_probe USING rtree(id, minx, maxx, miny, maxy)");
    db.exec("DROP TABLE __rtree_probe");
    return db;
  } catch {
    return null;
  }
}

const rtreeReady = openRtree() !== null;

test("sqlite packed load, query, in-place update, delete, and translate", { skip: rtreeReady ? false : "node:sqlite has no rtree" }, () => {
  const db = openRtree();
  assert.ok(db);
  const dao = new RTreeDAO(db!, "rt");
  dao.createTable();
  const rows: RTreeRow[] = [];
  for (let i = 1; i <= 60; i++) {
    rows.push(box(i, i * 20, 0, i * 20 + 10, 10, i % 3));
  }
  rows.push(box(61, 0.1, 0.1, 0.2, 0.2, 4));
  dao.batchInsert(rows);

  const nodeCount = Number((db!.prepare("SELECT COUNT(*) AS n FROM rt_node").get() as { n: number }).n);
  assert.ok(nodeCount <= 4, `packed node count ${nodeCount}`);
  assert.equal(dao.count(), 61);

  const hits = dao.selectIntersecting(20, 50, -1, 11).map((row) => row.id).sort((a, b) => a - b);
  const expected = rows.filter((row) => intersectsBox(row, 20, 50, -1, 11)).map((row) => row.id).sort((a, b) => a - b);
  assert.deepEqual(hits, expected);

  const point = dao.selectAtPoint(0.15, 0.15);
  assert.deepEqual(point.map((hit) => hit.id), [61]);
  assert.equal(point[0]!.layer, 4);

  const before = db!.prepare("SELECT nodeno FROM rt_rowid WHERE rowid = 1").get() as { nodeno: number };
  const moved = rows.map((row) => ({
    ...row,
    maxx: row.maxx + (row.id === 1 ? 1000 : 0),
    layer: row.id === 1 ? 9 : row.layer,
  }));
  dao.batchUpdate(moved);
  const after = db!.prepare("SELECT nodeno FROM rt_rowid WHERE rowid = 1").get() as { nodeno: number };
  assert.equal(Number(after.nodeno), Number(before.nodeno));
  assert.equal(dao.selectById(1).layer, 9);
  assert.ok(dao.selectIntersecting(1000, 1200, -1, 11).some((row) => row.id === 1));

  dao.batchDeleteByIds([2, 3, 4]);
  assert.equal(dao.count(), 58);
  assert.throws(() => dao.selectById(2), RTreeError);

  const second = [box(0, 1000, 1000, 1010, 1010), box(10, 1, 1, 2, 2), box(0, 2000, 2000, 2010, 2010)];
  assert.throws(() => dao.batchInsert(second), /already exists/);
  const added = [box(0, 3000, 3000, 3010, 3010), box(80, 8, 8, 9, 9), box(0, 4000, 4000, 4010, 4010)];
  dao.batchInsert(added);
  // 非空表插入会按 STR 重排调用方数组，主键仍是显式 80 与其后的自增号。
  assert.deepEqual(added.map((row) => row.id).sort((a, b) => a - b), [80, 81, 82]);
  assert.equal(added.find((row) => row.minx === 8)!.id, 80);
  assert.equal(dao.count(), 61);

  const stats = dao.batchUpsertAndDelete([box(90, 9, 9, 12, 12, 2)], [80]);
  assert.equal(stats.insertedCount, 1);
  assert.equal(stats.deletedCount, 1);
  assert.equal(dao.count(), 61);

  db!.exec(
    "CREATE TABLE object_node (id INTEGER PRIMARY KEY, object_id INTEGER, parent_node_id INTEGER, sort_order INTEGER)",
  );
  db!.exec("INSERT INTO object_node(id, object_id, parent_node_id, sort_order) VALUES (1, 5, 0, 0), (2, 6, 1, 0), (3, 7, 1, 0)");
  const childBefore = dao.selectById(6);
  dao.translateObjects([6], 15, 0);
  const childAfter = dao.selectById(6);
  assert.equal(childAfter.minx, childBefore.minx + 15);
  assert.equal(childAfter.maxx, childBefore.maxx + 15);
  const parent = dao.selectById(5);
  const sibling = dao.selectById(7);
  assert.ok(parent.minx <= childAfter.minx);
  assert.ok(parent.maxx >= sibling.maxx);
  assert.equal(sibling.minx, 7 * 20);
});
