import assert from "node:assert/strict";
import test from "node:test";
import { LayerType, mapAltiumLayerId, mapKeepoutLayer } from "../src/altium/layers";
import { BoardEdit } from "../src/board/boardEdit";
import { buildEmptyHqpcbx } from "../src/kicad/skeleton";
import { AltiumFontType, emptyAltiumBoard } from "../src/altium/types";
import { emptyText } from "../src/altium/asciiText";
import { pushAltiumToBoard } from "../src/altium/write/push";
import { projectToGerberFiles } from "../src/export/toGerbv";
import { loadProject } from "../orm";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("零高丝印位号不落默认字形，保留小字、反白框、普通文字和其他层", () => {
  for (const altiumLayer of [33,34]) {
    const src = emptyAltiumBoard();
    const base = emptyText();
    base.fmt.fontType = AltiumFontType.TrueType;
    Object.assign(base, { isDesignator:true, altiumLayer, heightMm:0, text:"hidden", fontFamily:"Arial" });
    // 高度必须确实为零。独立的墨区和固定框仍有自己的几何信息。
    src.texts.push(base, {...base,text:"small",heightMm:0.01}, {...base,text:"caption",isDesignator:false},
      {...base,text:"frame",invertedRect:true,boxWidthMm:2,boxHeightMm:1},
      {...base,text:"ink",inkSize:{widthMm:1,heightMm:0.8}}, {...base,text:"copper",altiumLayer:1});
    const board = new BoardEdit(buildEmptyHqpcbx(2));
    pushAltiumToBoard(src,board);
    const labels = board.rows("graphic_label");
    assert.deepEqual(labels.map(t=>t.text),["small","caption","frame","ink","copper"]);
    assert.equal(Number(labels[0]!.font_size_mm),10000);
  }
});

test("explicit keepouts on overlay, paste and solder films remain constraints", () => {
  for (const layer of [33, 34, 35, 36, 37, 38]) {
    // 同一层的普通图元仍然走原制造层。
    assert.notEqual(mapAltiumLayerId(layer, 2), LayerType.Keepout1);
    assert.equal(mapKeepoutLayer(layer, 2), LayerType.Keepout1);
  }
  assert.equal(mapKeepoutLayer(57, 2), mapAltiumLayerId(57, 2));
});

