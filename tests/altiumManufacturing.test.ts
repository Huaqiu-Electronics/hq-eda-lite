import assert from "node:assert/strict";
import test from "node:test";
import { BoardEdit } from "../src/board/boardEdit";
import { buildEmptyHqpcbx } from "../src/kicad/skeleton";
import { pushAltiumToBoard } from "../src/altium/write/push";
import { fillCorners } from "../src/altium/write/graphics";
import { emptyText, fillAsciiText } from "../src/altium/asciiText";
import { commitAsciiFill } from "../src/altium/asciiPrim";
import { parseExtendedMaskInfo } from "../src/altium/areaScan";
import { parseAltiumTexts } from "../src/altium/textScan";
import { AltiumFontType, emptyAltiumBoard, type AltiumPt, type AltiumText } from "../src/altium/types";
import { auToMmTrack } from "../src/altium/util";
import { barcodeAreas, code128Runs } from "../src/altium/write/barcode";
import { pasteIslands } from "../src/altium/write/graphicAreas";
import { pasteAreaGap } from "../src/altium/write/pads";

// 两个绝对值的 AU 尾数都是 45，转为三位 mil 后落在相反的半格侧。
test("the decimal mil stage precedes signed 2.5 coordinate formatting", () => {
  for (const sign of [1, -1]) {
    assert.equal(auToMmTrack(sign * 3797245, 254), sign * 37972 * 0.000254);
    assert.equal(auToMmTrack(sign * 6647245, 254), sign * 66473 * 0.000254);
  }
});

test("inversion belongs to the actual text type, including the extended barcode byte", () => {
  const props = new Map(Object.entries({ LAYER: "TOPOVERLAY", TEXT: "AB", INVERTED: "TRUE",
    USEINVERTEDRECTANGLE: "TRUE", INVRECTWIDTH: "120mil", INVRECTHEIGHT: "60mil", HEIGHT: "50mil" }));
  const text = emptyText();
  assert.ok(fillAsciiText(props, text).ok);
  assert.deepEqual([text.inverted, text.invertedRect, text.boxWidthMm], [false, false, 0]);
  const record = Buffer.alloc(235);
  record[0] = 5;
  record.writeUInt32LE(230, 1);
  const body = record.subarray(5);
  body[0] = 33;
  body[110] = body[123] = 1;
  body.writeInt32LE(100000, 21);
  const labels: AltiumText[] = [];
  parseAltiumTexts(record, new Map([[0, "AB"]]), labels, null);
  assert.equal(labels[0]!.inverted, false);
  body[160] = AltiumFontType.Barcode;
  body[159] = 1;
  // 225 是显示文字开关。后续的层号不参与判断。
  for (const show of [0, 1]) {
    body[225] = show;
    body[226] = 6;
    parseAltiumTexts(record, new Map([[0, "AB"]]), labels, null);
    assert.equal(labels.at(-1)!.barcode.showText, !!show);
    assert.equal(labels.at(-1)!.barcode.inverted, true);
  }
});

test("Code 128 emits a weighted check, alternate sets and a mirrored local negative", () => {
  // Start A, A=33, check=33, stop. 数字对由 C 集编码。
  assert.equal(code128Runs("A"), "2114121113231113232331112");
  assert.ok(code128Runs("1234").startsWith("211232112232131123"));
  assert.equal(code128Runs("中"), "");
  const t = emptyText();
  t.text = "A"; t.xMm = 10; t.yMm = 2;
  Object.assign(t.barcode, { kind: 1, fullWMm: 4.6, fullHMm: 2, marginXMm: 0.3, marginYMm: 0.1,
    minWMm: 0.1, showText: false, renderMode: 1 });
  const ink = barcodeAreas(t);
  assert.equal(ink.length, 13);
  t.barcode.inverted = true;
  t.mirrored = true;
  const negative = barcodeAreas(t);
  assert.equal(negative.length, 16);
  assert.ok(negative.flat().every(p => p.xMm <= t.xMm));
  const area = (rings: AltiumPt[][]) => rings.reduce((s, p) => s +
    Math.abs((p[2]!.xMm - p[0]!.xMm) * (p[2]!.yMm - p[0]!.yMm)), 0);
  assert.ok(Math.abs(area(ink) + area(negative) - 5.2 * 2.2) < 1e-10);
  t.barcode.kind = 2;
  assert.equal(barcodeAreas(t).length, 0);
});

