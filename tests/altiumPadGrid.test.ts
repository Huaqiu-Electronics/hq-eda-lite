import assert from "node:assert/strict";
import test from "node:test";
import { commitAsciiArc, commitAsciiPad, commitAsciiTrack, flushAsciiTracks, type AsciiTrackRaw } from "../src/altium/asciiPrim";
import { resolveAsciiRegionCompFromPads } from "../src/altium/asciiRegion";
import { fillAltiumRuleFromProps } from "../src/altium/ruleScan";
import { parseAltiumPads } from "../src/altium/primScan";
import { projectToGerberFiles } from "../src/export/toGerbv";
import { BoardEdit } from "../src/board/boardEdit";
import { buildEmptyHqpcbx } from "../src/kicad/skeleton";
import { pushAltiumToBoard } from "../src/altium/write/push";
import { emptyAltiumBoard, type AltiumPad } from "../src/altium/types";
import { alignAltiumFillCenters, altiumFillBounds } from "../src/altium/util";
import { auToMmRegion, alignAltiumPadCenters, altiumPlotMmFromAu, auToMmFromOrigin, auToMmRaw, auToMmTrack } from "../src/altium/util";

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

test("flash centers share the track grid without rounding aperture dimensions to float", () => {
  // 50393705 AU 为 128.0000107 mm。先取 X45 再转单精度得到 128.000015258789…。
  const delta = 50393705;
  for (const shift of [0, 10000003, -123456789]) {
    const origin = {
      xAu: shift, yAu: -shift,
      xMm: altiumPlotMmFromAu(shift), yMm: altiumPlotMmFromAu(-shift),
    };
    const flash = {
      xMm: auToMmRaw(shift - delta), yMm: auToMmRaw(delta - shift),
      sizeMm: altiumPlotMmFromAu(delta),
    };
    alignAltiumPadCenters([flash], origin);
    assert.equal(flash.xMm, origin.xMm - 128.00002);
    assert.equal(flash.yMm, origin.yMm + 128.00002);
    assert.equal(flash.sizeMm, 128.00001);
    assert.equal(flash.xMm, auToMmFromOrigin(shift - delta, shift, origin.xMm));
  }
});

test("track coordinates retain X45 ticks adjacent to four-decimal grid lines", () => {
  // 细分刻度处的竖线不得因接近四位小数而横移。
  assert.equal(auToMmTrack(-13474413), -34.22501);
  assert.equal(auToMmTrack(13474413), 34.22501);
  assert.equal(auToMmTrack(50393705), 128.00002);
  // 整板平移后，相对图纸的坐标不变。
  for (const shift of [0, 12345678, -87654321]) {
    const origin = altiumPlotMmFromAu(shift);
    assert.equal(auToMmFromOrigin(shift - 13474413, shift, origin), origin - 34.22501);
  }
});

test("explicit mask regions never suppress pad openings by location or pad size", () => {
  for (const layer of ["TOP", "BOTTOM"]) {
    const src = emptyAltiumBoard();
    for (const [i, size] of ["12mil", "1mil", "12mil", "12mil"].entries()) {
      const props = new Map([["LAYER", layer], ["X", i * 10 + "mil"], ["Y", "0mil"],
        ["XSIZE", size], ["YSIZE", size], ["CSEV", "2"], ["CSE", i === 3 ? "-6mil" : "0mil"]]);
      assert.ok(commitAsciiPad(props, [], src.pads, {maxMidIdx: 0, hasBottom: false}));
    }
    // 第三个盘明确盖油，第四个盘收缩至零；前两个盘即使与手画窗重叠也应保留开窗。
    if (layer === "TOP") src.pads[2]!.tentSolderTop = true;
    else src.pads[2]!.tentSolderBot = true;
    const pts = [[-0.01,-0.01],[0.3,-0.01],[0.3,0.01],[-0.01,0.01]].map(([x,y]) => ({
      xMm: x!, yMm: y!, isArc: false, cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false,
    }));
    src.regions.push({name: "", netName: "", kind: 0, altiumLayer: layer === "TOP" ? 37 : 38,
      polyIndex: -1, boardCutout: false, keepout: false, pts, holes: []});
    const edit = new BoardEdit(buildEmptyHqpcbx(2));
    pushAltiumToBoard(src, edit);
    const saved = new BoardEdit(edit.serialize());
    const scope = layer === "TOP" ? "Solder_Top" : "Solder_Bottom";
    const windows = saved.rows("pad_geometry").filter(r => r.layer_scope === scope);
    assert.deepEqual(windows.map(r => Number(r.width_mm)).sort((a,b) => a-b), [25400, 304800]);
    assert.equal(saved.rows("area_figure_segment").length, 4);
  }
});

test("Pads6 uses complete signed CPE and CSE values even without mode bytes", () => {
  for (const length of [90, 91, 92, 93, 94, 103]) {
    const body = Buffer.alloc(length);
    body[0] = 1;
    body[49] = 2;
    body.writeInt32LE(400000, 21);
    body.writeInt32LE(400000, 25);
    body.writeInt32LE(-10000, 86);
    if (length >= 94) body.writeInt32LE(40000, 90);
    const header = Buffer.alloc(21);
    header[0] = 2;
    header.writeUInt32LE(length, 17);
    const pads: AltiumPad[] = [];
    parseAltiumPads(Buffer.concat([header, body, Buffer.alloc(4)]), [], pads, null);
    assert.equal(pads[0]!.pasteExpMm, -0.0254);
    assert.equal(pads[0]!.solderExpMm, length >= 94 ? 0.1016 : 0);
    assert.ok(pads[0]!.pasteFromRule && pads[0]!.solderFromRule);
  }
});

