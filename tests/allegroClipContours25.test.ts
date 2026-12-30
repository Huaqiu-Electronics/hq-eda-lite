import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { returnIndex, clipContours, type ClipEvent } from "../src/allegro/clipContours25.js";
import { contact, toolSegments } from "../src/allegro/toolContact25.js";
import type { ArcJoin, XY } from "../src/allegro/clearanceArcs25.js";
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
    assert.equal(audit.trims.filter(t=>t.layer===1).length,35);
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
    for (const [kind,count] of Object.entries({"inner-contact":1,"paired-contact":1,"via-cut":7,"via-tangent":4,"double-jog":1,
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

// The source arc must cross the cardinal point adjacent to the new contact.
// Removing that split, moving it to the opposite axis or introducing ambiguity
// must leave the original continuous fillet in place.
test("axis split selects the tool quadrant and a single tangent intersection",()=>{
  const center:XY=[0,0], radius=7772, pad={center,radius,kinds:new Set(["via"])};
  const old:XY=[-6801,3762], far:XY=[-1916,-7532], axis:XY=[-7772,0], d:XY=[1,0];
  const hit=contact([-7000,5228],d,1,pad,508)!;
  const arc:ArcJoin={start:old,end:far,center,radius,joints:[axis],kinds:["via"]};
  const build=(...joins:ArcJoin[])=>toolSegments(pad,d,1,hit,508,10000,old,far,joins,"edge");
  const nodes=build(arc)!;
  assert.deepEqual(nodes.map(n=>n.q),[[-6803,5228],[-6295,4720],[-6295,4561],[-6386,4430]]);
  assert.deepEqual(nodes.map(n=>n.arc?.clockwise),[undefined,true,undefined,undefined]);
  assert.deepEqual(build({...arc,start:far,end:old}),nodes);
  assert.equal(build(),undefined);
  assert.equal(build({...arc,joints:[[7772,0]]}),undefined);
  assert.equal(build({...arc,end:[far[0]+1,far[1]]}),undefined);
  assert.equal(build(arc,arc),undefined);
});

// The setback is quantized along the two rays before their coordinates are
// rounded. Continuous tangents would produce a different vertex by one DBU.
test("bisecting tangent is equivariant under quarter turns and reflection",()=>{
  for (const s of [-1,1]) for (const turn of [false,true]) {
    const map=([x,y]:XY):XY=>turn?[40000-y,40000+s*x]:[40000+s*x,40000+y];
    const d:XY=turn?[0,s]:[s,0], center=map([0,0]), radius=13772;
    const pad={center,radius,kinds:new Set(["pad"])};
    const start=map([-9475,-9995]), end=map([-6057,12369]);
    const join:ArcJoin={start,end,center,radius,joints:[map([-radius,0])],kinds:["pad"]};
    const hit=contact(map([-9000,-11628]),d,-s,pad,508)!;
    const run=(mode:"edge"|"slot")=>toolSegments(pad,d,-s,hit,508,10000,start,end,[join],mode);
    const expected:XY[]=[[-8959,-11628],[-8451,-11120],[-8451,-11004],[-8550,-10797],[-8640,-10724]];
    assert.deepEqual(run("edge")!.map(n=>n.q),expected.map(map));
    assert.equal(run("slot"),undefined);
  }
});

// The golden numbers are checked only in tests. The import reads a single BRD.
test("compound arcs use the clipped chord and the two native supports", {skip:!fs.existsSync(fixture)},()=>{
  const source=loadAllegroBoard(fixture);
  const gaps=new Map(source.pours.filter(p=>p.netName==="GND").map(p=>[p.sourceBaseKey!,4772] as const));
  const run=(src=source,tool=508)=>rebuildContours25(src,gaps,tool).board.pours
    .flatMap(p=>[p.pts,...p.holes]).flatMap(r=>r.slice(1).map((p,i)=>({
      ends:[r[i].xMm,r[i].yMm,p.xMm,p.yMm].map(v=>Math.round(v*10000)).join(),
      params:p.isArc?[p.clockwise,...[p.cxMm,p.cyMm,p.radiusMm].map(v=>Math.round(v*1e6))]:[]
    })));
  const edges=run();
  const check=(ends:number[],expected:(boolean|number)[])=>{
    assert.deepEqual(edges.filter(t=>t.ends===ends.join()).map(t=>t.params),[expected]);
  };
  // The reverse tool arc meets two vias. Exercise both traversal directions.
  check([2365750,901413,2350228,902038],[true,235800000,90199862,777210]);
  check([2359772,909962,2344250,910587],[false,235200000,91000138,777210]);
  const buried=[1957772,1444038,1942825,1441012];
  check(buried,[true,194999996,144399964,777213]);
  check([1945591,1330280,1946099,1329772],[false,194609900,133028000,50800]);
  check([2044010,1328228,2044370,1327361],[true,204401043,132771994,50806]);
  check([2578079,752327,2565709,739848],[true,257399961,74400028,927231]);
  check([2440291,739848,2429073,735202],[true,243200035,74399999,927221]);
  check([2566228,738944,2582291,748152],[true,257400085,74399921,927212]);
  // Repoured 25.1 only. Check both traversal directions, incoming and outgoing
  // fillets on a symmetric slot and two controls where the tool stays circular.
  check([2751197,979228,2751705,978720],[true,275119700,97872000,50800]);
  check([2751705,978720,2751705,978561],[]);
  check([2751705,978561,2751614,978430],[]);
  check([1733330,1254443,1733429,1254236],[]);
  check([2018411,561866,2018200,561763],[]);
  check([2018411,578134,2018200,578237],[]);
  check([2406472,1093142,2406565,1092940],[]);
  check([2406565,1092940,2406650,1092867],[]);
  for (const [key,r] of [["2018127,578332,2019038,578642",50805],["2018127,561668,2019038,561358",50805],
                         ["1903550,1443427,1903372,1443814",50809],["2944044,1154465,2943647,1154274",50793]] as const)
    assert.deepEqual(edges.filter(t=>t.ends===key).map(e=>e.params[3]),[r]);
  // A change of one DBU in half-width breaks internal tangency.
  const wider={...source,segs:source.segs.map(s=>s.sourcePathKey===19825?{...s,widthMm:s.widthMm+0.0002}:s)};
  assert.ok(!run(wider).some(e=>e.ends===buried.join()));
  assert.ok(!run(source,509).some(e=>e.ends===buried.join()));
  const noVia={...source,vias:source.vias.filter(v=>Math.round(v.xMm*10000)!==1956000 || Math.round(v.yMm*10000)!==1452000)};
  assert.ok(!run(noVia).some(e=>e.ends===buried.join()));
});