test("Altium circular paths retain source aperture and keepout independently of diameter", () => {
  const src = emptyAltiumBoard();
  // 同径、同笔宽、不同禁布标志。丝印点的笔宽超过直径仍应按记录中的半径描边。
  for (const [altiumLayer, widthMm, keepout] of [
    [1, 0.0254, false], [1, 0.0254, true], [33, 0.5, false], [33, 0.5, true],
  ] as const) {
    src.arcs.push({
      altiumLayer, keepout, widthMm, netName: "", cxMm: 10 + src.arcs.length, cyMm: 20,
      radiusMm: 0.2, startDeg: 0, endDeg: 360, fullCircle: true,
    });
  }
  const board = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(src, board);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ad-circle-"));
  try {
    const file = path.join(dir, "circles.hqpcbx");
    fs.writeFileSync(file, board.serialize());
    const proj = loadProject(file);
    // 检查保留的小线宽导体，确保同尺寸禁布边没有进入暗绘制路径。
    const paths = proj.rows("graphic_path").filter(p => p.usage_raw === "altium_arc");
    assert.deepEqual(paths.map(p => Number(p.line_width_mm)), [25400, 500000]);
    const { files } = projectToGerberFiles(proj, {vendor:"altium"});
    const read = (name: string) => files.find(f => f.name === name)?.data.toString() ?? "";
    // Gerber 输出使用六位毫米坐标。圆弧的 I 为起点到圆心的相对距离。
    assert.match(read("CopperTop.GTL"), /%ADD\d+C,0\.025400\*/);
    const silk = read("SilkTop.GTO");
    assert.match(silk, /%ADD\d+C,0\.500000\*/);
    assert.match(silk, /I-0*200000J/);
    assert.doesNotMatch(silk, /X0*13200000Y/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Tracks6 and ASCII keep overlay constraints independent of their layer", async () => {
  const { parseTracks } = await import("../src/altium/scan.js");
  const { commitAsciiTrack, flushAsciiTracks } = await import("../src/altium/asciiPrim.js");
  const tracks: Parameters<typeof flushAsciiTracks>[0] = [];
  const bin = emptyAltiumBoard(), ascii = emptyAltiumBoard();
  for (const keepout of [false, true]) {
    // 两条 Tracks6 记录只有禁布字节不同。
    const data = Buffer.alloc(50);
    data[0] = 4;
    data.writeUInt32LE(45, 1);
    const body = data.subarray(5);
    body[0] = 33;
    body[2] = keepout ? 2 : 0;
    body.writeInt32LE(1000000, 21);
    body.writeInt32LE(50000, 29);
    parseTracks(data, [], 2, bin.segs, bin.lines, null);
    assert.ok(commitAsciiTrack(new Map([
      ["LAYER", "TOPOVERLAY"], ["KEEPOUT", keepout ? "TRUE" : "FALSE"],
      ["X1", "0mil"], ["Y1", "0mil"], ["X2", "100mil"], ["Y2", "0mil"], ["WIDTH", "5mil"],
    ]), [], tracks, { maxMidIdx: 0, hasBottom: false }));
  }
  flushAsciiTracks(tracks, 2, ascii.segs, ascii.lines, null);
  for (const src of [bin, ascii]) {
    assert.deepEqual(src.lines.map(line => [line.altiumLayer, line.keepout]), [[33, false], [33, true]]);
  }
});

test("overlay tracks use the same AU origin as conductor tracks", async () => {
  const { commitAsciiTrack, flushAsciiTracks } = await import("../src/altium/asciiPrim.js");
  // 通过 ASCII 字段入口读取 AU，避免绕过单位转换。
  const tracks: Parameters<typeof flushAsciiTracks>[0] = [];
  const src = emptyAltiumBoard();
  for (const layer of ["TOP", "TOPOVERLAY", "BOTTOMOVERLAY"]) {
    assert.ok(commitAsciiTrack(new Map([
      ["LAYER", layer], ["X1", "1000.025mil"], ["Y1", "999.975mil"],
      ["X2", "1000.05mil"], ["Y2", "1000.025mil"], ["WIDTH", "5mil"],
    ]), [], tracks, { maxMidIdx: 0, hasBottom: false }));
  }
  // 减去 1000 mil 后，250 AU 按双精度毫米换算略低于 0.000635，D01 与 D03 一致。
  flushAsciiTracks(tracks, 2, src.segs, src.lines, null,
    {xAu: 10000000, yAu: 10000000, xMm: 25.4, yMm: 25.4});
  assert.equal(src.segs.length, 1);
  assert.equal(src.lines.length, 2);
  for (const line of [...src.segs, ...src.lines]) {
    assert.equal(line.x1Mm, 25.4 + 0.00063);
    assert.equal(line.y1Mm, 25.4 - 0.00063);
  }
});

test("overlay circles project the right endpoint and radius independently in AU", async () => {
  const { commitAsciiArc } = await import("../src/altium/asciiPrim.js");
  const { fillAltiumSheet, parseAltiumArcs } = await import("../src/altium/primScan.js");
  for (const binary of [false, true]) {
    const src = emptyAltiumBoard();
    fillAltiumSheet(new Map([["ORIGINX", "1000mil"], ["ORIGINY", "1000mil"]]), src.sheet);
    // X 和半径各比整格多 1 AU，分别投影会丢掉相加后应出现的 10 nm。
    if (binary) {
      const data = Buffer.alloc(50);
      data[0] = 1;
      data.writeUInt32LE(45, 1);
      const body = data.subarray(5);
      body[0] = 33;
      body.writeUInt16LE(0xffff, 3);
      body.writeInt32LE(10000001, 13);
      body.writeInt32LE(10000002, 17);
      body.writeInt32LE(100001, 21);
      body.writeDoubleLE(360, 33);
      body.writeInt32LE(50000, 41);
      parseAltiumArcs(data, [], src.arcs, null);
    } else {
      assert.ok(commitAsciiArc(new Map([
        ["LAYER", "BOTTOMOVERLAY"], ["LOCATION.X", "1000.0001mil"], ["Y", "1000.0002mil"],
        ["RADIUS", "10.0001mil"], ["WIDTH", "5mil"], ["STARTANGLE", "0"], ["ENDANGLE", "360"],
      ]), [], src.arcs));
    }
    const edit = new BoardEdit(buildEmptyHqpcbx(2));
    pushAltiumToBoard(src, edit);
    const saved = new BoardEdit(edit.serialize());
    // 检查正式包围盒、圆心和路径端点一致，避免只有 Gerber 正确。
    const circle = saved.rows("graphic_path").find(row => row.usage_raw === "altium_arc")!;
    const edge = saved.rows("graphic_path_segment").find(row => row.graphic_path_id === circle.id)!;
    assert.deepEqual([circle.origin_x_mm, circle.origin_y_mm, circle.width_mm, circle.height_mm],
      ["25146010", "25146010", "508000", "508000"]);
    assert.deepEqual([edge.cx_mm, edge.cy_mm, edge.radius_mm, edge.x1_mm, edge.y1_mm, edge.x2_mm],
      ["25400010", "25400010", "254000", "25654010", "25400010", "25146010"]);
  }
});

test("overlay open arcs store independent XY and IJ across zero degrees", async () => {
  const { commitAsciiArc } = await import("../src/altium/asciiPrim.js");
  const { fillAltiumSheet, parseAltiumArcs } = await import("../src/altium/primScan.js");
  for (const binary of [false, true]) {
    const src = emptyAltiumBoard();
    fillAltiumSheet(new Map([["ORIGINX", "1000mil"], ["ORIGINY", "1000mil"]]), src.sheet);
    // 两种入口均需保存源 AU。弧跨零度，向量在两端的 Y 分量符号相反。
    if (binary) {
      const data = Buffer.alloc(50);
      data[0] = 1;
      data.writeUInt32LE(45, 1);
      const body = data.subarray(5);
      body[0] = 33;
      body.writeUInt16LE(0xffff, 3);
      body.writeInt32LE(10000001, 13);
      body.writeInt32LE(10000001, 17);
      body.writeInt32LE(100001, 21);
      body.writeDoubleLE(315, 25);
      body.writeDoubleLE(45, 33);
      body.writeInt32LE(50000, 41);
      parseAltiumArcs(data, [], src.arcs, null);
    } else {
      assert.ok(commitAsciiArc(new Map([
        ["LAYER", "BOTTOMOVERLAY"], ["LOCATION.X", "1000.0001mil"], ["Y", "1000.0001mil"],
        ["RADIUS", "10.0001mil"], ["WIDTH", "5mil"], ["STARTANGLE", "315"], ["ENDANGLE", "45"],
      ]), [], src.arcs));
    }
    const edit = new BoardEdit(buildEmptyHqpcbx(2));
    pushAltiumToBoard(src, edit);
    const saved = new BoardEdit(edit.serialize());
    // 圆心由投影后的起点与偏移恢复。单独投影源圆心会得到不同的 Y 坐标。
    const arc = saved.rows("graphic_path").find(row => row.usage_raw === "altium_arc")!;
    const seg = saved.rows("graphic_path_segment").find(row => row.graphic_path_id === arc.id)!;
    assert.equal(arc.source_shape_type, "3");
    assert.deepEqual([seg.x1_mm, seg.y1_mm, seg.x2_mm, seg.y2_mm, seg.cx_mm, seg.cy_mm, seg.clockwise],
      ["25579610", "25220400", "25579610", "25579610", "25400000", "25400010", "0"]);
  }
});

test("overlay tracks and arcs quantize the aperture once in source AU", async () => {
  const { commitAsciiArc, commitAsciiTrack } = await import("../src/altium/asciiPrim.js");
  const { parseAltiumArcs } = await import("../src/altium/primScan.js");
  // 两侧的近格值要分别保留。铜线、禁布和零线宽不走丝印光圈换算。
  for (const [layer, number, keepout, width, expected] of [
    ["TOPOVERLAY", 33, false, 59100, 0.15011],
    ["BOTTOMOVERLAY", 34, false, 59800, 0.15189],
    ["TOPOVERLAY", 33, false, 6538, 0.01661],
    ["TOP", 1, false, 59100, 0.1501],
    ["BOTTOMOVERLAY", 34, true, 59800, 0.1519],
    ["TOPOVERLAY", 33, false, 0, 0],
  ] as const) {
    const props = new Map([["LAYER", layer], ["WIDTH", (width / 10000) + "mil"],
      ["KEEPOUT", keepout ? "TRUE" : "FALSE"], ["RADIUS", "10mil"], ["ENDANGLE", "90"]]);
    const tracks: Parameters<typeof commitAsciiTrack>[2] = [];
    assert.ok(commitAsciiTrack(props, [], tracks, { maxMidIdx: 0, hasBottom: false }));
    assert.equal(tracks[0]!.widthMm, expected);
    const src = emptyAltiumBoard();
    assert.ok(commitAsciiArc(props, [], src.arcs));
    // Arcs6 的半径和线宽分属两个字段，线宽既不随原点变化也不应改变半径。
    const record = Buffer.alloc(50);
    record[0] = 1;
    record.writeUInt32LE(45, 1);
    const body = record.subarray(5);
    body[0] = number;
    body[2] = keepout ? 2 : 0;
    body.writeUInt16LE(0xffff, 3);
    body.writeInt32LE(100000, 21);
    body.writeDoubleLE(90, 33);
    body.writeInt32LE(width, 41);
    parseAltiumArcs(record, [], src.arcs, null);
    assert.deepEqual(src.arcs.map(arc => arc.widthMm), [expected, expected]);
    assert.deepEqual(src.arcs.map(arc => arc.radiusMm), [0.254, 0.254]);
  }
});

test("Altium linear dimensions write the measure line and centered value", () => {
  const src = emptyAltiumBoard();
  src.dims.push({
    kind: 1,
    altiumLayer: 72,
    ref0XMm: 10,
    ref0YMm: 20,
    ref1XMm: 40,
    ref1YMm: 20,
    textXMm: 25,
    textYMm: 22,
    heightMm: 1.524,
    lineWidthMm: 0.254,
    prefix: "",
    suffix: "",
    label: "30.00",
  });
  const board = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(src, board);
  const path = board.rows("graphic_path").find((row) => row.usage_raw === "altium_dim");
  assert.ok(path);
  assert.equal(path.layer_id, "7009");
  const seg = board.rows("graphic_path_segment").find((row) => row.graphic_path_id === path.id);
  assert.ok(seg);
  assert.equal(Number(seg.x1_mm), 10_000_000);
  assert.equal(Number(seg.x2_mm), 40_000_000);
  const label = board.rows("graphic_label").find((row) => row.text === "30.00");
  assert.ok(label);
  assert.equal(label.layer_id, "7009");
  assert.equal(label.text_align, "center");
  assert.equal(label.text_baseline, "middle");
  assert.equal(label.origin_type, "center");
});

test("explicit zero stroke width is stored and plotted as a zero aperture", async () => {
  const { commitAsciiTrack, flushAsciiTracks } = await import("../src/altium/asciiPrim.js");
  const tracks: Parameters<typeof flushAsciiTracks>[0] = [];
  const src = emptyAltiumBoard();
  assert.ok(commitAsciiTrack(new Map([
    ["LAYER", "TOPOVERLAY"], ["X1", "0mil"], ["Y1", "0mil"],
    ["X2", "1000mil"], ["Y2", "0mil"], ["WIDTH", "0mil"],
  ]), [], tracks, { maxMidIdx: 0, hasBottom: false }));
  assert.equal(tracks[0]!.widthMm, 0);
  flushAsciiTracks(tracks, 2, src.segs, src.lines, null, null);
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(src, edit);
  const saved = new BoardEdit(edit.serialize());
  const stroke = saved.rows("graphic_path").find(row => row.usage_raw === "altium")!;
  assert.equal(Number(stroke.line_width_mm), 0);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ad-zero-width-"));
  try {
    const file = path.join(dir, "zero.hqpcbx");
    fs.writeFileSync(file, saved.serialize());
    const silk = projectToGerberFiles(loadProject(file), { vendor: "altium" })
      .files.find(f => f.name === "SilkTop.GTO")?.data.toString() ?? "";
    assert.match(silk, /%ADD\d+C,0(?:\.0+)?\*%/);
    assert.match(silk, /D01\*/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("铜层的禁布直线、开弧及整圆只在禁布层显示，重开工程仍保留源笔宽", () => {
  const src = emptyAltiumBoard();
  // 顶面开弧、底面整圆和内层长线各保留一个，避免按形状或所在面漏掉约束。
  src.lines.push({ altiumLayer: 2, keepout: true, widthMm: 1.27,
    x1Mm: 3, y1Mm: 4, x2Mm: 5, y2Mm: 6 });
  for (const altiumLayer of [1, 32]) {
    const fullCircle = altiumLayer === 32;
    src.arcs.push({ altiumLayer, keepout: true, netName: "", widthMm: 0.0254,
      cxMm: 8, cyMm: 4, radiusMm: 2, startDeg: 0, endDeg: fullCircle ? 360 : 90, fullCircle });
  }
  const edit = new BoardEdit(buildEmptyHqpcbx(4));
  pushAltiumToBoard(src, edit);
  const saved = new BoardEdit(edit.serialize());
  const paths = saved.rows("graphic_path");
  assert.equal(paths.length, 3);
  // 禁布层可显示约束，所有铜层及板框都不得生成多余的正片。
  assert.ok(paths.every(p => Number(p.layer_id) === LayerType.Keepout1));
  assert.deepEqual(paths.map(p => Number(p.line_width_mm)), [1270000, 25400, 25400]);
  assert.equal(paths.filter(p => p.usage_raw === "altium_keepout_arc").length, 2);
  assert.equal(saved.rows("trace_path").length, 0);
});

test("MultiLayer 的禁布弧和线不进入板框，普通轮廓保留原层", () => {
  const src = emptyAltiumBoard();
  // 同一层和几何只改变禁布标志，避免根据直径或形状判断用途。
  for (const keepout of [true, false]) {
    src.arcs.push({ altiumLayer: 74, keepout, widthMm: 0.25, netName: "",
      cxMm: 5, cyMm: 4, radiusMm: 1, startDeg: 0, endDeg: 360, fullCircle: true });
    src.lines.push({ altiumLayer: 74, keepout, widthMm: 0.25,
      x1Mm: 3, y1Mm: 4, x2Mm: 5, y2Mm: 6 });
  }
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(src, edit);
  const paths = new BoardEdit(edit.serialize()).rows("graphic_path");
  // 5000 为禁布层，3000 为板框。两条路径均须写入工程，不能通过删除禁布弧规避。
  assert.deepEqual(paths.filter(p => p.usage_raw === "altium_keepout_arc").map(p => p.layer_id), ["5000"]);
  assert.deepEqual(paths.filter(p => p.usage_raw === "altium_arc").map(p => p.layer_id), ["3000"]);
  assert.deepEqual(paths.filter(p => p.usage_raw === "altium").map(p => p.layer_id), ["5000", "3000"]);
});

test("Altium 零宽整圆无论是否标记闭合都保留零光圈", t => {
  const src = emptyAltiumBoard();
  src.arcs.push({ altiumLayer: 33, keepout: false, widthMm: 0, netName: "",
    cxMm: 3, cyMm: 4, radiusMm: 0.15, startDeg: 0, endDeg: 360, fullCircle: true });
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(src, edit);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ad-zero-circle-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "circle.hqpcbx");
  fs.writeFileSync(file, edit.serialize());
  const project = loadProject(file);
  // 两种来源只在闭合标志上不同，零笔宽仍由正式图形行传递。
  const row = project.rows("graphic_path").find(p => p.usage_raw === "altium_arc")!;
  for (const closed of ["1", "0"]) {
    row.is_closed = closed;
    const silk = projectToGerberFiles(project, { vendor: "altium" })
      .files.find(f => f.name === "SilkTop.GTO")?.data.toString() ?? "";
    assert.match(silk, /%ADD\d+C,0(?:\.0+)?\*%/);
    // I 是从最右起笔点到圆心的负半径，六位毫米格式下 0.15 mm 对应 150000。
    assert.match(silk, /I-0*150000J0+D01\*/);
  }
});
