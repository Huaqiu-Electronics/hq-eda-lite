import test from "node:test";
import assert from "node:assert/strict";
import { parallelOffset172 } from "../src/allegro/parallelOffset172.js";
import { AllegroUnits } from "../src/allegro/units.js";
import { emptyPt, type AllegroPoly, type AllegroSeg } from "../src/allegro/types.js";

function fixture() {
  const data = Buffer.alloc(640), units = new AllegroUnits(3,1000);
  const put = (at:number,...words:number[]) => words.forEach((w,i) => data.writeUInt32LE(w>>>0,at+4*i));
  put(0,0x140400);
  put(64,0x60005,101,0,777);
  put(100,1,0,0,2,0,201);
  // 三段连续走线。最后一段的 next 必须回到所属 TRACK。
  const segs: AllegroSeg[] = [];
  const x=[0,100,110,300], y=[0,0,-10,-10];
  for (let i=0;i<3;i++) {
    put(200+48*i,21,201+i,i===2 ? 101 : 202+i,101,0,0,20,x[i]!,y[i]!,x[i+1]!,y[i+1]!);
    segs.push({ ...emptyPt(),sourceKey:201+i,sourcePathKey:101,layerIndex:0,netName:"SIG",
      widthMm:0.02,x1Mm:x[i]!/1000,y1Mm:y[i]!/1000,x2Mm:x[i+1]!/1000,y2Mm:y[i+1]!/1000 });
  }
  // (30,40) 恰在半径 50 的圆上。平行等距线与斜线相交的位移应为 21。
  const pt = (x:number,y:number) => ({...emptyPt(),xMm:x/1000,yMm:y/1000});
  const pts = [pt(0,50),pt(100,50),{...pt(130,40),isArc:true,cxMm:0.1,radiusMm:0.05,clockwise:true},
    pt(300,40),pt(300,200),pt(0,200)];
  const poly: AllegroPoly = {pts,netName:"GND",layerIndex:0,holes:[],sourceOuter:structuredClone(pts)};
  return {data,put,segs,poly,pt,run:()=>parallelOffset172(data,segs,units)(poly)};
}

test("17.2 offsets a continuous jog across a ring seam without changing BASE", () => {
  const {poly,pt,run}=fixture();
  const base=structuredClone(poly.sourceOuter);
  poly.pts.push(...poly.pts.splice(0,2));
  poly.pts.push({...poly.pts[0]!});
  run();
  assert.deepEqual(poly.pts[0],pt(131,40));
  assert.deepEqual(poly.pts.at(-2),pt(121,50));
  assert.deepEqual(poly.pts.at(-1),poly.pts[0]);
  assert.deepEqual(poly.sourceOuter,base);
});

test("17.2 preserves winding and replaces a clipped arc inside an ACTUAL hole", () => {
  const {poly,pt,run}=fixture();
  // (14,48) 与 (30,40) 同圆，裁切弦位于圆弧后。反向时弧标记归到另一端。
  poly.holes=[ [pt(300,40),pt(130,40),pt(114,48),{...poly.pts[2]!,xMm:0.1,yMm:0.05,clockwise:false},
    pt(0,50),pt(0,200),pt(300,200)] ];
  poly.pts=[];
  run();
  assert.deepEqual(poly.holes[0]!.slice(1,3),[pt(131,40),pt(121,50)]);
  assert.equal(poly.holes[0]!.length,6);
});

test("17.2 does not join independent paths at a shared pin", () => {
  const {put,segs,poly,run}=fixture();
  // 拐角处相接的两条 TRACK 有共同分支及端点对象，但各自保留端帽。
  put(208,101);
  put(400,0x60005,102,0,777);
  put(436,2,0,0,3,0,202);
  put(260,102);
  put(304,102,102);
  segs[1]!.sourcePathKey=segs[2]!.sourcePathKey=102;
  run();
  assert.deepEqual(poly.pts,poly.sourceOuter);
});

test("17.2 rejects a broken chain, thermal, same net, other layer, changed width or unsupported arc", () => {
  for (const change of [
    ({put})=>put(256,201), ({put})=>put(80,0x8000), ({poly})=>poly.netName="SIG",
    ({poly})=>poly.layerIndex=1, ({put})=>put(272,22), ({poly})=>poly.pts[2]!.xMm=0.132,
    ({poly})=>poly.pts[2]!.cxMm=0.2, ({poly})=>poly.pts[3]!.yMm=0.041,
  ] as ((f:ReturnType<typeof fixture>)=>void)[]) {
    const f=fixture();
    change(f);
    const before=structuredClone(f.poly);
    f.run();
    assert.deepEqual(f.poly,before);
  }
});

test("17.2 clips a jog against the referenced round via and retains its arc", () => {
  for (const valid of [true,false]) {
    const {data,put,segs,poly,pt}=fixture();
    put(256,101);
    segs.pop();
    // 走线半宽 10，过孔铜盘半径 16。两者相同的避让间距为 90。
    const via = {sourceKey:valid ? 2 : 3,netName:"SIG",padKey:80,stackName:"",layerFromIndex:0,
      layerToIndex:1,xMm:0.11,yMm:-0.01,sizeMm:0.032,drillMm:0.01,
      layerGeometries:[{layerIndex:0,figType:2,sizeXMm:0.032,sizeYMm:0.032,outline:[]}]};
    const cap = {...pt(216,-10),isArc:true,cxMm:0.11,cyMm:-0.01,radiusMm:0.106,clockwise:true};
    poly.pts=[pt(0,100),pt(100,100),{...pt(140,92),isArc:true,cxMm:0.1,radiusMm:0.1,clockwise:true},
      cap,pt(300,-10),pt(300,200),pt(0,200)];
    const before=structuredClone(poly.pts);
    parallelOffset172(data,segs,new AllegroUnits(3,1000),[via])(poly);
    // 即使圆心和直径都一样，端点没有指向该 VIA 时也不能重建。
    if (!valid) assert.deepEqual(poly.pts,before);
    else assert.deepEqual(poly.pts.slice(1,4),[pt(141,100),pt(155,86),cap]);
  }
});
