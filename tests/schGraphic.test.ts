import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  deleteSchGraphics,
  listSchGraphics,
  placeSchGraphic,
  updateSchGraphic,
} from "../src/sch/hqschGfxEdit";

const CAT = path.join(__dirname, "../samples/Cat.HQSch");
const PAGE = "Page1_Overview";
const SCH = "SCHEMATIC1";

function tmpCopy(src: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqsch-gfx-"));
  const dest = path.join(dir, path.basename(src));
  fs.copyFileSync(src, dest);
  return dest;
}

test("listSchGraphics reads nested lineinst from Cat.HQSch", () => {
  assert.ok(fs.existsSync(CAT), "missing " + CAT);
  const rows = listSchGraphics(CAT, {
    schematic: SCH,
    page: PAGE,
    kind: "line",
  });
  assert.ok(rows.length > 0, "expected line graphics on overview page");
  assert.equal(rows[0].kind, "line");
  assert.ok(rows[0].start && rows[0].end);
});

test("place update delete line graphic round-trip", () => {
  const work = tmpCopy(CAT);
  const placed = placeSchGraphic(work, {
    schematic: SCH,
    page: PAGE,
    kind: "line",
    x1: 50,
    y1: -100,
    x2: 150,
    y2: -100,
    snap_to_grid: false,
  });
  assert.equal(placed.page, PAGE);
  const id = placed.graphic.id;
  assert.ok(id >= 10_000_000);

  const listed = listSchGraphics(work, { schematic: SCH, page: PAGE, id });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].lw, 2);

  const updated = updateSchGraphic(work, {
    schematic: SCH,
    page: PAGE,
    id,
    lw: 4,
    color: "255 0 0",
  });
  assert.equal(updated.graphic.lw, 4);
  assert.ok(updated.graphic.color, "color set after update");

  const del = deleteSchGraphics(work, { schematic: SCH, page: PAGE, id });
  assert.equal(del.deleted.length, 1);
  assert.equal(listSchGraphics(work, { schematic: SCH, page: PAGE, id }).length, 0);
});

test("place text graphic", () => {
  const work = tmpCopy(CAT);
  const placed = placeSchGraphic(work, {
    schematic: SCH,
    page: PAGE,
    kind: "text",
    x: 200,
    y: -220,
    text: "API_GFX_LABEL",
    snap_to_grid: false,
  });
  assert.equal(placed.graphic.kind, "text");
  assert.equal(placed.graphic.text, "API_GFX_LABEL");
  deleteSchGraphics(work, {
    schematic: SCH,
    page: PAGE,
    id: placed.graphic.id,
  });
});