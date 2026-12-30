import test from "node:test";
import assert from "node:assert/strict";
import { emptyText, fillAsciiText } from "../src/altium/asciiText";
import { plotSettings } from "../src/altium/plot";
import { parseAltiumSmartUnions, parseAltiumTexts, rewriteAltiumLayerStackTableFromBoard6 } from "../src/altium/textScan";
import { emptyAltiumBoard, type AltiumText, type AltiumStackCu } from "../src/altium/types";
import { expandMultiArcs } from "../src/altium/multiLayer";
import { commitAsciiVia, flushAsciiTracks } from "../src/altium/asciiPrim";
import { MidLayerCopper } from "../src/export/midLayerCopper";

// 每种制片选项只从绑定当前文档且类型为 Gerber 的任务读取。
const project = [
  "[Document1]", "DocumentPath=x.PcbDoc", "[OutputGroup1]", "OutputType3=Gerber",
  "Configuration3_Item1=|RECORD=GerberView|IncludeUnconnectedMidLayerPads=False|GerberUnit=Imperial|NumberOfDecimals=5|OriginPosition=Relative|",
].join("\r\n");

test("film precision and pad suppression require independent unanimous options", () => {
  const read = (text: string) => plotSettings(text, "x.PcbDoc");
  assert.deepEqual(read(project), { suppressMid: true, gridNm: 254 });
  assert.deepEqual(read(project + "\n" + project.replace("False", "True")), { suppressMid: false, gridNm: 254 });
  assert.deepEqual(read(project + "\n" + project.replace("=5", "=4")), { suppressMid: true, gridNm: 0 });
  for (const invalid of ["GerberUnit", "OriginPosition", "NumberOfDecimals", "Relative", "Imperial"]) {
    assert.deepEqual(read(project.replace(invalid, "missing")), { suppressMid: true, gridNm: 0 });
  }
  assert.equal(read(project + "NumberOfDecimals=5|").gridNm, 0);
  assert.equal(read(project.replace("=5", "=3")).gridNm, 25400);
  assert.equal(read(project.replace("=5", "=4")).gridNm, 2540);
  assert.equal(read(project.replace("x.PcbDoc", "y.PcbDoc")).gridNm, 0);
});

test("physical signal order governs MultiLayer strokes, arcs and keepouts", () => {
  const src = emptyAltiumBoard();
  src.copperCount = 4;
  src.stack.copper = [5, 1, 39, 32].map(altiumIndex => ({ altiumIndex, isPlane: altiumIndex === 39 } as AltiumStackCu));
  const track = { altiumLayer: 74, x1Mm: 0, y1Mm: 0, x2Mm: 2.54, y2Mm: 0,
    x1Au: 0, y1Au: 0, x2Au: 1000000, y2Au: 0, widthMm: 0.127, netName: "R", solderMaskExpMode: 0 };
  flushAsciiTracks([{ ...track, keepout: false }, { ...track, keepout: true }], 4, src.segs, src.lines, src.stack.copper);
  assert.deepEqual(src.segs.map(s => [s.layerIndex, s.netName]), [[0, "R"], [1, "R"], [3, "R"]]);
  assert.deepEqual(src.lines.map(s => s.keepout), [true]);
  const arc = { altiumLayer: 74, cxMm: 0, cyMm: 0, radiusMm: 2, startDeg: 350, endDeg: 10,
    netName: "R", widthMm: 0.127, fullCircle: false };
  src.arcs.push({ ...arc, keepout: false }, { ...arc, keepout: true });
  expandMultiArcs(src);
  assert.deepEqual(src.arcs.map(s => s.altiumLayer), [5, 1, 32, 74]);
  assert.ok(src.arcs.every(s => s.startDeg === 350 && s.endDeg === 10 && s.netName === "R"));
});

test("contact uses the physical stroke and separate filled contours with their own holes", () => {
  const copper = new MidLayerCopper();
  const pad = { x: 0, y: 0, w: 10, h: 10, shape: "circle", angle: 0 };
  copper.addRoute(1, "A", { st: 1, x1: -20, y1: 6, x2: 20, y2: 6 }, 2);
  assert.equal(copper.connected(1, "B", pad), true);
  assert.equal(copper.connected(1, "B", { ...pad, y: -1 }), false);
  const rect = (d: number) => [[-d,-d,d,-d],[d,-d,d,d],[d,d,-d,d],[-d,d,-d,-d]]
    .map(([x1,y1,x2,y2]) => ({ st: 1, x1, y1, x2, y2 }));
  copper.addFill(2, rect(20), [rect(6)]);
  assert.equal(copper.connected(2, "B", pad), false);
  assert.equal(copper.connected(2, "B", { ...pad, x: 1 }), true);
  copper.addFill(2, rect(2), []);
  assert.equal(copper.connected(2, "B", pad), true);
  assert.equal(copper.connected(3, "B", pad), false);
});

test("a via clearance is a single sum in source units", () => {
  const board = emptyAltiumBoard();
  commitAsciiVia(new Map(Object.entries({ X: "2mil", Y: "1mil", DIAMETER: "19.685mil",
    HOLESIZE: "3.937mil", CPC: "7.874mil" })), [], board.vias);
  assert.equal(board.vias[0]?.clearDiameterAu, 196850);
  assert.equal(board.vias[0]?.diameterAu, 196850);
});

