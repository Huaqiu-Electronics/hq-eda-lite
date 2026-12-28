import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { returnIndex, clipContours, type ClipEvent } from "../src/allegro/clipContours25.js";
import { openSpan, tangentCut } from "../src/allegro/trackRelief25.js";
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
    assert.equal(audit.trims.filter(t=>t.layer===0).length,56);
    assert.equal(audit.trims.filter(t=>t.layer===1).length,33);
    const contacts=audit.trims.filter(t=>t.kind==="terminal-contact");
    assert.deepEqual(contacts.map(t=>t.path).sort(),[19595,23535,23535]);
    const hit=contacts.find(t=>t.path===19595)!;
    assert.equal(hit.after,"2451219/1264228 2444992/1264228 2444547/1279929");
    // The opposite face on the same via and the short finite edge stay tangent.
    const vertices=board.pours.find(p=>p.sourceKey===hit.island)!.holes
      .flatMap(r=>r.map(p=>[Math.round(p.xMm*10000),Math.round(p.yMm*10000)].join()));
    for (const pt of ["2204007,1287228","2204092,1287196","2474772,1292007","2474804,1292092"])
      assert.ok(vertices.includes(pt),pt);
    // Keep both transitions but remove the independent direct contact in this BASE.
    const alone={...source,pours:source.pours.filter(p=>p.sourceKey===hit.island)
      .map(p=>({...p,holes:[p.holes[hit.hole-1]]}))};
    assert.ok(alone.pours[0].holes[0].length);
    assert.ok(!rebuildContours25(alone,gaps,508).audit.trims.some(t=>t.kind==="terminal-contact"));
    assert.equal(audit.trims.filter(t=>t.kind==="permanent").length,1);
    assert.equal(audit.trims.filter(t=>t.kind==="throat").length,1);
    assert.equal(audit.trims.filter(t=>t.kind==="continuation").length,3);
    // The same net and offset on both sides of a via permit a change of basis.
    // Directed paths with opposite short outgoing turns must stay distinct.
    for (const [kind,count] of Object.entries({"via-cut":6,"via-tangent":4,"double-jog":1,
      "covered-tip":1,"retained-jog":1,
      "cap":1,"diagonal":1,"plane-diagonal":2,"fold":1,"pad-pair":1,"shared-wall":1,"hole-end":1})) {
      assert.equal(audit.trims.filter(t=>t.kind===kind).length,count,kind);
    }
    assert.equal(audit.trims.find(t=>t.kind==="double-jog")!.after,
      "1821772/1050942 1820502/1049672 1820502/1048511");
    assert.equal(audit.trims.find(t=>t.kind==="retained-jog")!.after,
      "1821772/790942 1820105/789275 1820067/789165 1818226/786234");
    assert.equal(audit.trims.find(t=>t.kind==="covered-tip")!.after,
      "1869272/986882 1865350/991577 1865194/991605");
    // Keep the same shape and endpoint but remove its electrical ownership.
    const floating={...source,pads:source.pads.map(p=>p.refdes==="C35" && p.number==="2"?{...p,netName:""}:p)};
    assert.ok(!rebuildContours25(floating,gaps,508).audit.trims.some(t=>t.kind==="covered-tip"));
    // A coincident arc alone cannot supply a route or its net ownership.
    const bare={...source,segs:source.segs.filter(s=>s.sourcePathKey!==20528)};
    const other=rebuildContours25(bare,gaps,508).audit.trims;
    assert.equal(other.filter(t=>t.kind==="via-tangent").length,3);
    assert.ok(!other.some(t=>t.after.includes("2340587/991750")));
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

// A 45 degree foreign offset intersects the next diagonal at a right angle.
// Rotating the contour origin must preserve both tangencies. Cutting the
// supporting segment short, or introducing another owner, blocks the edit.
test("diagonal plane clipping requires two finite legs and a unique offset",()=>{
  const p=(xMm:number,yMm:number)=>({...emptyPt(),xMm,yMm});
  const pts=[p(0,0),p(20,0),p(40,20),p(0,20)];
  const plane:Parameters<typeof clipContours>[5][number]={h:[10,10],tip:[10,0],axis:[-1,0],diag:[1,-1],reach:10};
  const run=(shift:number,reach:number,count:number)=>{
    const ring=pts.slice(shift).concat(pts.slice(0,shift));
    const log:ClipEvent[]=[];
    const planes=Array.from({length:count},()=>({...plane,reach}));
    const out=clipContours(ring,[],1,2,new Map(),planes,new Map(),[],[],[],log);
    if (!log.length) assert.deepEqual(out,ring);
    return log;
  };
  assert.equal(run(0,10,1)[0].after,"10/0 14/-4 16/-4");
  for (let i=1;i<4;i++) assert.deepEqual(run(i,10,1),run(0,10,1));
  assert.equal(run(0,9,1).length,0);
  assert.equal(run(0,10,2).length,0);
});

// Radius 21, offset 11 and tool 4 yield a 3:4:5 triangle for the common normal.
// Moving, rotating or reflecting both supports must transform both contacts.
test("the tool circle determines the two tangent rays independently of layout axes",()=>{
  const pad={center:[50,50] as [number,number],radius:21,kinds:new Set<string>()};
  assert.deepEqual(tangentCut(pad.center,[1,0],1,11,pad,4),{P:[32,39],Q:[33,37]});
  assert.deepEqual(tangentCut(pad.center,[0,2],1,11,pad,4),{P:[61,32],Q:[63,33]});
  assert.deepEqual(tangentCut(pad.center,[-1,0],-1,11,pad,4),{P:[68,39],Q:[67,37]});
  // Translation and half-grid corner offsets are applied before quantization.
  const center:[number,number]=[100.5,200.5];
  assert.deepEqual(tangentCut(center,[1,0],1,11,{...pad,center},4),{P:[83,190],Q:[84,188]});
});
test("a separated or degenerate support cannot produce a clipped tangent",()=>{
  const pad={center:[10,10] as [number,number],radius:21,kinds:new Set<string>()};
  assert.equal(tangentCut(pad.center,[1,0],1,21,pad,4),undefined);
  assert.equal(tangentCut(pad.center,[1,0],1,22,pad,4),undefined);
  assert.equal(tangentCut(pad.center,[1,0],1,11,pad,0),undefined);
  assert.equal(tangentCut(pad.center,[0,0],1,11,pad,4),undefined);
  assert.equal(tangentCut([10,22],[1,0],1,11,pad,4),undefined);
});

// The original finite edge must separate both closed tool disks before extension.
test("terminal contact requires a forward span with disjoint tool ends",()=>{
  assert.ok(openSpan([2,3],[13,3],[1,0],5));
  assert.ok(openSpan([2,3],[2,-8],[0,-1],5));
  assert.ok(!openSpan([2,3],[12,3],[1,0],5));
  assert.ok(!openSpan([2,3],[11,3],[1,0],5));
  assert.ok(!openSpan([2,3],[13,4],[1,0],5));
  assert.ok(!openSpan([2,3],[13,3],[-1,0],5));
  assert.ok(!openSpan([2,3],[13,3],[1,0],0));
});
