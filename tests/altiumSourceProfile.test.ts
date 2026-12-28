import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadProject } from "../orm";
import { convertAltiumPcbToHqpcbx } from "../src/altium/convert";
import { projectToAltiumProfileComparison, projectToGerberFiles } from "../src/export/toGerbv";
import assert from "node:assert/strict";
import test from "node:test";
import { emptyAltiumBoard } from "../src/altium/types";
import { boardOutlineFromProps, commitAsciiRegion } from "../src/altium/asciiRegion";
import { pushAltiumToBoard } from "../src/altium/write/push";
import { BoardEdit } from "../src/board/boardEdit";
import { buildEmptyHqpcbx } from "../src/kicad/skeleton";

test("Board VX and independent Region retain their roles regardless of order and size", () => {
  const props = new Map<string, string>();
  // 一段折线在源记录中没有圆心，不允许按长度和走向恢复成弧。
  const points = [[0,0], [20,0], [20,14], [19,17], [17,19], [14,20], [0,20]];
  points.forEach(([x, y], i) => {
    props.set("KIND" + i, "0");
    props.set("VX" + i, x + "mm");
    props.set("VY" + i, y + "mm");
  });
  const outer = boardOutlineFromProps(props)!;
  assert.equal(outer.boardOutline, true);
  const slot = { ...outer, name: "Region", boardOutline: false };
  for (const regions of [[slot, outer], [outer, slot]]) {
    const board = emptyAltiumBoard();
    board.regions.push(...regions);
    const edit = new BoardEdit(buildEmptyHqpcbx(2));
    pushAltiumToBoard(board, edit);
    const saved = new BoardEdit(edit.serialize());
    const areas = saved.rows("area_figure");
    // 相同包围盒也须各自生成一个正式图元，只有槽是填充。
    assert.deepEqual(areas.map(r => [r.figure_name, r.figure_type, r.is_filled]),
      regions.map(r => r === outer ? ["board_outline", "3", "0"] : ["board_cutout", "0", "1"]));
    const segments = saved.rows("area_figure_segment");
    assert.equal(segments.length, points.length * 2);
    assert.ok(segments.every(seg => seg.segment_type === "1"));
  }
});

test("a filled cutout on the keepout layer uses the source arc resolution", () => {
  const props = new Map(Object.entries({
    ISBOARDCUTOUT: "TRUE", KEEPOUT: "TRUE", LAYER: "KEEPOUT", KIND: "0",
    ISSHAPEBASED: "TRUE", MAINCONTOURVERTEXCOUNT: "4", ARCRESOLUTION: "0.5mil",
    KIND0: "1", VX0: "4mm", VY0: "2.6mm", CX0: "4mm", CY0: "2mm",
    R0: "0.6mm", SA0: "270", EA0: "90", VX1: "4mm", VY1: "1.4mm",
    VX2: "1mm", VY2: "1.4mm", VX3: "1mm", VY3: "2.6mm",
  }));
  const board = emptyAltiumBoard();
  assert.ok(commitAsciiRegion(props, [], board.regions, { maxMidIdx: 0, hasBottom: true }));
  assert.equal(board.regions[0]!.pts[1]!.sweepDeg, -180);
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(board, edit);
  const saved = new BoardEdit(edit.serialize());
  // 0.6 mm 半圆在 0.0127 mm 外切误差下包含 8 个切线交点和两个端点。
  assert.equal(saved.rows("area_figure")[0]!.figure_name, "board_cutout");
  assert.equal(saved.rows("area_figure_segment").length, 12);
});

test("reopen a padless board and compare a split ASCII Profile without altering fabrication files", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "profile-contract-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pcbPath = path.join(dir, "empty.PcbDoc");
  const hqpcbxPath = path.join(dir, "empty.hqpcbx");
  // 顶点表分散于多条 Board 记录。首笔绝对 X 为零，但相对于图纸原点不为零。
  const vertices = [[0, 10], [0, 400], [600, 400], [600, 10], [0, 10]];
  const source = ["|RECORD=Board|ORIGINX=300mil|ORIGINY=100mil",
    ...vertices.map(([x, y], i) => "|RECORD=Board|KIND" + i + "=0|VX" + i + "=" + x + "mil|VY" + i + "=" + y + "mil")
  ].join("\r\n");
  fs.writeFileSync(pcbPath, source);
  convertAltiumPcbToHqpcbx({ pcbPath, hqpcbxPath, overwrite: true });
  const project = loadProject(hqpcbxPath);
  const regular = projectToGerberFiles(project, { vendor: "auto" });
  const { manufacturing, comparison } = projectToAltiumProfileComparison(project, pcbPath);
  assert.deepEqual(manufacturing, regular);
  assert.equal(comparison.name, "BoardOutline.comparison.txt");
  assert.match(comparison.text, /^G04 COMPARISON ONLY - NOT FOR FABRICATION\*/);
  assert.match(comparison.text, /\nY-228600D02\*\nY762000D01\*/);
  assert.deepEqual(regular.files.map(f => f.name), ["BoardOutline.GKO"]);
  assert.match(regular.files[0].data.toString(), /G01X0+Y0*254000D02\*/);

  // 同一份已重开工程不能接收其他版本的原点或轮廓，哪怕只偏离一格 AU。
  fs.writeFileSync(pcbPath, source.replace("300mil", "300.0001mil"));
  assert.throws(() => projectToAltiumProfileComparison(project, pcbPath), /原点/);
  fs.writeFileSync(pcbPath, source.replace("600mil", "600.0001mil"));
  assert.throws(() => projectToAltiumProfileComparison(project, pcbPath), /顶点不符/);
});