test("signed drill-only pad sizes expand before deciding whether a mask opening exists", () => {
  const src = emptyAltiumBoard();
  for (const [i, size] of ["-12mil", "-8mil", "-4mil", "0mil"].entries()) {
    const props = new Map(Object.entries({
      LAYER: "MULTILAYER", X: 100 * i + "mil", Y: "0mil", XSIZE: size, YSIZE: size,
      HOLESIZE: "30mil", PLATED: "FALSE", CSEV: "2", CSE: "4mil",
      ...(i === 0 ? {HOLETYPE: "2", HOLEWIDTH: "60mil"} : {}),
    }));
    assert.ok(commitAsciiPad(props, [], src.pads, {maxMidIdx: 0, hasBottom: false}));
  }
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(src, edit);
  const saved = new BoardEdit(edit.serialize());
  // 负数和零面积均不开窗。其余两枚同孔径焊盘分别开 4 mil、8 mil。
  assert.equal(saved.rows("drill_geometry").length, 4);
  for (const layer of ["Solder_Top", "Solder_Bottom"]) {
    const widths = saved.rows("pad_geometry").filter(r => r.layer_scope === layer)
      .map(r => Number(r.width_mm)).sort((a,b) => a-b);
    assert.deepEqual(widths, [101600, 203200]);
  }
});

test("通孔底铜为零时按零基径外扩，非零底盘和按孔边外扩保持独立", () => {
  const src = emptyAltiumBoard();
  for (const [index, bottom] of [0, 2, 0].entries()) {
    const props = new Map(Object.entries({
      LAYER: "MULTILAYER", X: index*500+"mil", Y: "0mil", XSIZE:"200mil", YSIZE:"200mil",
      HOLESIZE:"40mil", PLATED:"TRUE", CSEV:"2", CSE:"4mil",
      SOLDERMASKEXPANSIONFROMHOLEEDGE:String(index===2),
    }));
    assert.ok(commitAsciiPad(props, [], src.pads, {maxMidIdx:2,hasBottom:true}));
    // 三个焊盘使用相同内层尺寸，不允许由它推断底面开窗。
    Object.assign(src.pads.at(-1)!, {sizeMidXMm:4,sizeMidYMm:4,sizeBotXMm:bottom,sizeBotYMm:bottom});
  }
  const edit = new BoardEdit(buildEmptyHqpcbx(4));
  pushAltiumToBoard(src,edit);
  const saved = new BoardEdit(edit.serialize());
  const openings = saved.rows("pad_geometry").filter(r=>r.layer_scope==="Solder_Bottom");
  // 零底盘、孔径 1.016 mm 和非零底盘 2 mm 均在两侧各外扩 4 mil。
  assert.deepEqual(openings.map(r=>Number(r.width_mm)).sort((a,b)=>a-b),[203200,1219200,2203200]);
  assert.ok(openings.every(r=>r.height_mm===r.width_mm));
});

test("a zero-size drill uses the hole diameter only with explicit hole-edge expansion", () => {
  const src = emptyAltiumBoard();
  for (const edge of [false, true]) {
    const props = new Map(Object.entries({
      LAYER: "MULTILAYER", X: edge ? "100mil" : "0mil", Y: "0mil",
      XSIZE: "0mil", YSIZE: "0mil", HOLESIZE: "40mil", PLATED: "FALSE",
      CSEV: "2", CSE: "20mil", SOLDERMASKEXPANSIONFROMHOLEEDGE: String(edge),
    }));
    assert.ok(commitAsciiPad(props, [], src.pads, {maxMidIdx: 0, hasBottom: false}));
  }
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(src, edit);
  const saved = new BoardEdit(edit.serialize());
  for (const layer of ["Solder_Top", "Solder_Bottom"]) {
    const widths = saved.rows("pad_geometry").filter(r => r.layer_scope === layer)
      .map(r => Number(r.width_mm)).sort((a,b) => a-b);
    assert.deepEqual(widths, [1016000, 2032000]);
  }
});

test("absent board rules preserve each pad's signed values without borrowing another pad's expansion", () => {
  const src = emptyAltiumBoard();
  for (let i = 0; i < 3; ++i) {
    const props = new Map(Object.entries({
      LAYER: "TOP", X: i * 100 + "mil", Y: "0mil", XSIZE: "40mil", YSIZE: "40mil",
      CSEV: "1", CPEV: "1", ...(i === 2 ? {} : {CSE: "4mil", CPE: "-1mil"}),
    }));
    assert.ok(commitAsciiPad(props, [], src.pads, {maxMidIdx: 0, hasBottom: false}));
  }
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(src, edit);
  const saved = new BoardEdit(edit.serialize());
  const widths = (layer: string) => saved.rows("pad_geometry").filter(r => r.layer_scope === layer)
    .map(r => Number(r.width_mm)).sort((a,b) => a-b);
  assert.deepEqual(widths("Solder_Top"), [1016000, 1219200]);
  assert.deepEqual(widths("Paste_Top"), [965200, 1016000]);
});

test("KIND=2 contours do not create positive component paste or solder regions", () => {
  const src = emptyAltiumBoard();
  const pts = [[0,0],[1,0],[1,1],[0,1]].map(([x,y]) => ({
    xMm: x!, yMm: y!, isArc: false, cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false,
  }));
  for (const altiumLayer of [35,36,37,38]) {
    for (const kind of [0,2]) src.regions.push({
      name: "", netName: "", kind, altiumLayer, compIndex: 0,
      polyIndex: -1, boardCutout: false, keepout: false, pts, holes: [],
    });
  }
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(src, edit);
  const saved = new BoardEdit(edit.serialize());
  assert.equal(saved.rows("area_figure_segment").length, 16);
});

