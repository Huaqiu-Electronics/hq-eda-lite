import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { isLayout25, listShift } from "../src/allegro/layout25";
import { readObjects17 } from "../src/allegro/objects17";
import { loadAllegroBoard } from "../src/allegro/scan";
import { AllegroUnits } from "../src/allegro/units";

test("25.1 board list displacement is limited to 0x160100", () => {
  assert.equal(listShift(0x160103), 0x24);
  for (const magic of [0x140400, 0x150000, 0x160000, 0x160200]) {
    assert.equal(isLayout25(magic), false);
    assert.equal(listShift(magic), 0);
  }
});

test("25.1 follows NET.next up to the list owner and rejects broken links", () => {
  const data = Buffer.alloc(0x300);
  data.writeUInt32LE(0x160100);
  data.writeUInt32LE(97, 0x88);
  data.writeUInt32LE(11, 0x8c);
  // An unreachable record can also point to the owner. Only the board list counts.
  const names = new Map([[1, "A"], [2, "B"], [3, "C"]]);
  for (const [at, key, next, name] of [[0x100,12,97,2], [0x180,11,12,1], [0x200,13,97,3]] as const) {
    data.writeUInt32LE(0x1b, at);
    data.writeUInt32LE(key, at + 4);
    data.writeUInt32LE(next, at + 8);
    data.writeUInt32LE(name, at + 12);
  }
  const read = () => readObjects17(data, 0x100, names, new AllegroUnits());
  assert.deepEqual(read().nets.map(net => net.name), ["A", "B"]);
  for (const next of [11, 99]) {
    data.writeUInt32LE(next, 0x108);
    assert.throws(read, /NET 链/);
  }
});

const file = path.resolve("../temp-samples/Allegro_400plus_50/windows-25-16/win/plot-ready.brd");
test("25.1 DBDoctor board retains padstacks, thermal tracks, islands and artwork text",
  { skip: !fs.existsSync(file) }, () => {
    const board = loadAllegroBoard(file);
    assert.equal(board.nets.length, 216);
    assert.equal(board.pads.length, 745);
    assert.equal(board.vias.length, 525);
    assert.equal(board.segs.length, 2024);
    assert.equal(board.pours.length, 87);
    assert.equal(board.pours.filter(p => p.netName === "GND").length, 35);
    assert.ok(board.pours.every(p => p.sourceOuter && p.netName));
    assert.equal(board.texts.find(t => t.text === "BOTTOM SOLDERMASK")?.mirror, false);
  });
