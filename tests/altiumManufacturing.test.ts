import { padRuleMatches } from "../src/altium/write/padRuleScope";
import { LayerType } from "../src/altium/layers";
import assert from "node:assert/strict";
import test from "node:test";
import { BoardEdit } from "../src/board/boardEdit";
import { buildEmptyHqpcbx } from "../src/kicad/skeleton";
import { pushAltiumToBoard } from "../src/altium/write/push";
import { fillCorners } from "../src/altium/write/graphics";
import { emptyText, fillAsciiText } from "../src/altium/asciiText";
import { commitAsciiArc, commitAsciiFill, commitAsciiPad, commitAsciiTrack, flushAsciiTracks } from "../src/altium/asciiPrim";
import { parseExtendedMaskInfo } from "../src/altium/areaScan";
import { parseAltiumTexts } from "../src/altium/textScan";
import { AltiumFontType, emptyAltiumBoard, type AltiumPt, type AltiumText } from "../src/altium/types";
import { auToMmTrack } from "../src/altium/util";
import { barcodeAreas, code128Runs } from "../src/altium/write/barcode";
import { code39Runs, barcodeCaptions, barcodeLayout } from "../src/export/gerbvBarcode";
import { pasteIslands } from "../src/altium/write/graphicAreas";
import { pasteAreaGap } from "../src/altium/write/pads";
import { fillAltiumRuleFromProps } from "../src/altium/ruleScan";
import type { AltiumRule } from "../src/altium/types";

// 两种孔边标志相反时，外扩量和基径必须一起切换。序列化后检查顶底两面的实体尺寸。
test("the selected pad mask mode owns both the expansion and its reference edge", () => {
  for (const ruleHole of [false, true]) {
    const board = emptyAltiumBoard();
    const rule = {} as AltiumRule;
    assert.ok(fillAltiumRuleFromProps(new Map(Object.entries({
      RULEKIND: "SolderMaskExpansion", SCOPE1EXPRESSION: "All", EXPANSION: "0.1mm",
      SOLDERMASKFROMHOLE: String(ruleHole),
    })), rule));
    board.rules.push(rule);
    for (const mode of ["Rule", "Manual"]) {
      const props = new Map(Object.entries({
        LAYER: "MULTILAYER", X: mode === "Rule" ? "3mm" : "6mm", Y: "1mm", XSIZE: "2mm", YSIZE: "2mm",
        HOLESIZE: "1mm", SOLDERMASKEXPANSIONMODE: mode, SOLDERMASKEXPANSION_MANUAL: "0.2mm",
        SOLDERMASKEXPANSIONFROMHOLEEDGE: String(!ruleHole),
      }));
      assert.ok(commitAsciiPad(props, [], board.pads, { maxMidIdx: 0, hasBottom: false }));
    }
    const edit = new BoardEdit(buildEmptyHqpcbx(2));
    pushAltiumToBoard(board, edit);
    const saved = new BoardEdit(edit.serialize());
    for (const layer of [LayerType.SoldermaskTop, LayerType.SoldermaskBottom]) {
      const sizes = saved.rows("pad_geometry").filter(r => Number(r.layer_id) === layer).map(r => Number(r.width_mm));
      assert.deepEqual(sizes.sort((a, b) => a - b), ruleHole ? [1200000, 2400000] : [1400000, 2200000]);
    }
  }
});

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

// 用同一条线和弧覆盖零外扩、正值、负值以及完全耗尽的开窗。
test("manual track and arc openings apply the declared gap on both edges", () => {
  for (const [mil, expected] of [[0, 254000], [2, 355600], [-2, 152400], [-5, 0]] as const) {
    const board = emptyAltiumBoard();
    const tracks: Parameters<typeof commitAsciiTrack>[2] = [];
    const props = new Map(Object.entries({ LAYER: "TOP", WIDTH: "10mil", X1: "0mil", Y1: "0mil",
      X2: "50mil", Y2: "0mil", X: "10mil", Y: "20mil", RADIUS: "30mil", STARTANGLE: "0",
      ENDANGLE: "90", SOLDERMASKEXPANSIONMODE: "Manual", SOLDERMASKEXPANSION_MANUAL: mil + "mil" }));
    assert.ok(commitAsciiTrack(props, [], tracks, { maxMidIdx: 0, hasBottom: false }));
    flushAsciiTracks(tracks, 2, board.segs, board.lines);
    assert.ok(commitAsciiArc(props, [], board.arcs));
    const edit = new BoardEdit(buildEmptyHqpcbx(2));
    pushAltiumToBoard(board, edit);
    const saved = new BoardEdit(edit.serialize());
    // 顶层阻焊只包含这两个源对象，内缩为零时不应留下倒置路径。
    const widths = saved.rows("graphic_path").filter(r => Number(r.layer_id) === LayerType.SoldermaskTop)
      .map(r => Number(r.line_width_mm));
    assert.deepEqual(widths, expected ? [expected, expected] : []);
  }
});