test("relative plotting rounds the converted millimetres on both sides of a decimal midpoint", () => {
  // 两个相同余数的 AU 值经单位换算后分居十进制中点两侧，不能统一向零或向外取整。
  for (const sign of [1, -1]) {
    // 两轴分别使用正负非零原点，先量化绝对坐标会改变测试中的半格。
    const origin = { xAu: 1234, yAu: -567, xMm: 1, yMm: -2 };
    const pad = { xMm: auToMmRaw(origin.xAu + sign * 2265750),
      yMm: auToMmRaw(origin.yAu + sign * 5940250) };
    alignAltiumPadCenters([pad], origin);
    assert.equal(pad.xMm, origin.xMm + sign * 5.755);
    assert.equal(pad.yMm, origin.yMm + sign * 15.08824);
    // 低侧结果也可以是奇数刻度，不能套用偶数舍入。
    const odd = {xMm: auToMmRaw(origin.xAu + sign * 13922250), yMm: auToMmRaw(origin.yAu)};
    alignAltiumPadCenters([odd], origin);
    assert.equal(odd.xMm, origin.xMm + sign * 35.36251);
    // 成面点保留定点半格规则。
    assert.equal(auToMmRegion(sign * 250), sign * 0.00064);
  }
});

test("roundrect flashes share half turns per orientation and preserve local dimensions", () => {
  const src = emptyAltiumBoard();
  src.copperCount = 2;
  // 同形焊盘先出现竖向的 270°，再出现横向的 180°。保存时各个引脚仍有自己的板角。
  // 底层仅含 90° 和 0°，按层单独建表会丢掉顶层先定义的角度。
  const angles = [270, 180, 90, 0, 90, 0];
  for (const [i, angle] of angles.entries()) {
    assert.ok(commitAsciiPad(new Map([
      ["LAYER",i < 4 ? "TOP" : "BOTTOM"], ["X", String(200 * i) + "mil"], ["Y","50mil"],
      ["XSIZE","100mil"], ["YSIZE","50mil"], ["SHAPE","ROUNDEDRECTANGLE"],
      ["CRPCT","25"], ["ROTATION",String(angle)],
    ]), [], src.pads, {maxMidIdx: 0, hasBottom: false}));
  }
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(src, edit);
  const saved = new BoardEdit(edit.serialize());
  // 从序列化结果读回，检查对称去重没有反向覆盖引脚的可编辑角度。
  assert.deepEqual(saved.rows("symbol_pin_def").map(r => Number(r.rotation_deg)), angles);
  const project = {path:"", kind:"hqpcbx", rows:(name:string)=>saved.rows(name),
    tableNames:()=>[], stepBlob:()=>null};
  const {files} = projectToGerberFiles(project, {vendor:"altium"});
  // 两个方向各生成一个宏，每个宏的第一条中心矩形保留局部 X 尺寸。
  for (const layer of ["CopperTop.GTL", "Pastemask_Top.GBR", "CopperBottom.GBL", "Pastemask_Bottom.GBR"]) {
    const film = files.find(f => f.name === layer)!.data.toString();
    // D 码由每个文件自行分配，只核对 21 号图元的宽度和旋转角。
    const macros = [...film.matchAll(/%AMROUNDEDRECTD[0-9]+[*]\s*21,1,([0-9.]+),[0-9.]+,0,0,([0-9.]+)[*]/g)];
    assert.deepEqual(macros.map(m => [Number(m[1]), Number(m[2])]), [[2.54,270], [2.54,180]]);
  }
});

test("copper draw and flash share the metric X45 grid without moving area vertices", () => {
  for (const sign of [1, -1]) {
    // 相同的半格余数，在双精度毫米下可分居十进制中点两侧。
    assert.equal(auToMmTrack(sign * 26515750), sign * 67.35);
    assert.equal(auToMmTrack(sign * 5940250), sign * 15.08824);
    assert.equal(auToMmRegion(sign * 26515750), sign * 67.35001);
  }
});

test("explicit solder apertures stay on their own side without copper or additional expansion", () => {
  const src = emptyAltiumBoard();
  for (const layer of ["TOPSOLDER","BOTTOMSOLDER"]) {
    assert.ok(commitAsciiPad(new Map(Object.entries({
      LAYER: layer, SHAPE: "RECTANGLE", XSIZE: "60mil", YSIZE: "50mil",
      X: "100mil", Y: "100mil", CSE: "4mil", CSEV: "1",
    })), [], src.pads, { maxMidIdx: 0, hasBottom: false }));
  }
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(src, edit);
  const saved = new BoardEdit(edit.serialize());
  const geometry = saved.rows("pad_geometry");
  assert.deepEqual(geometry.map(r => r.layer_scope).sort(), ["Solder_Bottom","Solder_Top"]);
  for (const r of geometry) assert.equal(Number(r.width_mm), 1524000);
  for (const pin of saved.rows("component_pin")) assert.equal(pin.layer_from_id, pin.layer_to_id);
});

test("InComponent is evaluated before pad stack reuse and honors priority and manual values", () => {
  const src = emptyAltiumBoard();
  for (const [i, refdes] of ["J1","J2","J3"].entries()) {
    src.comps.push({refdes, pattern: "same", libRef: "", sourceDesc: "", fpDesc: "",
      xMm: 0, yMm: 0, angleDeg: 0, onBottom: false, nameOn: false, commentOn: false});
    assert.ok(commitAsciiPad(new Map(Object.entries({
      LAYER: "TOP", COMPONENT: String(i), XSIZE: "40mil", YSIZE: "40mil",
      X: (100 * i) + "mil", Y: "0mil", CPE: "0mil", CPEV: i === 2 ? "2" : "1",
    })), [], src.pads, {maxMidIdx: 0, hasBottom: false}));
  }
  function paste(scope1: string, priority: number, gapMm: number, enabled = true) {
    src.rules.push({name: "paste", kind: "PasteMaskExpansion", style: "", scope1, scope2: "All",
      priority, gapMm, scopeAll: scope1 === "All", enabled, widthMm: 0,
      minWidthMm: 0, maxWidthMm: 0, drillMm: 0});
  }
  paste("All", 4, 0.05);
  paste("InComponent('J1')", 3, -1);
  paste("InComponent('J3')", 2, -1);
  paste("InComponent('J2') And IsVia", 1, -1);
  paste("InComponent('J2')", 1, -1, false);
  paste("InComponent('J2')", 5, -1);
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(src, edit);
  const saved = new BoardEdit(edit.serialize());
  // J1 被规则关窗，J2 使用全板规则，J3 显式零保留原尺寸。
  assert.equal(saved.rows("padstack_def").length, 3);
  assert.deepEqual(saved.rows("pad_geometry").filter(r => r.layer_scope === "Paste_Top")
    .map(r => Number(r.width_mm)).sort((a,b) => a-b), [1016000,1116000]);
});

