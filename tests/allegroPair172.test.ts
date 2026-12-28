import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { combineArtwork172 } from "../src/allegro/pair172.js";
import { loadAllegroBoard } from "../src/allegro/scan.js";
import type { AllegroBoard, AllegroPoly, AllegroSeg } from "../src/allegro/types.js";

function example(id: number): AllegroBoard {
  const pts = [{xMm:0,yMm:0},{xMm:1,yMm:0},{xMm:0,yMm:1}];
  const dynamic = {sourceKey:id, sourceBaseKey:id+1, sourceOuter:pts, sourceHoles:[], pts,
    layerIndex:0, netName:"A", holes:[]} as unknown as AllegroPoly;
  const fixed = {sourceKey:3, pts, layerIndex:0, netName:"A", holes:[]} as AllegroPoly;
  const wire = {sourceKey:4,sourcePathKey:5,layerIndex:0,netName:"A",widthMm:1} as AllegroSeg;
  return { pours:[fixed,dynamic], segs:[wire, {...wire,sourceKey:id+2,sourcePathKey:id+3,thermalIsland:id}],
    layerNames:["A","B"], layerTypes:[], units:{boardUnits:3,unitsDiv:1000},
    vias:[], pads:[], comps:[], notes:[] } as unknown as AllegroBoard;
}

test("paired artwork replaces all islands together and preserves primary static objects", () => {
  const board = example(10), plate = example(20);
  const fixed = board.pours[0], wire = board.segs[0];
  plate.pours.push({...plate.pours[1]!,sourceKey:30});
  combineArtwork172(board,plate,1);
  assert.equal(board.pours[0],fixed);
  assert.equal(board.segs[0],wire);
  assert.deepEqual(board.pours.map(p => p.sourceKey),[3,20,30]);
  assert.deepEqual(board.segs.map(s => s.thermalIsland),[undefined,20]);
});

test("mismatched holes, wiring and colliding path keys reject the whole pair", () => {
  for (const change of [
    (p: AllegroBoard) => p.pours[1]!.sourceHoles!.push(p.pours[1]!.pts),
    (p: AllegroBoard) => { p.segs[0]!.widthMm = 2; },
    (p: AllegroBoard) => { p.segs[1]!.sourcePathKey = 5; },
    (p: AllegroBoard) => { p.layerNames.reverse(); },
  ]) {
    const board = example(10), plate = example(20);
    const before = JSON.stringify(board);
    change(plate);
    assert.throws(() => combineArtwork172(board,plate,1), /双 BRD/);
    assert.equal(JSON.stringify(board),before);
  }
});

const root = path.resolve("../temp-samples/Allegro_400plus_50");
const primary = path.join(root,"windows-25-16/win/plot-ready.brd");
const companion = path.join(root,"native-16/bundle/plot.brd");
test("25.1 plus 17.2 native artwork retains 25.1 components and all 382 certified bridges",
  {skip: !fs.existsSync(primary) || !fs.existsSync(companion)}, () => {
    const board = loadAllegroBoard(primary), plate = loadAllegroBoard(companion);
    const comps = board.comps;
    assert.equal(board.segs.filter(s => s.thermalIsland).length,373);
    combineArtwork172(board,plate,54);
    assert.equal(board.comps,comps);
    assert.equal(board.segs.filter(s => s.thermalIsland).length,382);
    assert.equal(board.segs.length,2033);
    assert.equal(board.pours.length,87);
  });
