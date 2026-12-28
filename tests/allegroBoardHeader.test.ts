import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isAllegroBrdFile } from "../src/allegro/scan";

test("17.2 DBDoctor build chain identifies a board even without an editor tag", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "allegro-header-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const file = path.join(dir, "input.brd");
  const header = Buffer.alloc(0x144 + 60);
  header.writeUInt32LE(0x140400, 0);
  header.writeUInt32LE(1, 8);
  // A second database update can evict the original editor from the version slot.
  header.write("dbdv17-23/22/dbdv16-61/18/", 0xf8);
  fs.writeFileSync(file, header);
  assert.equal(isAllegroBrdFile(file), true);
  fs.writeFileSync(file, header.subarray(0, 0xf8 + 7));
  assert.equal(isAllegroBrdFile(file), false);
  // DRA, PSM and PAD share the version chain but are never board inputs.
  for (const kind of [2, 3, 4]) {
    header.writeUInt32LE(kind, 8);
    fs.writeFileSync(file, header);
    assert.equal(isAllegroBrdFile(file), false);
  }
  header.writeUInt32LE(1, 8);
  header.writeUInt32LE(0x140100, 0);
  fs.writeFileSync(file, header);
  assert.equal(isAllegroBrdFile(file), false);
});