test("mask rules use direct class members, manual overrides and the complete predicate", async () => {
  const { parseAltiumClasses } = await import("../src/altium/classScan");
  const src = emptyAltiumBoard();
  const record = (fields: string) => {
    const bytes = Buffer.from(fields);
    const header = Buffer.alloc(4);
    header.writeUInt32LE(bytes.length);
    return Buffer.concat([header, bytes]);
  };
  parseAltiumClasses(Buffer.concat([
    record("|KIND=0|NAME=A'b|M0=U2|"),
    record("|KIND=1|NAME=A'b|M0=u1|M1=U3|"),
    record("|KIND=1|NAME=A'b|SUPERCLASS=TRUE|M0=U2|"),
    record("|KIND=3|NAME=A'b|M0=u2-SH-2|M1=U1-1|"),
    record("|KIND=3|NAME=Every Land|SUPERCLASS=TRUE|"),
    record("|KIND=3|NAME=All Pads|SUPERCLASS=FALSE|"),
  ]), src.netClasses, null, src.componentClasses, src.padClasses);
  assert.deepEqual(src.netClasses.map(c => c.memberNames), [["U2"]]);
  assert.deepEqual([...src.componentClasses!.get("A'B")!], ["U1", "U3"]);
  for (const [i, refdes] of ["U1","U2","U3"].entries()) {
    src.comps.push({refdes, pattern: "same", libRef: "", sourceDesc: "", fpDesc: "",
      xMm: 0, yMm: 0, angleDeg: 0, onBottom: false, nameOn: false, commentOn: false});
    assert.ok(commitAsciiPad(new Map(Object.entries({
      LAYER: "TOP", COMPONENT: String(i), XSIZE: "40mil", YSIZE: "40mil",
      X: (100 * i) + "mil", Y: "0mil", CSE: "0mil", CSEV: i === 2 ? "2" : "1",
    })), [], src.pads, {maxMidIdx: 0, hasBottom: false}));
  }
  // 名称相同的器件类与焊盘类不能互用。未归属焊盘只命中明确声明的超类。
  const { padRuleMatches } = await import("../src/altium/write/padRuleScope");
  const named = { ...src.pads[1]!, name: "sh-2" };
  const free = { ...named, compIndex: -1 };
  assert.ok(padRuleMatches(src, named, "InPadClass('A''b')"));
  assert.ok(!padRuleMatches(src, named, "InComponentClass('A''b')"));
  assert.ok(!padRuleMatches(src, { ...named, name: "2" }, "InPadClass('A''b')"));
  // 类名不能隐式指定全集。即使名为 All Pads，普通类也不能匹配未列出的自由盘。
  assert.ok(!padRuleMatches(src, free, "InPadClass('All Pads')"));
  assert.ok(padRuleMatches(src, free, "InPadClass('Every Land')"));
  // 即便前一项为真，也要完整解析后续谓词。错误后缀不会抬高规则优先级。
  assert.ok(!padRuleMatches(src, free, "InPadClass('Every Land') Or IsLocked"));
  assert.ok(padRuleMatches(src, named, "IsPad And (InPadClass('Empty') Or InPadClass('A''b'))"));
  function rule(scope1: string, priority: number, gapMm: number) {
    src.rules.push({ name: String(priority), kind: "SolderMaskExpansion", style: "", scope1,
      scope2: "All", priority, gapMm, scopeAll: scope1 === "All", enabled: true, widthMm: 0,
      minWidthMm: 0, maxWidthMm: 0, drillMm: 0 });
  }
  rule("All", 4, 0.0254);
  rule("(InComponentClass('a''B'))", 3, 0.0762);
  rule("InComponentClass('U2')", 2, -2);
  rule("(InComponentClass('a''B')) And IsVia", 1, -2);
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(src, edit);
  const saved = new BoardEdit(edit.serialize());
  // 同尺寸焊盘分别命中器件类、全板和手动零，必须在复用焊盘栈之前完成求值。
  assert.deepEqual(saved.rows("pad_geometry").filter(r => r.layer_scope === "Solder_Top")
    .map(r => Number(r.width_mm)).sort((a,b) => a-b), [1016000,1066800,1168400]);
});

