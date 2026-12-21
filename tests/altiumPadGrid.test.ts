import assert from "node:assert/strict";
import test from "node:test";
import { commitAsciiPad } from "../src/altium/asciiPrim";
import { parseAltiumPads } from "../src/altium/primScan";
import type { AltiumPad } from "../src/altium/types";
import { alignAltiumPadCenters, altiumPlotMmFromAu, auToMmRaw } from "../src/altium/util";

test("plot units round half ticks symmetrically and preserve aperture precision", () => {
  // One half step in the last X45 place must round away from zero.
  assert.equal(altiumPlotMmFromAu(250), 0.00064);
  assert.equal(altiumPlotMmFromAu(-250), -0.00064);
  assert.equal(altiumPlotMmFromAu(649610), 1.65001);
});

test("translating the source and its origin together preserves relative flash positions", () => {
  for (const xAu of [0, 11, 71973220, -14023223]) {
    const yAu = -xAu;
    const xMm = altiumPlotMmFromAu(xAu);
    const yMm = altiumPlotMmFromAu(yAu);
    const pad = { xMm: auToMmRaw(xAu + 16592140), yMm: auToMmRaw(yAu - 16592140) };
    alignAltiumPadCenters([pad], { xAu, yAu, xMm, yMm });
    assert.equal(pad.xMm, xMm + 42.14404);
    assert.equal(pad.yMm, yMm - 42.14404);
  }
  const untouched = { xMm: 0.000001, yMm: -1.23 };
  alignAltiumPadCenters([untouched], null);
  assert.deepEqual(untouched, { xMm: 0.000001, yMm: -1.23 });
});

test("Pads6 and ASCII read the same rectangular aperture without snapping to 0.0001 mm", () => {
  const ascii: AltiumPad[] = [];
  assert.ok(commitAsciiPad(new Map([
    ["LAYER", "TOP"], ["XSIZE", "64.961mil"], ["YSIZE", "17.716mil"],
  ]), [], ascii, { maxMidIdx: 0, hasBottom: false }));
  // Pads6 record, four empty subrecords followed by the body and empty extension.
  const body = Buffer.alloc(52);
  body[0] = 1;
  body[49] = 2;
  body.writeInt32LE(649610, 21);
  body.writeInt32LE(177160, 25);
  const header = Buffer.alloc(21);
  header[0] = 2;
  header.writeUInt32LE(body.length, 17);
  const binary: AltiumPad[] = [];
  parseAltiumPads(Buffer.concat([header, body, Buffer.alloc(4)]), [], binary, null);
  for (const pads of [ascii, binary]) {
    assert.equal(pads.length, 1);
    assert.equal(pads[0]!.sizeTopXMm, 1.65001);
    assert.equal(pads[0]!.sizeTopYMm, 0.44999);
  }
});
