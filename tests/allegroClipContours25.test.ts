import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { returnIndex, clipContours, type ClipEvent } from "../src/allegro/clipContours25.js";
import { rebuildContours25 } from "../src/allegro/dynamicContours25.js";
import { loadAllegroBoard } from "../src/allegro/scan.js";
import { emptyPt } from "../src/allegro/types.js";

// A short diagonal step has two possible continuations only when another trace
// starts at its far end. A coincident line on a different layer is irrelevant.
const leg=(a:[number,number], b:[number,number], id:number,layerIndex=0)=>({
  a,b,width:6,source:{layerIndex,netName:"signal",sourcePathKey:id,isArc:false}
});
test("a terminal step requires one collinear continuation of the same net, width and layer",()=>{
  const seq=[leg([0,0],[100,0],1),leg([100,0],[101,1],1)];
  const next=leg([101,1],[200,1],2);
  const build=(...legs:typeof next[])=>returnIndex([seq,...legs.map(l=>[l])],0,"copper",7);
  assert.equal(build().size,0);
  assert.equal(build(next).size,1);
  assert.equal(build(next,leg([101,1],[150,1],3)).size,0);
  assert.equal(build(leg([101,1],[200,1],2,1)).size,0);
  assert.equal(build({...next,width:7}).size,0);
  assert.equal(build({...next,source:{...next.source,netName:"other"}}).size,0);
  assert.equal(build(leg([101,1],[200,2],2)).size,0);
});

test("a neighboring plane can only supply a unique finite offset corner",()=>{
  const p=(xMm:number,yMm:number)=>({...emptyPt(),xMm,yMm});
  const pts=[p(0,0),p(10,0),p(20,-10),p(0,-10)];
  const plane:Parameters<typeof clipContours>[5][number]={h:[20,-5],tip:[15,-5],axis:[0,1],diag:[1,-1],reach:10};
  const run=(count:number,reach=10)=>{
    const log:ClipEvent[]=[];
    const planes=Array.from({length:count},()=>({...structuredClone(plane),reach}));
    const out=clipContours(pts,[],1,2,new Map(),planes,new Map(),[],[],[],log);
    return {out,log};
  };
  const ok=run(1);
  assert.equal(ok.log.length,1);
  assert.deepEqual(ok.out.slice(1,4).map(v=>[v.xMm,v.yMm,v.isArc]),[[13,0,false],[15,-2,true],[15,-5,false]]);
  assert.ok(ok.out[2].clockwise);
  assert.deepEqual(run(2).out,pts);
  assert.deepEqual(run(1,4).out,pts);
});

const fixture=path.resolve("../temp-samples/Allegro_400plus_50/windows-25-import/plot-ready.brd");
test("single-board trim respects BASE, permanent holes and component ownership",
  {skip:!fs.existsSync(fixture)},()=>{
    const source=loadAllegroBoard(fixture);
    const before=JSON.stringify(source.pours);
    // Fixture values from the thermal inverse and the native shape tool diameter.
    const gaps=new Map(source.pours.filter(p=>p.netName==="GND").map(p=>[p.sourceBaseKey!,4772] as const));
    const {board,audit}=rebuildContours25(source,gaps,508);
    assert.equal(JSON.stringify(source.pours),before);
    assert.equal(audit.arcs.length,287);
    assert.equal(audit.trims.filter(t=>t.layer===0).length,49);
    assert.equal(audit.trims.filter(t=>t.layer===1).length,21);
    assert.equal(audit.trims.filter(t=>t.kind==="permanent").length,1);
    assert.equal(audit.trims.filter(t=>t.kind==="throat").length,1);
    assert.equal(audit.trims.filter(t=>t.kind==="continuation").length,3);
    for (const [i,p] of board.pours.entries()) {
      assert.equal(p.sourceOuter,source.pours[i].sourceOuter);
      assert.equal(p.sourceHoles,source.pours[i].sourceHoles);
      if (!gaps.has(p.sourceBaseKey!)) assert.equal(p,source.pours[i]);
      else for (const ring of [p.pts,...p.holes]) {
        assert.equal(ring[0].xMm,ring.at(-1)!.xMm);
        assert.equal(ring[0].yMm,ring.at(-1)!.yMm);
      }
    }
    // A single island cannot infer the missing transition tool from a disjoint group.
    const owner=audit.trims.find(t=>t.kind==="throat")!;
    const isolated={...source,pours:source.pours.filter(p=>p.sourceKey===owner.island)};
    assert.equal(rebuildContours25(isolated,gaps,508).audit.trims.some(t=>t.kind==="throat"),false);
    assert.equal(rebuildContours25(source,gaps).audit.trims.length,0);
  });