test("top, shared inner and bottom pad corners survive stack reuse and mask expansion", () => {
  for (const binary of [false, true]) {
    const src = emptyAltiumBoard();
    src.copperCount = 4;
    // 同一尺寸、同一顶层形状。只有第二个焊盘的底面另有圆角，第三个单独改变内层。
    for (const [i, slot] of [-1, 31, 1].entries()) {
      if (binary) {
        const body = Buffer.alloc(103);
        body[0] = 74;
        body[62] = 1;
        body.fill(1, 49, 52);
        body.writeInt32LE(i * 1000000, 13);
        for (const at of [21, 29, 37]) {
          body.writeInt32LE(300000, at);
          body.writeInt32LE(600000, at + 4);
        }
        body.writeInt32LE(100000, 45);
        body.writeInt32LE(20000, 90);
        body[102] = 2;
        const ext = Buffer.alloc(596);
        // 百分比槽有残值也不能将普通 ROUND 转为圆角矩形。
        ext.fill(1, 532, 564);
        ext.fill(50, 564);
        ext[532] = 9;
        if (slot > 0) { ext[532 + slot] = 9; ext[564 + slot] = 20; }
        const head = Buffer.alloc(21), size = Buffer.alloc(4);
        head[0] = 2;
        head.writeUInt32LE(body.length, 17);
        size.writeUInt32LE(ext.length);
        parseAltiumPads(Buffer.concat([head, body, size, ext]), [], src.pads, null);
      } else {
        const props = new Map(Object.entries({
          LAYER: "MULTILAYER", PADMODE: "1", X: i * 100 + "mil", HOLESIZE: "10mil",
          TOPXSIZE: "30mil", TOPYSIZE: "60mil", MIDXSIZE: "30mil", MIDYSIZE: "60mil",
          BOTXSIZE: "30mil", BOTYSIZE: "60mil", TOPSHAPE: "ROUNDEDRECTANGLE",
          TOPLAYERCRPCT: "50", MIDSHAPE: slot === 1 ? "ROUNDEDRECTANGLE" : "ROUND",
          BOTSHAPE: slot === 31 ? "ROUNDEDRECTANGLE" : "ROUND",
          MID1LAYERCRPCT: "20", BOTTOMLAYERCRPCT: "20", CSE: "2mil", CSEV: "2",
        }));
        assert.ok(commitAsciiPad(props, [], src.pads, { maxMidIdx: 0, hasBottom: false }));
      }
    }
    const edit = new BoardEdit(buildEmptyHqpcbx(4));
    pushAltiumToBoard(src, edit);
    const saved = new BoardEdit(edit.serialize());
    const geometry = saved.rows("pad_geometry");
    const shapes = (scope: string) => geometry.filter(g => g.layer_scope === scope)
      .map(g => [g.shape_class, Number(g.corner_radius_mm || 0)]);
    // 内层和底层的选择互不影响，阻焊只扩展同侧实际轮廓。
    assert.deepEqual(shapes("Begin"), Array(3).fill(["roundrect", 190500]));
    for (const scope of ["Inner_1", "Inner_2"])
      assert.deepEqual(shapes(scope), [["oval", 0], ["oval", 0], ["roundrect", 76200]]);
    assert.deepEqual(shapes("End"), [["oval", 0], ["roundrect", 76200], ["oval", 0]]);
    assert.deepEqual(shapes("Solder_Bottom"), [["oval", 0], ["roundrect", 127000], ["oval", 0]]);
  }
});

test("rectangular silk paths stay regions and only explicit Fill flashes", () => {
  const src = emptyAltiumBoard();
  // 同样的矩形，一条是路径，一条是 Fill。重命名后正式类型依然有效。
  const pts = [[1, 1], [3, 1], [3, 2], [1, 2]].map(([x, y]) => ({
    xMm: x!, yMm: y!, isArc: false, cxMm: 0, cyMm: 0, clockwise: false, radiusMm: 0,
  }));
  src.regions.push({name: "rectangle", altiumLayer: 34, pts, holes: [], polyIndex: -1, kind: 0,
    boardCutout: false, netName: "", keepout: false});
  src.fills.push({altiumLayer: 34, x1Mm: 5, y1Mm: 1, x2Mm: 7, y2Mm: 2,
    angleDeg: 0, netName: "", keepout: false});
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(src, edit);
  const saved = new BoardEdit(edit.serialize());
  const areas = saved.rows("area_figure").filter(r => r.layer_id === "1005");
  assert.deepEqual(areas.map(r => r.source_shape_type), ["3", "1"]);
  for (const a of areas) a.figure_name = "same";
  const project = {path:"", kind:"hqpcbx", rows:(name:string)=>saved.rows(name),
    tableNames:()=>[], stepBlob:()=>null};
  const {files} = projectToGerberFiles(project, {vendor:"altium"});
  const silk = String(files.find(f => f.name === "SilkBottom.GBO")!.data);
  assert.equal(silk.match(/G36[*]/g)?.length, 1);
  assert.equal(silk.match(/D03[*]/g)?.length, 1);
});

test("explicit zero copper and drill keep mask expansion but add no copper or holes", () => {
  for (const source of ["binary", "ascii"]) {
    const src = emptyAltiumBoard();
    if (source === "ascii") {
      const props = new Map(Object.entries({
        LAYER: "MULTILAYER", XSIZE: "0mil", YSIZE: "+0.000mm", HOLESIZE: "0",
        CSEV: "2", CSE: "4mil", SHAPE: "ROUND",
      }));
      assert.ok(commitAsciiPad(props, [], src.pads, {maxMidIdx: 0, hasBottom: false}));
    } else {
      // Pads6 显式零轴和零孔，手动外扩为 40000 AU。
      const body = Buffer.alloc(103);
      body[0] = 74;
      body.fill(1, 49, 52);
      body.writeInt32LE(40000, 90);
      body[102] = 2;
      const header = Buffer.alloc(21);
      header[0] = 2;
      header.writeUInt32LE(body.length, 17);
      parseAltiumPads(Buffer.concat([header, body, Buffer.alloc(4)]), [], src.pads, null);
    }
    const pad = src.pads[0]!;
    assert.deepEqual([pad.sizeXMm, pad.sizeYMm, pad.drillMm], [0, 0, 0]);
    const edit = new BoardEdit(buildEmptyHqpcbx(2));
    pushAltiumToBoard(src, edit);
    const saved = new BoardEdit(edit.serialize());
    assert.equal(saved.rows("drill_geometry").length, 0);
    // 每面均按 2 × 4 mil 开窗。回读后不允许额外的铜层或锡膏图形。
    const rows = saved.rows("pad_geometry");
    assert.deepEqual(rows.map(r => r.layer_scope).sort(), ["Solder_Bottom", "Solder_Top"]);
    assert.deepEqual(rows.map(r => Number(r.width_mm)), [203200, 203200]);
  }
});

