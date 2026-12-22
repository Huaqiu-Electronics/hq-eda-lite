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
