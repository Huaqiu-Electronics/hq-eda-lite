import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  addSchPartAttr,
  deleteSchPartAttr,
  listSchPartAttrs,
  listSchSymbolAttrs,
  updateSchPartAttr,
  updateSchSymbolAttr,
} from "../src/sch/hqschInstAttrEdit";

const MUSIC = path.join(__dirname, "../samples/music.HQSch");

function tmpCopy(src: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqsch-attr-"));
  const dest = path.join(dir, path.basename(src));
  fs.copyFileSync(src, dest);
  return dest;
}

test("listSchPartAttrs returns attrs for R10 on SCHEMATIC1", () => {
  const rows = listSchPartAttrs(MUSIC, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    ref: "R10",
  });
  assert.equal(rows.length, 1);
  assert.ok(rows[0].attributes.length > 3);
  assert.ok(rows[0].attributes.some((a) => a.key === "Part Reference" && a.value === "R10"));
});

test("part attr add update delete round-trip on copy", () => {
  const work = tmpCopy(MUSIC);
  const base = listSchPartAttrs(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    ref: "R11",
  })[0];
  assert.ok(base);
  const key = "API_TEST_ATTR";
  addSchPartAttr(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    id: base.id,
    key,
    value: "v1",
    x: 0,
    y: -100,
  });
  let row = listSchPartAttrs(work, { schematic: "SCHEMATIC1", page: "PAGE1", id: base.id })[0];
  assert.ok(row.attributes.some((a) => a.key === key && a.value === "v1"));

  updateSchPartAttr(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    id: base.id,
    key,
    value: "v2",
  });
  row = listSchPartAttrs(work, { schematic: "SCHEMATIC1", page: "PAGE1", id: base.id })[0];
  assert.ok(row.attributes.some((a) => a.key === key && a.value === "v2"));

  deleteSchPartAttr(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    id: base.id,
    key,
  });
  row = listSchPartAttrs(work, { schematic: "SCHEMATIC1", page: "PAGE1", id: base.id })[0];
  assert.ok(!row.attributes.some((a) => a.key === key));
});

test("updateSchSymbolAttr Name on global instance", () => {
  const work = tmpCopy(MUSIC);
  const sym = listSchSymbolAttrs(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    kind: "global",
  }).find((s) => s.net === "GND" && s.attributes.some((a) => a.key === "Name"));
  assert.ok(sym);
  const prev = sym.net;
  updateSchSymbolAttr(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    id: sym.id,
    key: "Name",
    value: prev + "_API",
  });
  const after = listSchSymbolAttrs(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    id: sym.id,
  })[0];
  assert.equal(after.net, prev + "_API");
  updateSchSymbolAttr(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    id: sym.id,
    key: "Name",
    value: prev,
  });
});