test("missing or invalid dimensions cannot turn into an explicit zero pad", () => {
  const base = {LAYER: "MULTILAYER", XSIZE: "0mil", YSIZE: "0mil", CSEV: "2", CSE: "5mil"};
  for (const patch of [{XSIZE: ""}, {YSIZE: "?"}, {XSIZE: "0inchx"}, {HOLESIZE: "-1mil"},
      {XSIZE: "0.000001mil"}, {TOPXSIZE: "-5mil"}, {LAYER: "MECHANICAL16"}]) {
    const fields = new Map(Object.entries({...base, ...patch}));
    if (!fields.get("XSIZE")) fields.delete("XSIZE");
    assert.equal(commitAsciiPad(fields, [], [], {maxMidIdx: 0, hasBottom: false}), false);
  }
});

test("ASCII split mask fields keep explicit zero when top expansion has no cached value", () => {
  function pad(cse: string, manual: string | undefined, layers: string[]) {
    const props = new Map([["LAYER","TOP"],["XSIZE","40mil"],["YSIZE","40mil"],
      ["CSEV","2"],["CSE",cse],["CUSE","TRUE"],["CSB","3mil"]]);
    if (manual !== undefined) props.set("SOLDERMASKEXPANSION_MANUAL", manual);
    layers.forEach((layer,i) => props.set(`SPM${i}.LAYER`,layer));
    const pads: AltiumPad[] = [];
    assert.ok(commitAsciiPad(props, [], pads, {maxMidIdx:0, hasBottom:false}));
    return pads[0]!;
  }
  // 不从另一面的独立开窗或锡膏层读取顶面尺寸。
  const split = ["TOPPASTE","BOTTOMSOLDER"];
  const reserved = "-99998.9999mil";
  const opened = pad(reserved,"0mil",split);
  assert.equal(opened.solderExpMm,0);
  assert.equal(opened.solderFromRule,false);
  assert.equal(opened.solderExpBotMm,0.0762);
  // 普通缩窗、非零缓存、独立顶层和没有声明零值的情况保持各自语义。
  assert.equal(pad("-2mil","0mil",split).solderExpMm,-0.0508);
  assert.equal(pad("4mil","0mil",split).solderExpMm,0.1016);
  assert.equal(pad(reserved,"3mil",split).solderExpMm,0.0762);
  assert.equal(pad(reserved,"0mil",["TOPPASTE","topsolder"]).solderExpMm,pad(reserved,"0mil",[]).solderExpMm);
  for (const value of [undefined,"","invalid"]) assert.ok(pad(reserved,value,split).solderExpMm < 0);
});

test("pad tenting is per face for both formats and survives project reload", () => {
  for (const binary of [true, false]) {
    const src = emptyAltiumBoard();
    for (const flags of [0, 1, 2, 3]) {
      if (binary) {
        const body = Buffer.alloc(103);
        body[0] = 74;
        body[1] = flags << 5;
        body.writeInt32LE(flags * 1000000, 13);
        for (let i = 21; i <= 41; i += 4) body.writeInt32LE(350000, i);
        body.writeInt32LE(100000, 45);
        body.fill(1, 49, 52);
        body[60] = 1;
        body.writeInt32LE(30000, 90);
        body[102] = 2;
        const head = Buffer.alloc(21);
        head[0] = 2;
        head.writeUInt32LE(body.length, 17);
        parseAltiumPads(Buffer.concat([head, body, Buffer.alloc(4)]), [], src.pads, null);
      } else {
        const props = new Map(Object.entries({
          LAYER: "MULTILAYER", X: flags * 100 + "mil", Y: "0mil",
          XSIZE: "35mil", YSIZE: "35mil", HOLESIZE: "10mil", PLATED: "TRUE",
          CSEV: "2", CSE: "3mil", SHAPE: "ROUND", TENTING: "TRUE",
        }));
        // 分面键优先，显式 FALSE 覆盖总开关。无分面键时两面均盖油。
        if (flags === 0) props.set("TENTINGTOP", "FALSE");
        if (flags === 1) props.set("TENTINGTOP", "TRUE");
        if (flags === 2) props.set("TENTINGBOTTOM", "TRUE");
        assert.ok(commitAsciiPad(props, [], src.pads, {maxMidIdx: 0, hasBottom: true}));
      }
      const pad = src.pads[flags]!;
      assert.deepEqual([pad.tentSolderTop, pad.tentSolderBot], [!!(flags & 1), !!(flags & 2)]);
    }
    const edit = new BoardEdit(buildEmptyHqpcbx(2));
    pushAltiumToBoard(src, edit);
    const saved = new BoardEdit(edit.serialize());
    const cells = saved.rows("pad_geometry");
    // 四种组合必须分栈，顶、底各有两个有效开窗。
    assert.equal(saved.rows("padstack_def").length, 4);
    for (const scope of ["Solder_Top", "Solder_Bottom"]) {
      assert.equal(cells.filter(r => r.layer_scope === scope).length, 2);
    }
  }
});

test("a zero pad axis suppresses copper and retains the signed mask opening and drill", () => {
  for (const binary of [true, false]) {
    const src = emptyAltiumBoard();
    if (binary) {
      const body = Buffer.alloc(103);
      body[0] = 74;
      for (const off of [25, 33, 41]) body.writeInt32LE(1300000, off);
      body.writeInt32LE(600000, 45);
      body.fill(1, 49, 52);
      body.writeInt32LE(40000, 90);
      body[102] = 2;
      const header = Buffer.alloc(21);
      header[0] = 2;
      header.writeUInt32LE(body.length, 17);
      parseAltiumPads(Buffer.concat([header,body,Buffer.alloc(4)]), [], src.pads, null);
    } else {
      assert.ok(commitAsciiPad(new Map(Object.entries({
        LAYER: "MULTILAYER", SHAPE: "ROUND", PLATED: "FALSE", XSIZE: "0mil", YSIZE: "130mil",
        CSEV: "2", CSE: "4mil", HOLESIZE: "60mil", X: "0mil", Y: "0mil",
      })), [], src.pads, {maxMidIdx: 0, hasBottom: false}));
    }
    // 铜面无宽度，但两侧外扩 4 mil 后应生成 8 × 138 mil 的长圆窗。
    const edit = new BoardEdit(buildEmptyHqpcbx(2));
    pushAltiumToBoard(src, edit);
    const saved = new BoardEdit(edit.serialize());
    assert.equal(saved.rows("drill_geometry").length, 1);
    const rows = saved.rows("pad_geometry");
    assert.deepEqual(rows.map(r => r.layer_scope).sort(), ["Solder_Bottom","Solder_Top"]);
    for (const r of rows) {
      assert.equal(r.shape_class, "oval");
      assert.equal(Number(r.width_mm), 203200);
      assert.equal(Number(r.height_mm), 3505200);
    }
  }
});