// 同一尺寸的普通盘与自定义盘必须分栈。自定义面只取代所属工艺层的闪光。
test("a linked custom opening leaves an equal standard pad and its copper intact", () => {
  for (const linked of [0, 1]) {
    const board = emptyAltiumBoard();
    for (const x of ["10mm", "20mm"]) {
      const pad = new Map(Object.entries({ LAYER: "TOP", X: x, Y: "1mm", XSIZE: "1mm", YSIZE: "1mm" }));
      assert.ok(commitAsciiPad(pad, [], board.pads, { maxMidIdx: 0, hasBottom: false }));
    }
    const x = board.pads[linked]!.xMm;
    board.regions.push({
      name: "custom", netName: "", kind: 0, padIndex: linked, altiumLayer: 1, polyIndex: -1,
      boardCutout: false, keepout: false, pts: fillCorners(x - 1, 0, x + 1, 2, 0), holes: [],
      solderMaskExpMode: 2, solderMaskExpMm: 0.05, pasteMaskExpMode: 2, pasteMaskExpMm: -0.1,
    });
    const edit = new BoardEdit(buildEmptyHqpcbx(2));
    pushAltiumToBoard(board, edit);
    const saved = new BoardEdit(edit.serialize());
    const layers = (table: string, id: number) => saved.rows(table).filter(r => +r.layer_id! === id).length;
    assert.equal(layers("pad_geometry", LayerType.Conductor1), 2);
    for (const layer of [LayerType.SoldermaskTop, LayerType.PastemaskTop]) {
      assert.equal(layers("pad_geometry", layer), 1);
      assert.equal(layers("area_figure", layer), 1);
    }
  }
});

test("full ASCII Code 39 and Code 128 select the specified symbol sets", () => {
  // 星号、A、星号，中间各留一个窄空。小写字母扩展为加号和大写字母。
  assert.equal(code39Runs("A"), "121121211" + "1" + "211112112" + "1" + "121121211");
  assert.equal(code39Runs("a").length, 39);
  assert.equal(code39Runs(":").length, 39);
  assert.equal(code39Runs("中"), "");
  // Start B, a, Code A, A, check=(104+65+2*101+3*33) mod 103, stop.
  assert.equal(code128Runs("aA"), "211214" + "121124" + "311141" + "111323" + "312311" + "2331112");
});

test("captioned codes round-trip as a barcode with one child label and no geometry payload", () => {
  const board = emptyAltiumBoard();
  const t = emptyText();
  t.fmt.fontType = AltiumFontType.Barcode;
  t.text = "A2"; t.altiumLayer = 33; t.xMm = 10; t.yMm = 20; t.angleDeg = 90;
  t.mirrored = true; t.heightMm = 1; t.boxWidthMm = 10; t.boxHeightMm = 6;
  Object.assign(t.barcode, { kind: 0, showText: true, renderMode: 1, inverted: true,
    fontName: "Arial", marginXMm: 0.2, marginYMm: 0.1, fullWMm: 22, fullHMm: 4 });
  board.texts.push(t);
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(board, edit);
  const saved = new BoardEdit(edit.serialize());
  const child = saved.rows("graphic_label")[0]!;
  const code = barcodeCaptions(saved).get(String(child.id))!;
  assert.equal(code.barcodeName, "Code39");
  assert.equal(Number(code.areaWidthMm), 10000000);
  assert.equal(Number(code.codeHeightMm), 5800000);
  assert.ok(!code.paramsJson);
  assert.deepEqual([child.origin_x_mm, child.origin_y_mm], ["9900000", "19800000"]);
  assert.deepEqual([child.box_width_mm, child.box_height_mm], ["9600000", "5800000"]);
  // 从重开的模型回到条码局部坐标，逆转 90 度和镜像后应恢复原边距。
  const layout = barcodeLayout(code, child, 9.9, 19.8)!.options;
  assert.ok(Math.abs(layout.left - 0.2) < 1e-12 && Math.abs(layout.bottom - 0.1) < 1e-12);
  assert.equal(layout.runs, code39Runs("A2"));
  // 修改码高只关掉条形，反白底板和文字仍有各自的尺寸。
  const caption = barcodeLayout({...code, codeHeightMm: "0"}, child, 9.9, 19.8)!.options;
  assert.equal(caption.runs, "");
  assert.equal(caption.width, 10);
  assert.equal(caption.reversed, true);
});

// 以同一对象检查位号、封装和网络。引号内的 Or 和转义单引号不得被当成分隔符。
test("pad process expressions require every clause to parse before accepting a match", () => {
  const board = emptyAltiumBoard();
  const props = new Map(Object.entries({ LAYER: "TOP", X: "2mm", Y: "1mm", XSIZE: "1mm", YSIZE: "1mm" }));
  assert.ok(commitAsciiPad(props, [], board.pads, { maxMidIdx: 0, hasBottom: false }));
  const pad = board.pads[0]!;
  pad.netName = "A Or B";
  const ok = (s: string) => padRuleMatches(board, pad, s);
  assert.ok(ok("not IsVia") && ok("(IsPad)") && ok("InNet('A Or B')"));
  assert.ok(!ok("IsVia") && !ok("Component=U1"));
  board.comps.push({ refdes: "U1", pattern: "Q'FN", sourceDesc: "", fpDesc: "", libRef: "",
    xMm: 0, yMm: 0, angleDeg: 0, onBottom: false, nameOn: true, commentOn: false });
  pad.compIndex = 0;
  board.componentClasses = new Map([["GROUP", new Set(["U1"])]]);
  for (const exp of ["Component = u1", "(InComponentClass('Group'))", "HasFootprint('Q''FN')",
    "IsPad and (InComponent('R1') OR InComponent('U1'))"]) assert.ok(ok(exp), exp);
  // 匹配前缀后仍须处理其余输入。未知谓词、尾随运算符和错误对象类型都不能生效。
  for (const exp of ["Component=U10", "Component=U1 and IsVia", "Not IsVia Or IsPad", "InComponent('U1') Or",
    "InComponent('U1') Or IsLocked", "IsVia and (InComponent('U1'))", "HasFootprint('U1')"]) assert.ok(!ok(exp), exp);
});
