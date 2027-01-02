import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { commitAsciiPad } from "../src/altium/asciiPrim";
import { auToMmTrack, auToMmFromOrigin } from "../src/altium/util";
import { LayerType } from "../src/altium/layers";
import { projectSuppressMid, suppressMidPads } from "../src/altium/plot";
import { emptyAltiumBoard, type AltiumRegion, type AltiumStackCu } from "../src/altium/types";
import { pushAltiumToBoard } from "../src/altium/write/push";
import { BoardEdit } from "../src/board/boardEdit";
import { buildEmptyHqpcbx } from "../src/kicad/skeleton";
import { MidLayerCopper } from "../src/export/midLayerCopper";
import { projectToGerberFiles } from "../src/export/toGerbv";
import type { ProjectTables } from "../orm";

// 输出组含多个输出器时，配置序号仅与本组内的 Gerber 任务绑定。
const task = [
  "[Document1]", "DocumentPath=sample.PcbDoc", "[OutputGroup1]",
  "OutputType2=Gerber", "OutputDocumentPath2=sample.PcbDoc",
  "Configuration2_Item1=|RECORD=GerberView|IncludeUnconnectedMidLayerPads=False|",
].join("\r\n");

test("only the bound document and unanimous explicit Gerber options enable pad suppression", () => {
  assert.equal(suppressMidPads(task, "SAMPLE.PcbDoc"), true);
  for (const other of ["", task.replace("False", "True"), task.replace("OutputType2", "OutputType1"),
    task.replace("OutputDocumentPath2=sample", "OutputDocumentPath2=other"),
    task.replace("DocumentPath=sample", "DocumentPath=other"),
    task.replace("GerberView", "Other"), task.replace("=Gerber\r", "=Gerber X2\r"),
    task + "\n" + task.replace("False", "True")]) {
    assert.equal(suppressMidPads(other, "sample.PcbDoc"), false);
  }
});

function board() {
  const src = emptyAltiumBoard();
  src.copperCount = 4;
  // 逻辑槽号与物理序号不同。上、下外层及负片层不得参加正片去盘。
  src.stack.copper = [1, 4, 41, 32].map(altiumIndex => ({
    altiumIndex, name: "slot" + altiumIndex, isPlane: altiumIndex === 41,
    netName: altiumIndex === 41 ? "(No Net)" : "",
  } as AltiumStackCu));
  return src;
}

// 走序列化回读，避免测试依赖内存中仍在的 AD 源对象。
function reopen(src: ReturnType<typeof board>) {
  const edit = new BoardEdit(buildEmptyHqpcbx(4));
  pushAltiumToBoard(src, edit);
  return new BoardEdit(edit.serialize());
}

test("binary and ASCII bind to the same fabrication settings, allowing an independent ASCII project", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "altium-plot-"));
  try {
    fs.writeFileSync(path.join(dir, "sample.PrjPcb"), task);
    const src = board();
    for (const suffix of ["", "_ASCII"]) {
      src.sourcePath = path.join(dir, "sample" + suffix + ".PcbDoc");
      fs.writeFileSync(src.sourcePath, suffix ? "|RECORD=Board" : "binary");
      const layers = reopen(src).rows("layer_stack");
      for (const field of ["pin_suppressed", "via_suppressed"]) {
        assert.deepEqual(layers.filter(row => +row[field] === 1).map(row => row.layer_name), ["slot4"]);
      }
    }
    // 同名后缀不足以证明这是原板的 ASCII 副本。
    fs.writeFileSync(src.sourcePath, "binary");
    assert.equal(projectSuppressMid(src.sourcePath), false);
    fs.writeFileSync(src.sourcePath, "|RECORD=Board");
    fs.writeFileSync(path.join(dir, "sample_ASCII.PrjPcb"), task.replaceAll("sample.", "sample_ASCII.").replace("False", "True"));
    assert.equal(projectSuppressMid(src.sourcePath), false);
  } finally { fs.rmSync(dir, { recursive: true }); }
});

