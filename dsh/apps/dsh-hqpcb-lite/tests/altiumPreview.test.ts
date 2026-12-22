import assert from "node:assert/strict";
import test from "node:test";
import { emptyAltiumBoard } from "../engine/src/altium/types";
import { recoverPolygonStrokes } from "../engine/src/altium/polygonStrokes";
import { BoardEdit } from "../engine/src/board/boardEdit";
import { buildEmptyHqpcbx } from "../engine/src/kicad/skeleton";
import { pushAltiumToBoard } from "../engine/src/altium/write/push";
import { projectToBoardItems, boardToCloud } from "../engine/src/scene/fromProject";
import { extrudeBoard3DFrom2D } from "../engine/pcbview/webview/board3dFrom2d.js";
import { stampTipLine } from "../engine/pcbview/webview/rnGeom.js";

function fixture() {
  const board = emptyAltiumBoard();
  board.copperCount = 2;
  const pts = [[0, 0], [12, 0], [12, 8], [0, 8]].map(([xMm,yMm]) =>
    ({ xMm, yMm, isArc: false, cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false }));
  // Source record zero was shelved. Never renumber the ownership field.
  board.polys.push({ name: "", netName: "", altiumLayer: 1, pts: [], holes: [], islands: [] });
  board.polys.push({ name: "GND", netName: "GND", altiumLayer: 1, pts, holes: [], islands: [] });
  const seg = { polyIndex: 1, x1Mm: 1, y1Mm: 1, x2Mm: 4, y2Mm: 1, widthMm: 0.2, layerIndex: 0, netName: "GND" };
  board.segs.push(seg, { ...seg, polyIndex: 65535, netName: "VCC" });
  board.arcs.push({ polyIndex: 1, cxMm: 8, cyMm: 4, radiusMm: 2, startDeg: 0, endDeg: 360,
    widthMm: 0.25, altiumLayer: 1, netName: "GND", fullCircle: true, keepout: false });
  return board;
}

test("legacy AD polygon strokes keep disconnected islands, clearance hole and unowned trace", () => {
  const board = fixture();
  recoverPolygonStrokes(board);
  assert.deepEqual(board.segs.map(s => s.netName), ["VCC"]);
  assert.equal(board.arcs.length, 0);
  assert.equal(board.polys[1].islands.length, 2);
  assert.equal(board.polys[1].islands.flatMap(r => r.holes).length, 1);
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(board, edit);
  const scene = boardToCloud(projectToBoardItems(edit));
  assert.equal(scene.stats.copperAreas, 1);
  assert.equal(scene.coppers.filter(c => c.hole).length, 1);
  assert.equal(scene.coppers.filter(c => !c.hole).length, 2);
});

test("unfilled or mismatched polygons never become solid BASE copper", () => {
  const board = fixture();
  board.polys[1].altiumLayer = 32;
  recoverPolygonStrokes(board);
  assert.equal(board.polys[1].islands.length, 0);
  assert.equal(board.segs.length, 2);
  assert.equal(board.arcs.length, 1);
});

test("3D frames physical board, keeps the silk layer, and drops drafting text", () => {
  const scene = extrudeBoard3DFrom2D({
    layers: [{ id: 1005, group: "silkscreen" }, { id: 7009, group: "user" }],
    outlines: [{ kind: "board", points: [[0,0],[10,0],[10,6],[0,6]] }],
    texts: [{ layer_id: 1005, text: "R1", x: 2, y: 2 }, { layer_id: 7009, text: "TITLE", x: 800, y: 200 }],
  }, { layerOn: { 1005: false } });
  assert.deepEqual(scene.center.slice(0, 2), [5, 3]);
  assert.ok(scene.radius < 7);
  assert.deepEqual(scene.silk_labels.map(l => l.text), ["R1"]);
  assert.equal(scene.layers[0].visible, false);
});

test("centered mirrored text fits the AD box and reflects glyphs only once", () => {
  const vertices: number[][] = [];
  const buf = { writeVertex14: (...args: number[]) => vertices.push(args) };
  const atlas = { glyph: () => ({ advanceEm: 1, u0: 0, v0: 0, u1: 1, v1: 1 }) };
  stampTipLine(buf, atlas, "AB", 0, true, 0, 0, 10, 0, 3.4, 1, 6);
  const xs = vertices.map(v => v[4]);
  assert.equal(Math.max(...xs), 3);
  assert.equal(Math.min(...xs), -3);
  assert.equal(vertices[0][6], 0);
  assert.equal(vertices[2][6], 1);
});

test("AD arc and chord form a valid copper boundary, including the closing arc case", () => {
  for (const reversed of [false, true]) {
    const board = fixture();
    const poly = board.polys[1];
    const first = { ...poly.pts[0], xMm: 1, yMm: 4 };
    const second = { ...first, xMm: 9 };
    const last = { ...first };
    Object.assign(reversed ? last : second, {
      isArc: true, radiusMm: 4, cxMm: 5, cyMm: 4, clockwise: !reversed,
    });
    poly.pts = [first, second, last];
    recoverPolygonStrokes(board);
    const edit = new BoardEdit(buildEmptyHqpcbx(2));
    pushAltiumToBoard(board, edit);
    const scene = boardToCloud(projectToBoardItems(edit));
    assert.equal(scene.stats.copperAreas, 1);
    assert.equal(scene.coppers.filter(c => !c.hole).length, 2);
  }
});
