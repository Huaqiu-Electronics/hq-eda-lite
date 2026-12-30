import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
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