test("through pins use physical outer faces while vias keep logical face slots", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "altium-physical-"));
  try {
    fs.writeFileSync(path.join(dir, "sample.PrjPcb"), task);
    const src = board();
    src.sourcePath = path.join(dir, "sample.PcbDoc");
    // 链首尾均为普通信号槽，顶底面是中间两个导体。槽名不参与判定。
    src.stack.copper = [3, 1, 32, 9].map((altiumIndex, n) => ({
      altiumIndex, name: "n" + n, isPlane: false, netName: "",
    } as AltiumStackCu));
    const layers = reopen(src).rows("layer_stack");
    assert.deepEqual(layers.filter(r => +r.pin_suppressed === 1).map(r => r.layer_name), ["n1", "n2"]);
    assert.ok(layers.every(r => +r.via_suppressed !== 1));
  } finally { fs.rmSync(dir, { recursive: true }); }
});

test("an undrilled inner pad requires contact with a plated barrel of the same net and span", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "altium-undrilled-"));
  try {
    fs.writeFileSync(path.join(dir, "sample.PrjPcb"), task);
    const src = board();
    src.sourcePath = path.join(dir, "sample.PcbDoc");
    // 首个内层导体对应 MID3。MID 缺铜不能覆盖各槽的独立尺寸。
    const props = new Map(Object.entries({ LAYER: "MULTILAYER", PADMODE: "2",
      TOPXSIZE: "40mil", TOPYSIZE: "40mil", BOTXSIZE: "0mil", BOTYSIZE: "0mil",
      MIDXSIZE: "0mil", MIDYSIZE: "0mil", MID3XSIZE: "40mil", MID3YSIZE: "40mil", HOLESIZE: "0mil" }));
    assert.ok(commitAsciiPad(props, [], src.pads, { maxMidIdx: 0, hasBottom: false }));
    src.nets.push({ index: 0, name: "SIG" }, { index: 1, name: "OTHER" });
    const pad = src.pads[0]!;
    pad.netName = "SIG";
    const film = () => {
      const project = reopen(src) as unknown as ProjectTables;
      const output = projectToGerberFiles(project, { vendor: "altium" });
      return String(output.files.find(f => f.name.endsWith(".G1"))?.data);
    };
    assert.doesNotMatch(film(), /D03\*/);
    const via = { xMm: pad.xMm, yMm: pad.yMm, drillMm: 0.2, sizeMm: 0.5,
      netName: "OTHER", startAltiumLayer: 1, endAltiumLayer: 32,
      tentTop: false, tentBot: false, solderExpMm: 0, solderFromRule: false };
    src.vias.push(via);
    assert.doesNotMatch(film(), /D03\*/);
    via.netName = "SIG";
    assert.match(film(), /D03\*/);
    via.startAltiumLayer = 41;
    assert.doesNotMatch(film(), /D03\*/);
  } finally { fs.rmSync(dir, { recursive: true }); }
});

test("2.5 inch coordinate words are signed and relative to the source origin", () => {
  for (const [au, word] of [[69015748, 690158], [130984252, 1309842], [16584646, 165847]] as const) {
    const mm = word * 0.000254;
    assert.equal(auToMmTrack(au, 254), mm);
    assert.equal(auToMmTrack(-au, 254), -mm);
    assert.equal(auToMmFromOrigin(au + 12503, 12503, 12, 254), mm + 12);
  }
});

test("component placement faces retain package geometry outside copper", () => {
  const src = board();
  const pts = rect(1, 12).map(e => ({ xMm: e.x1, yMm: e.y1, isArc: false, cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false }));
  for (const altiumLayer of [1, 32]) {
    src.bodies.push({
      altiumLayer, pts, name: "", compIndex: -1, heightMm: 2, modelId: "", modelName: "",
      standoffMm: 0, rotXDeg: 0, rotYDeg: 0, rotZDeg: 0, dzMm: 0, x2dMm: 0, y2dMm: 0, rot2dDeg: 0,
    });
  }
  const saved = reopen(src);
  const layers = saved.rows("area_figure").filter(r => +r.figure_type === 5).map(r => +r.layer_id);
  assert.deepEqual(layers, [LayerType.AssemblyTop, LayerType.AssemblyBottom]);
});

