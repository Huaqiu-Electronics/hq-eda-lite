import assert from "node:assert/strict";
import test from "node:test";
import { BoardEdit } from "../src/board/boardEdit";
import { buildEmptyHqpcbx } from "../src/kicad/skeleton";
import { emptyAltiumBoard, type AltiumRegion } from "../src/altium/types";
import { buildNetMaps, emptyStats } from "../src/altium/write/context";
import { writeCopper } from "../src/altium/write/copper";

// 使用正式 BoardEdit 表和序列化回读，检查导入后几何关系与填充状态的一致性。
function square(x: number, size: number) {
  return [[x, 0], [x + size, 0], [x + size, size], [x, size]].map(([xMm, yMm]) => ({
    xMm: xMm!, yMm: yMm!, isArc: false, cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false,
  }));
}

// 三层叠构中的第二层为分割平面，首尾均为普通信号层。
function write(layer: number, islands: AltiumRegion[]) {
  const src = emptyAltiumBoard();
  src.stack.copper = [1, 39, 32].map((altiumIndex) => ({
    altiumIndex, name: String(altiumIndex), isPlane: altiumIndex === 39,
    hasCopper: true, copperMm: 0.035, hasDiel: false, dielMm: 0,
    dielMaterial: "", dielConst: 0, dielType: 0,
  }));
  src.polys.push({ name: "pour", netName: "GND", altiumLayer: layer,
    pts: square(0, 10), holes: [], islands });
  const edit = new BoardEdit(buildEmptyHqpcbx(3));
  writeCopper({ src, edit, board: edit, copper: 3, nets: buildNetMaps(src), stats: emptyStats(),
    compNodeByIndex: new Map(), compIdByIndex: new Map(), fontIdByKey: new Map() });
  return new BoardEdit(edit.serialize());
}

const island: AltiumRegion = {
  name: "", altiumLayer: 1, netName: "", polyIndex: 0, kind: 0,
  boardCutout: false, keepout: false, pts: square(1, 3), holes: [],
};

test("only a split plane can publish its boundary without cached islands", () => {
  const plane = write(39, []);
  assert.equal(plane.rows("copper_pour")[0]!.is_filled, "1");
  assert.deepEqual(plane.rows("copper_pour_geometry").map(g => [g.geom_role, g.fill_state]),
    [["BASE", "1"], ["ACTUAL", "2"]]);
  const empty = write(1, [{ ...island, pts: [] }, { ...island, netName: "OTHER" },
    { ...island, altiumLayer: 32 }]);
  assert.equal(empty.rows("copper_pour")[0]!.is_filled, "0");
  assert.deepEqual(empty.rows("copper_pour_geometry").map(g => [g.geom_role, g.fill_state]),
    [["BASE", "1"], ["ACTUAL", "0"]]);
});

test("one ACTUAL retains independent islands and their hole ownership", () => {
  const hole = square(2, 1).map(p => ({ ...p, yMm: p.yMm + 1 }));
  const edit = write(1, [{ ...island, holes: [hole] }, { ...island, netName: "GND", pts: square(6, 3) }]);
  const actual = edit.rows("copper_pour_geometry").filter(g => g.geom_role === "ACTUAL");
  assert.equal(actual.length, 1);
  const regions = edit.rows("copper_pour_region").filter(r => r.geometry_id === actual[0]!.id);
  const contours = edit.rows("copper_pour_contour");
  assert.deepEqual(regions.map(r => contours.filter(c => c.region_id === r.id).map(c => c.contour_type)),
    [["1", "2"], ["1"]]);
  assert.equal(edit.rows("copper_pour_segment").length, 16);
});

test("a collapsed line ring has no area while an arc and its chord enclose copper", () => {
  const [a, b] = square(1, 2);
  // 闭合点重复不能把两点往返误计为有效岛。
  const empty = write(1, [{ ...island, pts: [a!, b!, b!, a!] }]);
  assert.equal(empty.rows("copper_pour")[0]!.is_filled, "0");
  const actual = empty.rows("copper_pour_geometry").find(g => g.geom_role === "ACTUAL");
  assert.equal(actual?.fill_state, "0");
  assert.ok(empty.rows("copper_pour_region").every(r => r.geometry_id !== actual?.id));
  // 半圆保留原生弧，细分闭合弦只为满足下游三顶点约束。
  const arc = { ...b!, isArc: true, cxMm: 2, cyMm: 0, radiusMm: 1 };
  const filled = write(1, [{ ...island, pts: [a!, arc], arcResolutionMm: 0.001 }]);
  assert.equal(filled.rows("copper_pour")[0]!.is_filled, "1");
  assert.equal(filled.rows("copper_pour_segment").filter(s => s.segment_type === "2").length, 1);
});
