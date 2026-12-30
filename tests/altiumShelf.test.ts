import test from "node:test";
import assert from "node:assert/strict";
import { ProjectShelf, sameShelvedPour } from "../src/altium/projectShelf";
import { commitAsciiArc, commitAsciiPad, commitAsciiTrack } from "../src/altium/asciiPrim";
import { parseAltiumPads } from "../src/altium/primScan";
import type { AltiumPad } from "../src/altium/types";
import { auToMmRaw } from "../src/altium/util";

// 相同槽位的显式声明是正例，失效、恢复层以及外形相同独立出现都不是证据。
const common = {
  LAYER: "TOP", RESTORELAYER: "TOP", NET: "7", RESTORENET: "7",
  POLYGONTYPE: "Solid", POURINDEX: "4",
  VX0: "0mil", VY0: "0mil", VX1: "2mil", VY1: "0mil", VX2: "0mil", VY2: "2mil",
  KIND1: "1", CX1: "1mil", CY1: "1mil", R1: "1mil", SA1: "0", EA1: "90",
};
const src = new Map(Object.entries({ ...common, SHELVED: "TRUE" }));
const row = new Map(Object.entries({
  ...common, ID: "2", INDEXFORSAVE: "2", COPPERINVALIDATE: "TRUE", SHELVED: "FALSE",
}));

test("project shelf identity includes source declaration, ordinal, net and complete contour", () => {
  assert.equal(sameShelvedPour(src, row, 2), true);
  assert.equal(sameShelvedPour(src, row, 1), false);
  assert.equal(sameShelvedPour(new Map(src).set("SHELVED", "FALSE"), row, 2), false);
  // 缺字段与值被编辑都意味着无法确认身份。不能在同层或同网寻找替代父槽。
  for (const field of row.keys()) {
    assert.equal(sameShelvedPour(src, new Map(row).set(field, "changed"), 2), false, field);
    const missing = new Map(row);
    missing.delete(field);
    assert.equal(sameShelvedPour(src, missing, 2), false, field);
  }
  // 双向比对轮廓，追加点和缺少末点都不能沿用原板声明。
  assert.equal(sameShelvedPour(src, new Map(row).set("VX3", "10mil"), 2), false);
  assert.equal(sameShelvedPour(new Map(src).set("VY3", "1mil"), row, 2), false);
});

test("invalidation cannot shelve a standalone document", () => {
  const shelf = new ProjectShelf();
  assert.equal(shelf.check("standalone.PcbDoc", new Map(), row, 2, []), false);
  assert.equal(shelf.omitted.size, 0);
});

// 196850 AU 在英制 2.5 输出中恰为半格，先过 X45 会偏向另一侧。
test("imperial copper retains AU aperture widths without changing the unbound route", () => {
  const text = "19.685mil";
  const props = new Map(Object.entries({ LAYER: "TOP", XSIZE: text, YSIZE: text,
    WIDTH: text, RADIUS: "20mil", X1: "0mil", X2: "20mil", Y1: "0mil", Y2: "0mil" }));
  const body = Buffer.alloc(52);
  body[0] = 1;
  body[49] = 2;
  body.writeInt32LE(196850, 21);
  body.writeInt32LE(196850, 25);
  // Pads6 的主记录以前置字段及其长度开头，二进制和 ASCII 均经过正式解析器。
  const header = Buffer.alloc(21);
  header[0] = 2;
  header.writeUInt32LE(body.length, 17);
  for (const native of [true, false]) {
    const expected = native ? auToMmRaw(196850) : 0.5;
    const state = { maxMidIdx: 0, hasBottom: false };
    const pads: AltiumPad[] = [];
    parseAltiumPads(Buffer.concat([header, body, Buffer.alloc(4)]), [], pads, null, native);
    assert.ok(commitAsciiPad(props, [], pads, state, native));
    assert.deepEqual(pads.map(p => p.sizeTopXMm), [expected, expected]);
    const tracks: Parameters<typeof commitAsciiTrack>[2] = [];
    const arcs: Parameters<typeof commitAsciiArc>[2] = [];
    assert.ok(commitAsciiTrack(props, [], tracks, state, native));
    assert.ok(commitAsciiArc(props, [], arcs, native));
    assert.equal(tracks[0]!.widthMm, expected);
    assert.equal(arcs[0]!.widthMm, expected);
  }
});