test("rectangular Fill uses its integer AU centre relative to the sheet, without resizing", () => {
  const origin = { xAu: 14000001, yAu: 33000009, xMm: 35.56, yMm: 83.82002, gridNm: 254 };
  const make = (angleDeg: number, keepout = false) => ({
    ...altiumFillBounds(auToMmRaw(49725251 + origin.xAu), auToMmRaw(11575250 + origin.yAu),
      auToMmRaw(50104750 + origin.xAu), auToMmRaw(12225250 + origin.yAu), angleDeg),
    angleDeg, keepout, altiumLayer: 35, netName: "",
  });
  const fill = make(180), rotated = make(45), blocked = make(0, true);
  const width = fill.x2Mm - fill.x1Mm;
  alignAltiumFillCenters([fill, rotated, blocked], origin);
  assert.ok(Math.abs((fill.y1Mm + fill.y2Mm) / 2 - origin.yMm - 30.226508) < 1e-9);
  assert.ok(Math.abs((fill.x1Mm + fill.x2Mm) / 2 - origin.xMm - 126.7841) < 1e-9);
  assert.ok(Math.abs(fill.x2Mm - fill.x1Mm - width) < 1e-9);
  assert.deepEqual(rotated, make(45));
  assert.deepEqual(blocked, make(0, true));
  const metric = make(90);
  alignAltiumFillCenters([metric], { ...origin, gridNm: 0 });
  assert.deepEqual(metric, make(90));
});

test("Pads6 reads independent manual paste bits only when present", () => {
  for (const [length, mode, flags, top, bottom] of [
    [185,2,0,false,false], [186,1,0x17,false,false], [186,2,3,false,false],
    [186,2,0x0b,true,false], [186,2,0x13,false,true], [202,2,0x1b,true,true],
  ] as const) {
    // 偏移 185 恰在短记录之外，规则模式下的保留位也不能当手动许可。
    const body = Buffer.alloc(length);
    body[0] = 74;
    body[49] = 1;
    body.writeInt32LE(400000, 21);
    body.writeInt32LE(400000, 25);
    body.writeInt32LE(200000, 45);
    body[101] = mode;
    if (length > 185) body[185] = flags;
    const header = Buffer.alloc(21);
    header[0] = 2;
    header.writeUInt32LE(length, 17);
    const pads: AltiumPad[] = [];
    parseAltiumPads(Buffer.concat([header, body, Buffer.alloc(4)]), [], pads, null);
    assert.deepEqual([!!pads[0]!.thPasteTop, !!pads[0]!.thPasteBot], [top, bottom]);
  }
});

test("through-hole paste follows rule or manual side flags before stack reuse and survives export", () => {
  const src = emptyAltiumBoard();
  const rule = {name:"", kind:"", style:"", scope1:"", scope2:"", priority:0,
    scopeAll:false, enabled:true, gapMm:0, widthMm:0, minWidthMm:0, maxWidthMm:0, drillMm:0};
  assert.ok(fillAltiumRuleFromProps(new Map(Object.entries({
    RULEKIND:"PasteMaskExpansion", SCOPE1EXPRESSION:"All", EXPANSION:"0mil",
    THPADUSETOPPASTE:"TRUE", THPADUSEBOTTOMPASTE:"TRUE",
  })), rule));
  src.rules.push(rule);
  // 相同尺寸、不同分面许可不得共用栈。收缩耗尽时即使声明开窗也无几何。
  for (const [i, sides] of ["rule", "top", "bottom", "none", "shrink", "direct"].entries()) {
    const direct = sides === "direct";
    const props = new Map(Object.entries({
      LAYER:direct ? "TOPPASTE" : "MULTILAYER", X:100*i+"mil", Y:"50mil",
      XSIZE:"40mil", YSIZE:"40mil", HOLESIZE:direct ? "0mil" : "20mil", PLATED:"TRUE",
      SOLDERMASKEXPANSIONFROMHOLEEDGE:"TRUE", CSEV:"2",
      PASTEMASKEXPANSIONMODE:sides === "rule" ? "Rule" : "Manual",
      CPE:direct || sides === "shrink" ? "-30mil" : "0mil",
      THPADTOPPASTEMASKENABLED:String(sides === "top" || sides === "shrink"),
      THPADBOTPASTEMASKENABLED:String(sides === "bottom"),
    }));
    assert.ok(commitAsciiPad(props, [], src.pads, {maxMidIdx:0, hasBottom:false}));
  }
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(src, edit);
  const saved = new BoardEdit(edit.serialize());
  const project = {path:"", kind:"hqpcbx", rows:(name:string)=>saved.rows(name),
    tableNames:()=>[], stepBlob:()=>null};
  const {files} = projectToGerberFiles(project, {vendor:"altium"});
  for (const [side, n] of [["Top",3],["Bottom",2]] as const) {
    // 分别断言持久化几何与最终 D03，覆盖导入后又按孔径过滤的回退。
    const pads = saved.rows("pad_geometry").filter(r => r.layer_scope === "Paste_" + side);
    assert.deepEqual(pads.map(r => Number(r.width_mm)), Array(n).fill(1016000));
    const film = String(files.find(f => f.name === "Pastemask_" + side + ".GBR")!.data);
    assert.equal(film.match(/D03[*]/g)?.length, n);
  }
});

