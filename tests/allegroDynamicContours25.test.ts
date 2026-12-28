import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { joinClearanceArcs, supportIndex } from "../src/allegro/clearanceArcs25.js";
import { rebuildContours25 } from "../src/allegro/dynamicContours25.js";
import { loadAllegroBoard } from "../src/allegro/scan.js";
import { emptyPt, type AllegroBoard } from "../src/allegro/types.js";

const p = (xMm: number, yMm: number, isArc=false) =>
  ({...emptyPt(), xMm, yMm, isArc, radiusMm:isArc ? 5 : 0, clockwise:false});
const board = {vias:[],pads:[],comps:[],segs:[{sourcePathKey:1, x1Mm:0, y1Mm:0,
  x2Mm:20, y2Mm:0, widthMm:6, layerIndex:0}]} as unknown as AllegroBoard;
const ring = [p(0,-5),p(5,0,true),p(0,5,true),p(-8,1)];
const merge = (pts=ring, layer=0) => joinClearanceArcs(pts,supportIndex(board,layer,2,Math.round),1,[]);

test("a supported cardinal split merges even across the ring seam", () => {
  const expected=[ring[0],ring[2],ring[3]];
  assert.deepEqual(merge(),expected);
  assert.deepEqual(merge([...ring.slice(2),...ring.slice(0,2)]),[ring[2],ring[3],ring[0]]);
  assert.deepEqual(merge(ring,1),ring);
});

test("an opposite sweep, displaced circle, line or non-cardinal joint cannot be consumed", () => {
  for (const other of [{...ring[1],clockwise:true},{...ring[1],cxMm:2},p(5,0),p(3,4,true)]) {
    const pts=[ring[0],other,ring[2],ring[3]];
    assert.deepEqual(merge(pts),pts);
  }
  const circle=[p(0,-5,true),p(5,0,true),p(0,5,true),p(-5,0,true)];
  assert.deepEqual(merge(circle),circle);
});

const file=path.resolve("../temp-samples/Allegro_400plus_50/windows-25-import/plot-ready.brd");
test("single 25.1 board preserves source rings and distinguishes directed short legs",
  {skip:!fs.existsSync(file)}, () => {
    const src=loadAllegroBoard(file);
    const original=JSON.stringify(src.pours);
    // Fixture value from the unique inverse solution of its GND thermal records.
    const gaps=new Map(src.pours.filter(p=>p.netName==="GND").map(p=>[p.sourceBaseKey!,4772] as const));
    const {audit,board:result}=rebuildContours25(src,gaps);
    assert.equal(JSON.stringify(src.pours),original);
    result.pours.forEach((p,i)=>{
      assert.equal(p.sourceOuter,src.pours[i].sourceOuter);
      assert.equal(p.sourceHoles,src.pours[i].sourceHoles);
    });
    assert.equal(audit.arcs.length,287);
    assert.equal(audit.arcs.reduce((n,c)=>n+c.joints.length,0),468);
    assert.equal(audit.turns.length,166);
    assert.deepEqual(audit.turns.filter(t=>t.retain).map(t=>t.path),[19964]);
    for (const id of [21855,23148,25042])
      assert.ok(audit.turns.some(t=>t.path===id && !t.retain && (t.shortIn || t.shortOut)));
    assert.equal(JSON.stringify(rebuildContours25(src,new Map()).board.pours),original);
    const older={...src,magic:0x140400};
    assert.equal(rebuildContours25(older,gaps).board,older);
  });
