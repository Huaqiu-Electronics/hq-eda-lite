import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { artworkLineWidths } from "../src/allegro/artworkSuppress.js";
import { readGfx } from "../src/allegro/gfxScan.js";
import type { AllegroBoard } from "../src/allegro/types.js";
import { AllegroUnits } from "../src/allegro/units.js";

const board = { segLayout16: false, units: new AllegroUnits(3, 1000),
  comps: [{ key: 101 }] } as unknown as AllegroBoard;
function words(data: Buffer, at: number, values: number[]) {
  values.forEach((v, i) => data.writeUInt32LE(v >>> 0, at + 4 * i));
}

// A non-rectangular path with two different pen settings and a negative coordinate.
function line(face = 0xf7) {
  const data = Buffer.alloc(512);
  words(data, 0, [0x140400]);
  words(data, 100, [(face << 24) | 0x090014, 102, 0, 101, 0, 0, 103]);
  words(data, 180, [0x15, 103, 104, 102, 0, 0, 170, -1000, 3000, 2100, 7000]);
  words(data, 260, [0x17, 104, 102, 102, 0, 0, 0, 2100, 7000, 3000, 8100]);
  return data;
}

test("Native17 PACKAGE uses each segment's width and only the declared film for its side", () => {
  const widths = new Map([["SILK_TOP", 0.07], ["SILK_BOTTOM", 0.08]]);
  const [a, b] = readGfx(board, line(), widths);
  assert.deepEqual(a!.pts.map(p => [p.xMm, p.yMm]), [[-1, 3], [2.1, 7]]);
  assert.equal(a!.widthMm, 0.17);
  assert.equal(b!.widthMm, 0.07);
  assert.equal(b!.onBottom, false);
  const bottom = readGfx(board, line(0xf6), widths);
  assert.equal(bottom[1]!.onBottom, true);
  assert.equal(bottom[1]!.widthMm, 0.08);
  for (const w of [new Map(), new Map([["SILK_TOP", 0]])]) {
    assert.deepEqual(readGfx(board, line(), w), [a]);
  }
  assert.deepEqual(readGfx(board, line(0xf4), widths), []);
});

test("Native17 ignores orphan, cyclic, ambiguous and incomplete chains including their prefix", () => {
  for (const [at, value] of [[112, 999], [272, 999], [268, 103], [268, 999], [268, 0]]) {
    const data = line();
    words(data, at!, [value!]);
    assert.deepEqual(readGfx(board, data, new Map()), []);
  }
  const data = line();
  data.copy(data, 340, 260, 304);
  assert.deepEqual(readGfx(board, data, new Map()), []);
});

test("Native17 closed SHAPE uses the ARC center and radius, never the bounding box", () => {
  const data = line();
  words(data, 100, [0xf7090028, 102, 0, 101, 0, 0, 0, 0, 0, 0, 103]);
  words(data, 180, [1, 103, 102, 102, 0, 0, 0, 3000, 4000, 3000, 4000]);
  [2000, 4000, 1000].forEach((v, i) => {
    const tmp = Buffer.alloc(8);
    tmp.writeDoubleLE(v);
    words(data, 224 + i * 8, [tmp.readUInt32LE(4), tmp.readUInt32LE(0)]);
  });
  const [disk] = readGfx(board, data, new Map());
  assert.equal(disk!.filled, true);
  assert.deepEqual([disk!.pts[0]!.xMm, disk!.pts[0]!.yMm, disk!.radiusMm], [2, 4, 1]);
  words(data, 216, [2000]);
  assert.deepEqual(readGfx(board, data, new Map()), []);
});

test("Ambiguous silk film aliases or duplicated width directives have no default", t => {
  const dir = mkdtempSync(join(tmpdir(), "overlay17-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "audit"));
  const log = join(dir, "audit", "photoplot.log");
  const brd = join(dir, "board.brd");
  const top = "PROCESSING FILM <TOP_OVERLAY>\nUndefined line width 0.0000\n";
  const bottom = "PROCESSING FILM <BOTTOM_OVERLAY>\nUndefined line width 0.0800\n";
  writeFileSync(log, top + bottom);
  assert.deepEqual([...artworkLineWidths(brd)], [["SILK_TOP", 0], ["SILK_BOTTOM", 0.08]]);
  writeFileSync(log, top + top.replace("TOP_OVERLAY", "SST") + bottom + "Undefined line width 0.2\n");
  assert.equal(artworkLineWidths(brd).size, 0);
});

test("Native17 solid SHAPE keeps triangle vertices and requires exact continuity and closure", () => {
  const data = line();
  words(data, 100, [0xf7090028, 102, 0, 101, 0, 0, 0, 0, 0, 0, 103]);
  words(data, 180, [0x15, 103, 104, 102, 0, 0, 0, 0, 0, 4000, 0]);
  words(data, 260, [0x16, 104, 105, 102, 0, 0, 0, 4000, 0, 0, 3000]);
  words(data, 340, [0x17, 105, 102, 102, 0, 0, 0, 0, 3000, 0, 0]);
  const [shape] = readGfx(board, data, new Map());
  assert.equal(shape!.filled, true);
  assert.deepEqual(shape!.pts.map(p => [p.xMm, p.yMm]), [[0, 0], [4, 0], [0, 3]]);
  for (const at of [288, 376, 284]) {
    const broken = Buffer.from(data);
    words(broken, at, [1]);
    assert.deepEqual(readGfx(board, broken, new Map()), []);
  }
});
