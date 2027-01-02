import assert from "node:assert/strict";
import test from "node:test";
import { resolveFilmFrames } from "../src/allegro/filmFrames";
import { filmWindows } from "../src/allegro/filmWindows";
import { writeGfx } from "../src/allegro/write/gfx";
import { emptyPt, type AllegroBoard, type AllegroGfx, type AllegroPt, type AllegroPoly } from "../src/allegro/types";
import type { WriteCtx } from "../src/allegro/write/context";
import { renderCompositeEtch } from "../src/export/gerbvCompositeEtch";
import type { GerbvSession } from "../src/export/gerbvSession";

const pt=(xMm:number,yMm:number)=>({...emptyPt(),xMm,yMm});
const rect=(l:number,b:number,r:number,t:number)=>[pt(l,b),pt(l,t),pt(r,t),pt(r,b)];
const island=(pts:AllegroPt[],holes:AllegroPt[][]=[],layerIndex=0)=>({pts,holes,layerIndex}) as AllegroPoly;
function frame():AllegroGfx {
  return {layerIndex:0,use:"etch",filled:true,filmMember16:true,pts:rect(0,0,10,10),holes:[rect(1,1,9,9)]};
}
function board(pours:AllegroPoly[]=[]) {
  return {gfx:[frame()],pours,texts:[],copperCount:2,plotNegByLayer:[false,false],etchAfterPadsByLayer:[true,false]} as unknown as AllegroBoard;
}

// 同一孔被贯穿实铜分成两段。原框外另有一个由框和岛共同封闭的孔。
test("复合片开窗可以分裂原孔，也能在框外由跨对象的真实边封闭",()=>{
  for (const reverse of [false,true]) {
    const bridge=[pt(10,2),pt(14,2),pt(14,8),pt(10,8),pt(10,7),pt(13,7),pt(13,3),pt(10,3)];
    // 异层完整覆盖不能阻断本层开窗，翻转源环也不能改变判定。
    const b=board([island(rect(-1,4,10,6)),island(bridge),island(rect(1,1,9,9),[],1)]);
    if (reverse) {
      b.pours.reverse();
      for (const p of b.pours) p.pts.reverse();
      b.gfx[0]!.pts.reverse();
    }
    resolveFilmFrames(b);
    assert.equal(b.gfx.length,1);
    assert.deepEqual(b.gfx[0]!.holes,[rect(1,1,9,4),rect(10,3,13,7),rect(1,6,9,9)]);
    assert.equal(b.gfx[0]!.filmOuters?.length,3);
  }
});

test("边止于外框前一纳米不能沿延长线封口，孔内有穿边或独立实铜不能清除",()=>{
  const f=frame(),frames=[[f.pts,...f.holes!]];
  const gap=[pt(10,2),pt(14,2),pt(14,8),pt(10,8),pt(10,7),pt(13,7),pt(13,3),pt(10.000001,3)];
  assert.deepEqual(filmWindows(frames,[island(gap)],false),f.holes);
  assert.deepEqual(filmWindows(frames,[island(rect(2,2,8,8))],true),[]);
  assert.deepEqual(filmWindows(frames,[island([pt(0,0),pt(10,10),pt(10,11)])],false),[]);
  // 同一支撑圆的左右半弧分别背向和侵入开口，不能用整圆包络决定阻挡。
  const arc={...pt(0,7),cxMm:0,cyMm:5,isArc:true,radiusMm:2,clockwise:false};
  const face=island([pt(0,3),arc,pt(-3,7),pt(-3,3)]);
  assert.deepEqual(filmWindows(frames,[face],false),[]);
  arc.clockwise=true;
  assert.deepEqual(filmWindows(frames,[face],false),f.holes);
});

test("严格嵌套在铺铜孔中的无孔岛，仅在后画批次中可以移出开窗求解",()=>{
  const f=frame(),frames=[[f.pts,...f.holes!]];
  const a=island(rect(-3,-3,13,13),[rect(-1,-1,11,11)]),b=island(rect(3,3,5,5));
  assert.deepEqual(filmWindows(frames,[a,b],true),f.holes);
  assert.deepEqual(filmWindows(frames,[a,b],false),[]);
  // 左边恰与母孔重合，不再满足严格内含。
  b.pts=rect(-1,3,5,5);
  assert.deepEqual(filmWindows(frames,[a,b],true),[]);
});

test("负片保持局部分带，不能引入全局清孔",()=>{
  const b=board();
  b.plotNegByLayer[0]=true;
  resolveFilmFrames(b);
  assert.equal(b.gfx.length,4);
  assert.ok(b.gfx.every(x=>!x.filmOuters && !x.holes!.length));
});

// 从正式工程表重新读取，故意打乱物理行序并改图形名，只有轮廓和段序号决定曝光顺序。
test("复合面按表中序号执行完整实填环与清孔，拒绝缺边",()=>{
  const b=board();
  resolveFilmFrames(b);
  let id=0;
  const tables:Record<string,Record<string,string>[]>={};
  const edit={nextId:()=>String(++id),addNode:()=>String(++id),
    table:(n:string)=>({add:(r:Record<string,string>)=>(tables[n]??=[]).unshift(r)})};
  writeGfx({edit,src:b,copper:2,stats:{}} as unknown as WriteCtx);
  assert.deepEqual(tables.area_figure_contour!.map(c=>c.contour_type),["2","1","1","1","1"]);
  tables.area_figure![0]!.figure_name="改名";
  const calls:unknown[]=[];
  const image={appendRegionLpc:()=>calls.push("outer"),addFlashRect:(...v:unknown[])=>calls.push(v)};
  const ctx={proj:{rows:(name:string)=>tables[name]??[]},copperLids:[0,1],planeNegLayerIds:new Set(),
    exportProfile:{vendor:"allegro"},ensure:()=>image} as unknown as GerbvSession;
  renderCompositeEtch(ctx);
  assert.deepEqual(calls,["outer","outer","outer","outer",[5,5,8,8,true]]);
  // 缺一条清除边时要显式报错，不能把框内剩余空域补成实铜。
  tables.area_figure_segment!.shift();
  assert.throws(()=>renderCompositeEtch(ctx),/序号无效/);
});