test("a drill does not turn a solder mask pad into an all-layer copper pad", () => {
  for (const layer of ["TOPSOLDER", "BOTTOMSOLDER"]) {
    const src = board();
    const props = new Map(Object.entries({ LAYER: layer, XSIZE: "40mil", YSIZE: "40mil", HOLESIZE: "20mil" }));
    assert.ok(commitAsciiPad(props, [], src.pads, { maxMidIdx: 0, hasBottom: false }));
    const pad = src.pads[0]!;
    assert.equal(pad.altiumLayer, layer === "TOPSOLDER" ? 37 : 38);
    assert.ok(pad.thruHole && pad.drillMm > 0);
    const layers = reopen(src).rows("pad_geometry").map(p => Number(p.layer_id));
    assert.ok(layers.length > 0 && layers.every(l => l >= LayerType.SoldermaskTop));
  }
});

function rect(a: number, b: number) {
  return [[a,a,b,a], [b,a,b,b], [b,b,a,b], [a,b,a,a]].map(([x1,y1,x2,y2]) => ({ st: 1, x1,y1,x2,y2 }));
}

test("the annulus can touch the hole boundary and another island can restore copper inside it", () => {
  const model = new MidLayerCopper();
  model.addIsland(1, "9", rect(-100,100), [rect(-20,20)]);
  // 盘心不移动到铜上时，盘边相切与隔开一单位必须得到不同结果。
  const pad = { x: 0, y: 0, w: 10, h: 10, shape: "circle", angle: 0 };
  assert.equal(model.connected(1,"9",pad),false);
  assert.equal(model.connected(1,"9",{ ...pad, x: 14 }),false);
  assert.equal(model.connected(1,"9",{ ...pad, x: 15 }),true);
  model.addIsland(1, "9", rect(-2,2), []);
  assert.equal(model.connected(1,"9",pad),true);
  assert.equal(model.connected(2,"9",pad),false);
  assert.equal(model.connected(1,"8",pad),false);
});

test("stroke contact uses the actual width, rotated corners and finite circular sweep", () => {
  const model = new MidLayerCopper();
  model.addRoute(1, "1", { st: 1, x1: -40, x2: 40, y1: 11, y2: 11 }, 2);
  const pad = { x: 0, y: 0, w: 20, h: 4, shape: "rect", angle: 0 };
  assert.equal(model.connected(1,"1",pad),false);
  assert.equal(model.connected(1,"1",{ ...pad, angle: 90 }),true);
  // 上半圆的整圆距离会把下半平面的焊盘也错误判连。
  model.addRoute(2, "1", { st: 2, cx: 0, cy: 0, rad: 30, x1: 30, y1: 0, x2: -30, y2: 0, cw: false }, 4);
  assert.equal(model.connected(2,"1",{ ...pad, y: 34 }),true);
  assert.equal(model.connected(2,"1",{ ...pad, y: -30 }),false);
});

test("negative plane clears follow the real board shape and never replace a split or named plane", () => {
  const src = board();
  const pts = rect(1, 12).map(e => ({ xMm: e.x1, yMm: e.y1, isArc: false, cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false }));
  src.regions.push({ boardOutline: true, boardCutout: true, pts, holes: [], altiumLayer: 74, kind: 0 } as AltiumRegion);
  const saved = reopen(src);
  const area = saved.rows("area_figure").find(a => +a.layer_id === 2)!;
  assert.ok(+area.is_filled && !area.raw_geom_json);
  // 图形改名后仍应输出开窗。负片判定不能读取文件名或图形名称。
  area.figure_name = "renamed";
  const output = projectToGerberFiles(saved as unknown as ProjectTables, { vendor: "altium" });
  assert.match(String(output.files.find(f => f.name.endsWith(".GP1"))?.data), /G36\*/);
  src.stack.copper[2]!.netName = "GND";
  assert.ok(!reopen(src).rows("area_figure").some(a => +a.layer_id === 2));
  src.stack.copper[2]!.netName = "(No Net)";
  src.polys.push({ name: "split", altiumLayer: 41, pts, netName: "", holes: [], islands: [] });
  assert.ok(!reopen(src).rows("area_figure").some(a => +a.layer_id === 2));
});

