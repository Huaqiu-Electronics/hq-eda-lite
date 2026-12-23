import assert from "node:assert/strict";
import test from "node:test";
import { BoardEdit } from "../src/board/boardEdit";
import { buildEmptyHqpcbx } from "../src/kicad/skeleton";
import { emptyAltiumBoard } from "../src/altium/types";
import { pushAltiumToBoard } from "../src/altium/write/push";
import { projectToGerberFiles } from "../src/export/toGerbv";
import { loadProject } from "../orm";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

test("Altium circular paths retain source aperture and keepout independently of diameter", () => {
  const src = emptyAltiumBoard();
  // 同径、同笔宽、不同禁布标志。丝印点的笔宽超过直径仍应按记录中的半径描边。
  for (const [altiumLayer, widthMm, keepout] of [
    [1, 0.0254, false], [1, 0.0254, true], [33, 0.5, false],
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
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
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
