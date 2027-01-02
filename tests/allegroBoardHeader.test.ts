import { decodeBigEndian16, isBigEndian16 } from "../src/allegro/bigEndian16";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadAllegro15 } from "../src/allegro/scan15";
import { AllegroUnits } from "../src/allegro/units";
import type { AllegroBoard } from "../src/allegro/types";
import { readEtchLayerEntries } from "../src/allegro/layers";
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

test("14.2 requires the matching board tag and decodes inline ETCH entries", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brd-14-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const file = path.join(dir, "input.brd");
  const data = Buffer.alloc(0x1300);
  data.writeUInt32LE(0x110604);
  data.writeUInt32LE(1, 8);
  data.write("allv14-23", 0xf8);
  // The class prefix is followed by fixed width names and attributes.
  data.writeUInt32LE(0x02a800, 0x1200);
  data.write("TOP", 0x1204);
  data.write("BOTTOM", 0x1228);
  fs.writeFileSync(file, data);
  assert.equal(isAllegroBrdFile(file), true);
  assert.deepEqual(readEtchLayerEntries(data, new Map(), 0x1200).map(l => l.name), ["TOP", "BOTTOM"]);
  // A different family, a mismatched editor version and a library must all fail.
  for (const [magic, kind, version] of [[0x110504, 1, "allv14-23"], [0x110604, 2, "allv14-23"],
    [0x110604, 1, "allv15-00"]] as const) {
    data.writeUInt32LE(magic);
    data.writeUInt32LE(kind, 8);
    data.write(version, 0xf8);
    fs.writeFileSync(file, data);
    assert.equal(isAllegroBrdFile(file), false);
  }
});

test("15.5/15.6 局部开窗随引脚换轴，过孔仍用原栈，板级和封装图形按各自归属写入", () => {
  const data = Buffer.alloc(0x900);
  const record = (at: number, tag: number, key: number, fields: Record<number, number>) => {
    data.writeUInt32LE(tag, at);
    data.writeUInt32LE(key, at + 4);
    for (const [offset, value] of Object.entries(fields)) data.writeInt32LE(value, at + Number(offset));
  };
  // 顶阻焊长圆、底阻焊圆、顶钢网矩形。底钢网为无轮廓的自定义图形。
  data.writeUInt32LE(500, 0x54);
  record(0x80, 0x7000, 101, { 112: 12, 116: 1400, 120: 600, 224: 2, 228: 800, 232: 800,
    252: 6, 256: 1100, 260: 300, 280: 22, 284: 500, 288: 500, 420: 6, 424: 1200, 428: 400 });
  record(0x280, 0x3400, 102, { 0x34: 101 });
  record(0x2c0, 0x1b400, 103, { 0x24: 104 });
  record(0x300, 0xcc800, 104, { 0x14: 103, 0x1c: 102, 0x40: 800, 0x44: 1600 });
  record(0x360, 0x12cc00, 108, { 0x20: 101, 0x3c: 1200, 0x40: 400 });
  // ED 在 BOARD 和 PACKAGE 中含义不同，放置实例可用，库定义和排线填充不可用。
  const shape = (at: number, tag: number, parent: number, mode = 1) => {
    record(at, tag, at, { 12: parent, 28: at + 1, 36: mode });
    record(at + 48, 0x5400, at + 1, { 8: at + 2, 12: at, 32: 1000 });
    record(at + 88, 0x5400, at + 2, { 8: at + 3, 12: at, 24: 1000, 36: 1000 });
    record(at + 128, 0x5400, at + 3, { 12: at, 28: 1000 });
  };
  shape(0x400, 0xed01a000, 500);
  shape(0x4c0, 0xed09a000, 500);
  shape(0x580, 0xf409a000, 103);
  shape(0x640, 0xf409a000, 999);
  shape(0x700, 0xf409a000, 103, 2);
  for (const magic of [0x120a0c, 0x120f0c]) {
    const board = { magic, units: new AllegroUnits(3, 1000), copperCount: 2, notes: [] } as unknown as AllegroBoard;
    loadAllegro15(data, 0x80, new Map(), board);
    const pad = board.pads[0]!;
    assert.ok(pad.onBottom);
    assert.deepEqual(pad.layerGeometries.map(g => [g.layerIndex, g.figType, g.sizeXMm, g.sizeYMm]),
      [[0, 6, 0.4, 1.2], [-1, 11, 0.6, 1.4], [-2, 2, 0.8, 0.8], [-3, 6, 0.3, 1.1]]);
    // 工艺层不能把贯穿铜环变成空槽。共享栈不能跟随第一个引脚换轴。
    assert.deepEqual(board.vias[0]!.layerGeometries.map(g => [g.layerIndex, g.sizeXMm, g.sizeYMm]),
      [[0, 1.2, 0.4], [1, 1.2, 0.4], [-1, 1.4, 0.6], [-2, 0.8, 0.8], [-3, 1.1, 0.3]]);
    assert.deepEqual(board.gfx.map(g => [g.use, g.onBottom, g.filled]),
      [["soldermask", true, true], ["pastemask", false, true], ["soldermask", false, true]]);
    assert.equal(board.pours.length, 0);
  }
});