// 属性块长度可跨多个高字节，嵌套图元的第二组属性不能覆盖父表。
function table(index: number) {
  const body = Buffer.from("|SELECTION=FALSE|LAYER=TOP|UNIONTYPE=3|UNIONINDEX=" + index +
    "|UNITS=1|ROTATION=90|SELECTION=FALSE|LAYER=TOPOVERLAY|UNIONINDEX=0|");
  const len = Buffer.alloc(4);
  len.writeUInt32LE(body.length);
  return Buffer.concat([len, body]);
}

test("rotated stack tables use their declared units and exact union and column references", () => {
  const unions = parseAltiumSmartUnions(Buffer.concat([table(7), table(8), table(9).subarray(0, 5)]));
  assert.deepEqual(unions.map(t => [t.unionIndex, t.layer]), [[7, "TOP"], [8, "TOP"]]);
  const cell = (xMm: number, yMm: number, text: string, unionIndex = 7) =>
    ({ xMm, yMm, text, unionIndex, altiumLayer: 1 } as AltiumText);
  const labels = [cell(0,0,"Name"),cell(0,1,"Layer"),cell(0,2,"Thickness"),cell(1,0,"Top"),
    cell(1,1,"9"),cell(1,2,"old"),cell(1,1.01,"near"),cell(1,1,"other",8),cell(1,1,"free",0)];
  rewriteAltiumLayerStackTableFromBoard6(labels, new Map([["V9_STACK_LAYER1_NAME","Top"],
    ["V9_STACK_LAYER1_COPTHICK","2mil"]]), unions);
  assert.deepEqual(labels.slice(4).map(r => r.text), ["1","2.00mil","near","other","free"]);
});

test("legacy Texts6 keeps an explicit inverted rectangle when the frame byte is absent", () => {
  const record = Buffer.alloc(235);
  record[0] = 5;
  record.writeUInt32LE(230, 1);
  const body = record.subarray(5);
  body[0] = 33;
  body[43] = body[160] = body[110] = body[123] = 1;
  body[132] = 5;
  body.writeInt32LE(100000, 21);
  body.writeInt32LE(1000000, 124);
  body.writeInt32LE(500000, 128);
  const labels: AltiumText[] = [];
  parseAltiumTexts(record, new Map([[0,"ON"]]), labels, null);
  assert.equal(labels[0]?.invertedRect, true);
  assert.equal(labels[0]?.textAlign, "center");
  assert.equal(labels[0]?.boxWidthMm, 2.54);
  // 未启用反白时，即使保留矩形尺寸也不能生成反白铜面。
  body[110] = 0;
  parseAltiumTexts(record, new Map([[0, "ON"]]), labels, null);
  assert.equal(labels[1]?.inverted, false);
  assert.equal(labels[1]?.invertedRect, false);
  // 启用反白但没有矩形时，取单边距的两倍作为对称描边。
  body[110] = 1;
  body[123] = 0;
  body.writeInt32LE(100000, 111);
  parseAltiumTexts(record, new Map([[0, "ON"]]), labels, null);
  assert.equal(labels[2]?.inverted, true);
  assert.equal(labels[2]?.invertedRect, false);
  assert.equal(labels[2]?.fmt.strokeWidthMm, 0.508);
});

test("the font field round trips UTF-8 bytes while a wide or invalid value remains literal", () => {
  const encoded = Buffer.from("黑体", "utf8").toString("latin1");
  for (const [input, name] of [[encoded,"黑体"],["黑体","黑体"],["Café","Café"]]) {
    const text = emptyText();
    // 字体族和正文分属不同字段，不得将正文字体名替换成系统默认值。
    const props = new Map(Object.entries({ FONTNAME: input, TEXT: "A", TEXTKIND: "1", USETTFONTS: "TRUE", HEIGHT: "10mil" }));
    assert.ok(fillAsciiText(props, text).ok);
    assert.equal(text.fontFamily, name);
  }
});

test("multiline stroke frames retain the full nine-point anchor without advanced snapping", () => {
  for (const code of [5, 6, 9]) {
    const record = Buffer.alloc(236);
    record[0] = 5;
    record.writeUInt32LE(231, 1);
    const body = record.subarray(5);
    body[0] = 1;
    body.writeUInt16LE(2, 25);
    body.writeInt32LE(400000, 21);
    body.writeInt32LE(100000, 36);
    body.writeInt32LE(4000000, 124);
    body.writeInt32LE(2000000, 128);
    body[132] = code;
    body[230] = 1;
    const labels: AltiumText[] = [];
    parseAltiumTexts(record, new Map([[0, "A\r\nB"]]), labels, null);
    const ascii = emptyText();
    assert.ok(fillAsciiText(new Map(Object.entries({
      LAYER: "TOP", FONT: "SANSSERIF", MULTILINE: "TRUE", HEIGHT: "40mil", WIDTH: "10mil",
      X: "0mil", Y: "0mil", INVRECTWIDTH: "400mil", INVRECTHEIGHT: "200mil", TEXT: "A\nB",
      TTFINVERTEDTEXTJUSTIFY: String(code), ADVANCESNAPPING: "FALSE",
    })), ascii).ok);
    assert.equal(labels.length, 1);
    for (const row of [...labels, ascii]) {
      assert.equal(row.textAlign, code === 9 ? "right" : "center");
      assert.equal(row.textBaseline, code === 5 ? "middle" : "bottom");
      assert.ok(Math.abs(row.xMm - (code === 9 ? 10.16 : 5.08)) < 1e-9);
      assert.ok(Math.abs(row.yMm - (code === 5 ? 2.54 : 0)) < 1e-9);
    }
  }
});
