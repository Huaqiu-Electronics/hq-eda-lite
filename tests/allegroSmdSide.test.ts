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
function place(segLayout16: boolean, bothFaces = true) {
  const edit = new BoardEdit(buildEmptyHqpcbx(6));
  const comps = [false, true].map((onBottom, i) => ({
    key: 1 + i, definitionKey: 1, refdes: "J" + i, packageName: "test",
    xMm: 0, yMm: 0, angleDeg: 0, onBottom, flipLocalX: false, layerIndex: onBottom ? 5 : 0,
  }));
  const local = [[0,-1,-3], [5,-2,-4]].map(indices => indices.map(slot));
  const pads = comps.flatMap(c => local.slice(0, bothFaces ? 2 : 1).map((layers, i): AllegroPad => ({
    refdes: c.refdes, number: String(i + 1), xMm: 1, yMm: 0, angleDeg: 0,
    sizeXMm: 0.5, sizeYMm: 2, drillMm: 0, figType: 6, layerGeometries: layers,
    hasCopper: true, stackName: "same", netName: "", sourcePinKey: i + 1, sourceDefKey: 1,
    sourceInstKey: c.key, boardLevel: false, isMechanical: false, onBottom: false, ownerName: "",
  })));
  const src = { comps, pads, segLayout16, copperCount: 6, units: new AllegroUnits() } as AllegroBoard;
  writePads({ edit, board: edit, src, copper: 6, nets: { netIdByName: new Map() }, stats: emptyStats() });
  // A mirrored instance must leave the source arrays untouched for the next placement.
  assert.deepEqual(local.map(ls => ls.map(g => g.layerIndex)), [[0,-1,-3], [5,-2,-4]]);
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
