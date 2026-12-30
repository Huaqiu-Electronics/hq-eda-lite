import assert from "node:assert/strict";
import test from "node:test";
import { BoardEdit } from "../src/board/boardEdit";
import { buildEmptyHqpcbx } from "../src/kicad/skeleton";
import type { AllegroBoard, AllegroPad, AllegroPadLayer } from "../src/allegro/types";
import { emptyStats } from "../src/allegro/write/context";
import { AllegroUnits } from "../src/allegro/units";
import { writePads } from "../src/allegro/write/pads";

function slot(layerIndex: number): AllegroPadLayer {
  return { layerIndex, sizeXMm: 0.5, sizeYMm: 2, figType: 6, sourceFigType: 6, outline: [] };
}

// Two components share the exact same local library stacks, including opposite face pads.
function place(segLayout16: boolean, bothFaces = true, free = false, drilled = false, inner = false) {
  const edit = new BoardEdit(buildEmptyHqpcbx(6));
  const comps = [false, true].map((onBottom, i) => ({
    key: 1 + i, definitionKey: 1, refdes: "J" + i, packageName: "test",
    xMm: 0, yMm: 0, angleDeg: 0, onBottom, flipLocalX: false, layerIndex: onBottom ? 5 : 0,
  }));
  const original = inner ? [[2,-2,-4]] : [[0,-1,-3], [5,-2,-4]];
  const local = original.map(indices => indices.map(slot));
  if (inner) local[0]![0]!.singleCopperSlot = true;
  const pads = comps.flatMap(c => local.slice(0, bothFaces ? 2 : 1).map((layers, i): AllegroPad => ({
    refdes: c.refdes, number: String(i + 1), xMm: 1, yMm: 0, angleDeg: 0,
    sizeXMm: 0.5, sizeYMm: 2, drillMm: 0, figType: 6, layerGeometries: layers,
    hasCopper: true, stackName: "same", netName: "", sourcePinKey: i + 1, sourceDefKey: 1,
    sourceInstKey: c.key, boardLevel: false, isMechanical: false, onBottom: false, ownerName: "",
  })));
  if (free) {
    for (const pad of pads) {
      pad.refdes = "";
      pad.boardLevel = true;
      pad.onBottom = comps[pad.sourceInstKey-1]!.onBottom;
      // 已完成板级坐标变换，源层槽仍是局部面。
      if (!segLayout16) pad.layerGeometries[0]!.singleCopperSlot = true;
      if (drilled) {
        pad.drillMm = 0.2;
        pad.layerGeometries = [slot(0),slot(5)];
      }
    }
    comps.length = 0;
  }
  const src = { comps, pads, segLayout16, copperCount: 6, units: new AllegroUnits() } as AllegroBoard;
  writePads({ edit, board: edit, src, copper: 6, nets: { netIdByName: new Map() }, stats: emptyStats() });
  // A mirrored instance must leave the source arrays untouched for the next placement.
  assert.deepEqual(local.map(ls => ls.map(g => g.layerIndex)), original);
  return edit;
}

test("Native16 projects both local copper faces once and keeps process layers with their pads", () => {
  const edit = place(true);
  const pins = edit.rows("component_pin");
  assert.deepEqual(pins.map(p => [+p.layer_from_id, +p.layer_to_id]), [[0,0],[5,5],[5,5],[0,0]]);
  assert.deepEqual(pins.map(p => +p.abs_x_mm), [1e6,1e6,-1e6,-1e6]);
  // Pins sharing the same physical face and normalized geometry can share a padstack.
  const stacks = edit.rows("symbol_pin_def").map(p => p.padstack_def_id);
  assert.deepEqual(stacks, [stacks[0], stacks[1], stacks[1], stacks[0]]);
  assert.notEqual(stacks[0], stacks[1]);
  const geoms = edit.rows("pad_geometry");
  // Keep both side-specific placement films and the common placement layer.
  assert.deepEqual(geoms.map(g => +g.layer_id), [0,2004,2006,1000,1002,5,2005,2006,1001,1003]);
  assert.ok(geoms.every(g => !g.raw_geom_json));
});

test("an unrelated opposite-side pad cannot change a Native16 pin's copper side", () => {
  const sides = (dual: boolean) => place(true, dual).rows("component_pin").map(p => +p.layer_from_id);
  assert.deepEqual(sides(false), [0,5]);
  assert.deepEqual(sides(true).filter((_,i) => i % 2 === 0), sides(false));
});

test("Native17 dual-face technology slots retain their existing board side mapping", () => {
  assert.deepEqual(place(false).rows("component_pin").map(p => +p.layer_from_id), [0,5,0,5]);
});

test("无位号焊盘按实际铜槽落层，位置、镜像与阻焊钢网互不覆盖", () => {
  for (const native16 of [true,false]) {
    const edit=place(native16,true,true);
    const pins=edit.rows("component_pin");
    assert.deepEqual(pins.map(p=>[+p.layer_from_id,+p.layer_to_id]),[[0,0],[5,5],[5,5],[0,0]]);
    assert.deepEqual(pins.map(p=>+p.abs_x_mm),[1e6,1e6,1e6,1e6]);
    assert.deepEqual(edit.rows("symbol_pin_def").map(p=>+p.is_mirrored),[0,0,1,1]);
    assert.deepEqual(edit.rows("pad_geometry").map(g=>+g.layer_id),
      [0,2004,2006,1000,1002,5,2005,2006,1001,1003]);
  }
});

test("无位号通孔镜像后栈摘要与引脚均跨越顶底", () => {
  const edit=place(true,false,true,true);
  for (const t of ["padstack_def","component_pin"]) {
    const rows=edit.rows(t);
    assert.equal(rows.length,2);
    for (const row of rows) assert.deepEqual([+row.layer_from_id,+row.layer_to_id],[0,5]);
  }
});

test("17.2 单槽内层 SMD 不受外层工艺槽影响，底面只镜像一次", () => {
  for (const free of [false,true]) {
    const edit = place(false,true,free,false,true);
    for (const t of ["padstack_def","component_pin"]) {
      assert.deepEqual(edit.rows(t).map(r => [+r.layer_from_id,+r.layer_to_id]),[[2,2],[3,3]]);
    }
    assert.deepEqual(edit.rows("pad_geometry").map(g => +g.layer_id),[2,1001,1003,3,1000,1002]);
  }
});