test("a free process cutout is not positive artwork, copper cutout mask remains independent", () => {
  const src = emptyAltiumBoard();
  const pts = [[0,0],[3,0],[3,3],[0,3]].map(([x,y]) => ({
    xMm:x!, yMm:y!, isArc:false, cxMm:0, cyMm:0, radiusMm:0, clockwise:false,
  }));
  for (const altiumLayer of [35,36,37,38,32]) {
    src.regions.push({name:"", netName:"", kind:1, altiumLayer, compIndex:-1, polyIndex:-1,
      boardCutout:false, keepout:false, pts, holes:[], solderMaskExpMode:2, solderMaskExpMm:-0.1,
      pasteMaskExpMode:2, pasteMaskExpMm:0});
  }
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(src, edit);
  const saved = new BoardEdit(edit.serialize());
  // 铜层约束仍应落在禁铺层，独立阻焊仅落在底面。无正铜或钢网几何。
  const areas = saved.rows("area_figure").map(r => [r.figure_name, Number(r.layer_id)]);
  assert.deepEqual(areas, [["altium_polygon_cutout_4", 5000], ["altium_region_mask_4_0", 1001]]);
});

test("zero drill uses zero for a multilayer hole-edge opening and keeps a custom SMD outline", () => {
  const src = emptyAltiumBoard();
  for (const layer of ["MULTILAYER", "BOTTOM"]) {
    assert.ok(commitAsciiPad(new Map(Object.entries({
      LAYER:layer, X:"0mil", Y:"0mil", XSIZE:"40mil", YSIZE:"40mil", HOLESIZE:"0mil",
      CSEV:"2", CSE:"10mil", SOLDERMASKEXPANSIONFROMHOLEEDGE:"TRUE",
    })), [], src.pads, {maxMidIdx:0,hasBottom:true}));
  }
  const pts = [[0,0],[2,0],[0,1]].map(([x,y])=>({xMm:x!, yMm:y!, isArc:false,
    cxMm:0, cyMm:0, radiusMm:0, clockwise:false}));
  src.regions.push({name:"", netName:"", kind:0, altiumLayer:32, padIndex:1,
    polyIndex:-1, boardCutout:false, keepout:false, pts, holes:[]});
  // ASCII 附属区域声明没有独立阻焊，使用父盘。显式手动、无所属或异面不得改变。
  // 模拟 ASCII 扫描结束后的前向引用解析，断言父盘属性补齐发生在写栈前。
  const region = src.regions[0]!;
  region.solderMaskExpMode = 0;
  const controls = [{...region, solderMaskExpMode:2}, {...region, padIndex:undefined}, {...region, altiumLayer:1}];
  resolveAsciiRegionCompFromPads([region, ...controls], src.pads);
  assert.equal(region.solderMaskExpMode, undefined);
  assert.deepEqual(controls.map(r => r.solderMaskExpMode), [2,0,0]);
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(src, edit);
  const saved = new BoardEdit(edit.serialize());
  // 多层焊盘的开窗直径为两倍外扩，贴片的 PADINDEX 轮廓取代基础闪孔。
  const mask = saved.rows("pad_geometry").filter(r => r.layer_scope?.startsWith("Solder_"));
  assert.deepEqual(mask.map(r => Number(r.width_mm)), [508000,508000]);
  assert.equal(saved.rows("area_figure").filter(r => r.layer_id === "1001").length, 1);
});

test("outer tracks and arcs independently open solder and paste with signed expansions", () => {
  const src = emptyAltiumBoard();
  // 输入先经过 ASCII 延迟分层，才能验证流转到物理层时没有丢失钢网字段。
  const tracks: AsciiTrackRaw[] = [];
  for (const layer of ["TOP","MID1"]) {
    for (const gap of ["0mil","-5mil"]) {
      assert.ok(commitAsciiTrack(new Map(Object.entries({
        LAYER:layer, X1:"0mil", Y1:"0mil", X2:"100mil", Y2:"0mil", WIDTH:"10mil",
        SOLDERMASKEXPANSIONMODE:"None", PASTEMASKEXPANSIONMODE:"Manual",
        PASTEMASKEXPANSION_MANUAL:gap,
      })), [], tracks, {maxMidIdx:1,hasBottom:true}));
    }
  }
  src.copperCount = 4;
  flushAsciiTracks(tracks, 4, src.segs, src.lines);
  assert.ok(commitAsciiArc(new Map(Object.entries({
    LAYER:"BOTTOM", X:"0mil", Y:"0mil", RADIUS:"50mil", WIDTH:"10mil",
    STARTANGLE:"0", ENDANGLE:"180", SOLDERMASKEXPANSIONMODE:"Manual",
    SOLDERMASKEXPANSION_MANUAL:"1mil", PASTEMASKEXPANSIONMODE:"Rule",
  })), [], src.arcs));
  src.rules.push({name:"paste", kind:"PasteMaskExpansion", style:"", scope1:"All", scope2:"All",
    priority:1, gapMm:-0.0254, scopeAll:true, enabled:true, widthMm:0, minWidthMm:0, maxWidthMm:0, drillMm:0});
  const edit = new BoardEdit(buildEmptyHqpcbx(4));
  pushAltiumToBoard(src, edit);
  const saved = new BoardEdit(edit.serialize());
  // 顶层仅直线，底面弧线的两种工艺使用不同外扩，内层及零宽不生成开窗。
  const paths = saved.rows("graphic_path").filter(r=>[1000,1001,1002,1003].includes(Number(r.layer_id)));
  assert.deepEqual(paths.map(r=>[Number(r.layer_id), Number(r.line_width_mm)]).sort(),
    [[1001,304800],[1002,254000],[1003,203200]]);
});