test("paste is independent of solder enablement and preserves a signed manual expansion", () => {
  const { fills } = emptyAltiumBoard();
  const props = new Map(Object.entries({ LAYER: "TOP", X1: "1mil", Y1: "2mil", X2: "41mil",
    Y2: "22mil", SOLDERMASKEXPANSIONMODE: "None", PASTEMASKEXPANSIONMODE: "Manual",
    PASTEMASKEXPANSION_MANUAL: "-1mil" }));
  assert.ok(commitAsciiFill(props, [], fills));
  assert.equal(fills[0]!.solderMaskExpMode, 0);
  assert.equal(fills[0]!.pasteMaskExpMode, 2);
  assert.equal(fills[0]!.pasteMaskExpMm, -0.0254);
  const g = pasteAreaGap(1, 1.1, -40);
  assert.ok(Math.abs((1 + 2*g) * (1.1 + 2*g) - 0.66) < 1e-12);
  assert.equal(pasteAreaGap(2, 3, -100), -1);
});

test("signed paste offsets keep holes, split narrow necks and allow empty results", () => {
  const ring = (coords: number[][]): AltiumPt[] => coords.map(([x,y]) => ({
    xMm: x!, yMm: y!, isArc: false, cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false,
  }));
  const box = ring([[0,0],[3,0],[3,3],[0,3]]);
  const hole = ring([[1,1],[2,1],[2,2],[1,2]]);
  assert.equal(pasteIslands(box, [hole], -0.1)[0]?.holes.length, 1);
  assert.equal(pasteIslands(box, [], -2).length, 0);
  const joined = ring([[0,0],[2,0],[2,0.9],[3,0.9],[3,0],[5,0],[5,2],[3,2],[3,1.1],[2,1.1],[2,2],[0,2]]);
  assert.equal(pasteIslands(joined, [], -0.2).length, 2);
});

// 扩展表常只给单侧模式。显式 None 和缺字段在继承焊盘外扩时意义不同。
test("extended mask records distinguish an explicit None from a missing solder mode", () => {
  for (const token of ["", "|SOLDERMASKEXPANSIONMODE=None"]) {
    const text = Buffer.from("|TYPE=Mask|PRIMITIVEOBJECTID=Region|PRIMITIVEINDEX=4" +
      "|PASTEMASKEXPANSIONMODE=Manual|PASTEMASKEXPANSION_MANUAL=0mil" + token);
    const record = Buffer.alloc(text.length + 4);
    record.writeUInt32LE(text.length);
    text.copy(record, 4);
    const mask = parseExtendedMaskInfo(record, "Region").get(4)!;
    assert.equal(mask.hasMode, !!token);
    assert.equal(mask.mode, 0);
    assert.equal(mask.pasteMode, 2);
    assert.equal(mask.pasteMm, 0);
  }
});

// 显式的底面阻焊与器件是否还有表贴焊盘无关，零、负数都是真实手动值。
test("bottom region openings follow the declaration even with no SMD pads", () => {
  for (const [mode, gap, count] of [[2, 0.05, 1], [2, 0, 1], [2, -2, 0], [0, 0.05, 0]] as const) {
    const board = emptyAltiumBoard();
    board.regions.push({
      name: "contact", netName: "", kind: 0, compIndex: 0, altiumLayer: 32, polyIndex: -1,
      boardCutout: false, keepout: false, pts: fillCorners(1, 2, 4, 3, 0), holes: [],
      solderMaskExpMode: mode, solderMaskExpMm: gap, pasteMaskExpMode: 0,
    });
    const edit = new BoardEdit(buildEmptyHqpcbx(2));
    pushAltiumToBoard(board, edit);
    const saved = new BoardEdit(edit.serialize());
    const names = saved.rows("area_figure").map(r => String(r.figure_name));
    assert.equal(names.filter(n => n.startsWith("altium_region_mask_")).length, count);
    assert.ok(!names.some(n => n.startsWith("altium_region_paste_")));
  }
});