test("14.2 reads local copper once and follows only owner-matched records", () => {
  const data = Buffer.alloc(0x600);
  const record = (at: number, tag: number, key: number, fields: Record<number, number>) => {
    data.writeUInt32LE(tag, at);
    data.writeUInt32LE(key, at + 4);
    for (const [offset, value] of Object.entries(fields)) data.writeInt32LE(value, at + Number(offset));
  };
  // Inline name and copper geometry differ from the mask and the 15.x fields.
  record(0, 0x7000, 101, { 0x19c: 6, 0x1a0: 1200, 0x1a4: 400 });
  data.write("PAD14", 12);
  record(0x200, 0x3400, 102, { 0x34: 101 });
  record(0x240, 0x1b400, 103, { 0x24: 104 });
  // A false candidate with the same key precedes the real pin.
  record(0x280, 0xcc800, 104, { 0x14: 999 });
  record(0x300, 0xcc800, 104, { 0x14: 103, 0x1c: 102, 0x38: 2000, 0x3c: 1000, 0x40: 2800, 0x44: 2600 });
  record(0x350, 0x61400, 105, { 0x24: 106 });
  record(0x390, 0x400, 106, { 12: 555, 0x20: 100000000 });
  record(0x400, 0x5400, 106, { 12: 105, 0x10: 200, 0x20: 3000 });
  // Local vias have an empty board bbox. A placed via has its own bounds.
  record(0x450, 0x8012cc00, 107, { 0x20: 101 });
  record(0x500, 0x12cc00, 108, { 0x20: 101, 0x3c: 1200, 0x40: 400 });
  // A placed ETCH LINE and the local copy from its library must yield one stroke.
  record(0x550, 0x1065000, 109, { 12: 103, 0x10: 110 });
  record(0x570, 0x5400, 110, { 12: 109, 0x10: 150, 0x20: 4000 });
  record(0x5a0, 0x2ac00, 111, {});
  record(0x5b0, 0x1065000, 112, { 12: 111, 0x10: 113 });
  record(0x5d0, 0x5400, 113, { 12: 112, 0x10: 150, 0x20: 2000 });
  const board = { magic: 0x110604, units: new AllegroUnits(3, 1000), copperCount: 2, notes: [] } as unknown as AllegroBoard;
  loadAllegro15(data, 0, new Map(), board);
  assert.equal(board.pads.length, 1);
  const p = board.pads[0]!;
  assert.deepEqual([p.stackName, p.sizeXMm, p.sizeYMm, p.onBottom], ["PAD14", 0.4, 1.2, true]);
  assert.deepEqual(p.layerGeometries.map(g => g.layerIndex), [0]);
  assert.deepEqual(board.segs.map(s => [s.layerIndex, s.x2Mm]), [[0, 3], [1, 4]]);
  assert.deepEqual(board.vias.map(v => v.sourceKey), [108]);
});

test("16.0 大端独立解码层序、负坐标、带标志的文字长度，拒绝截断和非法容量", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "allegro-be-"));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const file = path.join(dir, "input.brd");
  const data = Buffer.alloc(0x12a0);
  const put = (at: number, value: number) => data.writeUInt32BE(value, at);
  // 源对象数包括一条字符串、层表、线段和文字，不包括结束符。
  put(0, 0x02000013);
  put(8, 1);
  put(0x14, 4);
  data.write("dbdv16-0", 0xf8);
  put(0x194, 1);
  put(0x45c, 0x98765432);
  put(0x1200, 0x12345678);
  data.write("NC", 0x1204);
  put(0x1208, 0x002a0002);
  data.write("TOP", 0x120c);
  put(0x122c, 0x01011000);
  data.write("BOTTOM", 0x1230);
  put(0x1254, 0x98765432);
  // class 和 subclass 保留原序。文字长度和属性各占一个短整数。
  put(0x1258, 0x00160601);
  put(0x126c, 0xffffff85);
  put(0x1280, 0x00310dfb);
  put(0x1294, 0x00010003);
  data.write("R1", 0x1298);
  put(0x129c, 0x00270000);
  fs.writeFileSync(file, data);
  assert.equal(isAllegroBrdFile(file), true);
  const board = decodeBigEndian16(data);
  assert.deepEqual(fs.readFileSync(file), data);
  assert.equal(board.readUInt32LE(0x1200), 0x12345678);
  assert.equal(board.toString("ascii", 0x1204, 0x1206), "NC");
  assert.equal(board.readUInt32LE(0x122c), 0x088001);
  assert.deepEqual(readEtchLayerEntries(board, new Map(), 0x1208).map(l => l.name), ["TOP", "BOTTOM"]);
  assert.equal(board.readUInt32LE(0x1258), 0x01060016);
  assert.equal(board.readInt32LE(0x126c), -123);
  assert.equal(board.readUInt32LE(0x1294), 0x00030001);
  assert.equal(board.toString("ascii", 0x1298, 0x129a), "R1");
  // 错误的对象数、缺失的结束符、未知标签和超长表必须拒绝。
  assert.throws(() => decodeBigEndian16(data.subarray(0, -1)));
  put(0x14, 2);
  assert.throws(() => decodeBigEndian16(data));
  put(0x14, 4);
  put(0x1258, 0xffff0000);
  assert.throws(() => decodeBigEndian16(data));
  put(0x1258, 0x00360008);
  put(0x1264, 0xffffffff);
  assert.throws(() => decodeBigEndian16(data));
  put(8, 2);
  assert.equal(isBigEndian16(data), false);
  put(8, 1);
  data.write("dbdv16-2", 0xf8);
  assert.equal(isBigEndian16(data), false);
});
