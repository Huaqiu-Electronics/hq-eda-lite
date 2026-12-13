import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { BoardDocuments } from "../src/session/boardDocuments";

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lite-computed-edit-"));
  const file = path.join(dir, "board.hqpcbx"), documents = new BoardDocuments();
  fs.copyFileSync("src/kicad/assets/headers_only.hqpcbx", file);
  t.after(() => { documents.discard(file); fs.rmSync(dir, { recursive: true, force: true }); });
  const count = () => documents.readDatabase(file, db => Number(db.prepare("SELECT count(*) AS n FROM component_attribute").get()!.n));
  return { file, documents, count };
}
const insert = (db: DatabaseSync, id: number) => db.prepare(
  "INSERT INTO component_attribute(id,attrName,attrValue) VALUES(?, 'computed', 'value')").run(id);

test("computed command reuses the connection, commits history once, and redo does not recompute", async t => {
  const { file, documents, count } = fixture(t);
  let connection: DatabaseSync, computations = 0;
  const result = await documents.computeEdit(file, db => { connection = db; return 1; }, async value => {
    computations++;
    assert.equal(documents.get(file), undefined);
    return value + 1;
  }, (db, input, output) => { assert.strictEqual(db, connection); insert(db, input); return output; });
  assert.equal(result, 2); assert.equal(count(), 1);
  assert.equal(documents.historyState(file).undoDepth, 1);
  documents.undo(file); assert.equal(count(), 0);
  documents.redo(file); assert.equal(count(), 1);
  assert.equal(computations, 1);
  const active = documents.get(file)!.database;
  await documents.computeEdit(file, db => {
    assert.strictEqual(db, active.readDatabase(value => value)); return 2;
  }, async value => value, (db, id) => insert(db, id));
  assert.equal(count(), 2);
  assert.equal(documents.historyState(file).undoDepth, 2);
});

test("first command failure closes its private connection and retains neither draft nor history", async t => {
  const { file, documents } = fixture(t);
  for (const stage of ["prepare", "compute", "publish"]) {
    let connection: DatabaseSync | undefined;
    await assert.rejects(documents.computeEdit(file, db => {
      connection = db; if (stage === "prepare") throw Error(stage); return 1;
    }, async value => { if (stage === "compute") throw Error(stage); return value; }, db => {
      insert(db, 1); throw Error(stage);
    }), new RegExp(stage));
    assert.equal(documents.get(file), undefined);
    assert.equal(documents.historyState(file).undoDepth, 0);
    assert.throws(() => connection!.prepare("SELECT 1"));
  }
});

test("failed batch publication rolls back prior writes and preserves existing history and redo", async t => {
  const { file, documents, count } = fixture(t);
  documents.editDatabase(file, db => insert(db, 1));
  documents.editDatabase(file, db => insert(db, 2));
  documents.undo(file);
  const history = documents.historyState(file), version = documents.get(file)!.version;
  await assert.rejects(documents.computeEdit(file, () => 3, async value => value, (db, id) => {
    insert(db, id); insert(db, 4); throw Error("late target failure");
  }), /late target failure/);
  assert.equal(count(), 1);
  assert.deepEqual(documents.historyState(file), history);
  assert.equal(documents.get(file)!.version, version);
  documents.redo(file); assert.equal(count(), 2);
});

test("first computed command refuses external file changes before publishing", async t => {
  const { file, documents } = fixture(t);
  let published = false;
  await assert.rejects(documents.computeEdit(file, () => 1, async value => {
    fs.appendFileSync(file, "\n"); return value;
  }, () => { published = true; }), /工程文件已变更/);
  assert.equal(published, false);
  assert.equal(documents.get(file), undefined);
});