test("physical conductors follow reciprocal PREV links before TOP and NEXT links past BOTTOM", async () => {
  const { parseAltiumStack } = await import("../src/altium/stackScan");
  const properties = new Map<string, string>();
  // TOP 前还有一个信号层，BOTTOM 后还有一层信号与一层负片。
  const chain = [7, 1, 32, 2, 40];
  for (const [i, n] of chain.entries()) {
    properties.set("LAYER" + n + "NAME", "slot" + n);
    properties.set("LAYER" + n + "PREV", String(chain[i-1] ?? 0));
    properties.set("LAYER" + n + "NEXT", String(chain[i+1] ?? 0));
  }
  const stack = emptyAltiumBoard().stack;
  parseAltiumStack(properties, stack, null);
  assert.deepEqual(stack.copper.map(c => c.altiumIndex), chain);
  // 无法相互验证的前驱不能把另一条层链接入本板，环路不应重复发布导体。
  properties.set("LAYER7NEXT", "0");
  properties.set("LAYER40NEXT", "2");
  parseAltiumStack(properties, stack, null);
  assert.deepEqual(stack.copper.map(c => c.altiumIndex), chain.slice(1));
});

test("file roles follow logical TOP/BOTTOM without moving conductors or inspecting their names", async () => {
  const { buildCopperFileNameMap } = await import("../src/export/gerbvCommon");
  const src = board();
  src.stack.copper = [3, 1, 32, 7].map(altiumIndex => ({ altiumIndex, name: "signal" } as AltiumStackCu));
  const saved = reopen(src);
  // 重名层只能依照层功能和物理顺序编号。
  const output = buildCopperFileNameMap(saved as unknown as ProjectTables, ["0","1","2","3"], "altium");
  assert.deepEqual([...output.values()], ["CopperConductor2.G1", "CopperTop.GTL", "CopperBottom.GBL", "CopperConductor3.G2"]);
});

test("drilled stacks keep their first and last copper lands, respecting explicit removal", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "altium-ends-"));
  try {
    fs.writeFileSync(path.join(dir, "sample.PrjPcb"), task);
    // 实际内层顺序与 AD 逻辑编号相反。两内层均没有走线或铺铜。
    const plot = (top: number, bottom: number, plated: boolean, removeFirst = false) => {
      const src = board();
      src.sourcePath = path.join(dir, "sample.PcbDoc");
      src.stack.copper = [1, 7, 3, 32].map(altiumIndex => ({
        altiumIndex, name: "cu" + altiumIndex, isPlane: false, netName: "",
      } as AltiumStackCu));
      const props = new Map(Object.entries({
        LAYER: "MULTILAYER", PADMODE: "1", HOLESIZE: "16mil", PLATED: String(plated).toUpperCase(),
        TOPXSIZE: top + "mil", TOPYSIZE: top + "mil", MIDXSIZE: "40mil", MIDYSIZE: "40mil",
        BOTXSIZE: bottom + "mil", BOTYSIZE: bottom + "mil",
      }));
      assert.ok(commitAsciiPad(props, [], src.pads, { maxMidIdx: 0, hasBottom: false }));
      // 源位图以 AD 逻辑层编号寻址，物理首个内层 7 对应下标 6。
      if (removeFirst) {
        src.pads[0]!.removeUnusedPadShapes = true;
        src.pads[0]!.unusedMidRemoved = Array.from({length: 32}, (_, i) => i === 6);
      }
      const project = reopen(src) as unknown as ProjectTables;
      const {files} = projectToGerberFiles(project, { vendor: "altium", overrides: { altiumIncludeEmptyLayers: true } });
      // 两层都必须真的出片，避免把缺文件误当成没有闪光。
      return ["G1", "G2"].map(k => {
        const file = files.find(f => f.name.endsWith("." + k));
        assert.ok(file);
        return (String(file.data).match(/D03\*/g) ?? []).length;
      });
    };
    // 端盘只由铜盘栈决定，与孔是否金属化无关。
    for (const plated of [true, false]) {
      assert.deepEqual(plot(0, 40, plated), [1, 0]);
      assert.deepEqual(plot(40, 0, plated), [0, 1]);
      assert.deepEqual(plot(40, 40, plated), [0, 0]);
      assert.deepEqual(plot(0, 40, plated, true), [0, 0]);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
