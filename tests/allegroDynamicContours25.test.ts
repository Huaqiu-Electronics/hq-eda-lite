import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { joinClearanceArcs, prepareClearanceArcs, supportIndex } from "../src/allegro/clearanceArcs25.js";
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
    // The via clearance spans two cardinal cuts. Check the engineering grid
    // before export, independently of raster sampling or reference films.
    const ring=result.pours.find(p=>p.sourceKey===27409)!.holes[19];
    const arc=ring.find(p=>Math.round(p.xMm*10000)===2739879 && Math.round(p.yMm*10000)===798229)!;
    assert.ok(arc.isArc && arc.clockwise);
    assert.deepEqual([arc.cxMm,arc.cyMm,arc.radiusMm].map(v=>Math.round(v*1e6)),
      [274000046,80599998,777193]);
    // Two short arcs crossing an axis. The first has consistent native
    // normals on both sides. The second must retain the projected center.
    const outer=result.pours.find(p=>p.sourceKey===31289)!.pts;
    for (const [x,y,cx,cy,r] of [[2007186,942851,200595630,95204101,927192],
                                [2756254,963370,276400019,96400244,777197]]) {
      const end=outer.find(p=>Math.round(p.xMm*10000)===x && Math.round(p.yMm*10000)===y)!;
      assert.ok(end.isArc);
      assert.deepEqual([end.cxMm,end.cyMm,end.radiusMm].map(v=>Math.round(v*1e6)),[cx,cy,r]);
    }
    const trimmed=rebuildContours25(src,gaps,508).audit.trims;
    assert.ok(trimmed.some(t=>t.path===25042 && t.kind==="fillet"));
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

// Two rounded ends and a semicircle. Each input arc passes through both its
// endpoints. The axis cuts describe one support irrespective of traversal.
function splitCircle(r:number, left:number, right:number, reverse=false, rotate=false) {
  const point=(x:number,y:number,cx?:number)=>{
    const xy=rotate ? p(-y,x) : p(x,y);
    if (cx===undefined) return xy;
    return {...xy,isArc:true,clockwise:!reverse,radiusMm:Math.hypot(cx,r),
      cxMm:rotate?0:cx,cyMm:rotate?cx:0};
  };
  const [s,t,y]=reverse?[right,left,-r]:[left,right,r];
  const pts=[point(-s,y),point(0,y,-s/2),point(0,-y,0),point(-t,-y,-t/2),point(-2*r,0)];
  const index=supportIndex(board,0,r-3,Math.round);
  const out=joinClearanceArcs(pts,index,1,[]);
  assert.equal(out.length,3);
  return out[1];
}

test("split arcs use one support radius and both endpoint distances once",()=>{
  const r=(10+Math.sqrt(109)+Math.sqrt(104))/3;
  const chord=Math.sqrt(401);
  const h=Math.sqrt(r*r-chord*chord/4);
  const cx=-2.5+20*h/chord, cy=h/chord;
  for (const reverse of [false,true]) for (const rotate of [false,true]) {
    const arc=splitCircle(10,3,2,reverse,rotate);
    assert.equal(arc.clockwise,!reverse);
    assert.ok(Math.abs(arc.radiusMm-r)<1e-12);
    assert.ok(Math.abs(arc.cxMm-(rotate?-cy:cx))<1e-12);
    assert.ok(Math.abs(arc.cyMm-(rotate?cx:cy))<1e-12);
  }
});

test("radial direction agreement and equal radii are independent of the center grid cell",()=>{
  const centered=splitCircle(10,2,2);
  assert.deepEqual([centered.cxMm,centered.cyMm,centered.radiusMm],[0,0,Math.hypot(10,2)]);
  // The mean center passes the cell boundary. All samples still agree.
  const beyond=splitCircle(20,4,3);
  assert.ok(beyond.cxMm<-.5);
  assert.equal(beyond.radiusMm,(20+Math.hypot(20,4)+Math.hypot(20,3))/3);
  // The semicircle disagrees at the common cuts. Preserve the projection.
  const projected=splitCircle(100,10,9);
  assert.equal(projected.cxMm,-9.5/40001);
  assert.ok(Math.abs(projected.cyMm-1900/40001)<Number.EPSILON);
});

// The left endpoint is on a vertical tangent. The offset is fixed by
// (5-x)^2 + 9^2 = (10+x)^2, with both traversal directions giving x=0.2.
test("an axial end needs a finite directed tangent and an unchanged chord",()=>{
  const index=supportIndex(board,0,7,Math.round);
  const arc=(x:number,y:number,cy:number,r:number,clockwise=false)=>
    ({...p(x,y,true),cyMm:cy,radiusMm:r,clockwise});
  const forward=[p(5,9),arc(0,10,-3,13),arc(-10,0,0,10),p(-10,-4)];
  const backward=[p(-10,0),arc(0,10,0,10,true),arc(5,9,-3,13,true),p(-10,-4)];
  for (const pts of [forward,backward]) {
    const plan=prepareClearanceArcs(pts,index,1,[]);
    const out=plan.finish(plan.contour);
    assert.equal(out.length,3);
    assert.ok(Math.abs(out[1].cxMm-.2)<1e-12);
    assert.equal(out[1].cyMm,0);
    assert.equal(out[1].radiusMm,10.2);
    const turned=[plan.contour[0],plan.contour[1],p(-9,-4)];
    assert.equal(plan.finish(turned)[1],plan.contour[1]);
    const moved=[p(4,9),...plan.contour.slice(1)];
    assert.equal(plan.finish(moved)[1],plan.contour[1]);
    const replaced=[plan.contour[0],{...plan.contour[1]},plan.contour[2]];
    assert.equal(plan.finish(replaced)[1],replaced[1]);
    for (const next of [p(-10,4),p(-9,-4),p(-10,0)]) {
      const other=joinClearanceArcs([...pts.slice(0,3),next],index,1,[]);
      assert.notEqual(other[1].cyMm,0);
    }
  }
});
