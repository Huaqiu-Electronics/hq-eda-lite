import assert from "node:assert/strict";
import test from "node:test";
import { unionContactRings } from "../src/allegro/contactRings";
import { resolvePourOrder } from "../src/allegro/pourOrder";
import { etchCircle } from "../src/allegro/polyScan";
import { voidCircle } from "../src/allegro/ring16";
import { AllegroUnits } from "../src/allegro/units";
import { writePours } from "../src/allegro/write/pours";
import type { AllegroBoard, AllegroPoly } from "../src/allegro/types";
import type { WriteCtx } from "../src/allegro/write/context";
import { GERBER_EXPORT_PROFILES } from "../src/export/gerberExportProfile";
import { renderGerbvCopperPours } from "../src/export/gerbvCopperPours";
import type { GerbvSession } from "../src/export/gerbvSession";

// 内外圆、层、分支和接点均可独立改变，不使用样板键或出片参数。
function fixture() {
  const units=new AllegroUnits(3,1000);
  const data=Buffer.alloc(320);
  const put=(at:number,n:number)=>data.writeUInt32LE(n,at);
  const pours:AllegroPoly[]=[];
  for (const [i,key] of [7,8].entries()) {
    const pos=80*i;
    put(pos,0x60228); put(pos+4,key); put(pos+12,19); put(pos+32,70);
    const pts=etchCircle({next:key,parent:key,fileOff:0,isArc:true,exactRadius:true,
      sx:5000,sy:1000,ex:5000,ey:1000,centerX:2000,centerY:1000,radiusMm:3,width:0,clockwise:false},key,units)!;
    pours.push({sourceKey:key,layerIndex:0,netName:"V",pts,holes:[voidCircle(2,1,1,0)]});
  }
  put(160,0x60009); put(164,70); put(188,8); put(200,7);
  const board={units,copperCount:2,pours,plotNegByLayer:[false,false],
    notes:[],outlines:[],filmOutlines:[]} as unknown as AllegroBoard;
  return {board,data,put};
}

/** 从导入器写入工程表，再检查两种胶片顺序下的实际区域与清除指令。 */
function artwork(board:AllegroBoard,late=false) {
  let id=0;
  const rows: Record<string,Record<string,string>[]> = {};
  const edit={nextId:()=>String(++id),addNode:()=>String(++id),
    table:(name:string)=>({add:(r:Record<string,string>)=>(rows[name]??=[]).push(r)})};
  writePours({edit,src:board,copper:2,stats:{notes:[]},nets:{netIdByName:new Map([["V",1]])}} as unknown as WriteCtx);
  const calls:unknown[]=[];
  const img={appendRegionLpc:(v:unknown)=>calls.push(v),addFlashCircle:(...v:unknown[])=>calls.push(v)};
  const lid=Number(rows.copper_pour![0]!.layer_id);
  renderGerbvCopperPours({
    proj:{rows:(name:string)=>rows[name]??[]}, copperLids:[lid],
    planeLayerIds:new Set(),planeNegLayerIds:new Set(),altiumNegPlaneIds:new Set(),viaSuppressLayerIds:new Set(),
    etchAfterPadsLayerIds:new Set(late?[lid]:[]),netNameById:new Map(),altiumSplitIslandsByLid:new Map(),
    exportProfile:GERBER_EXPORT_PROFILES.allegro,ensure:()=>img,tBench:process.hrtime.bigint(),
  } as unknown as GerbvSession);
  return {calls,rows};
}

test("双向接点的同一环带按最低点顺时针曝光，BASE 保留原弧",()=>{
  const {data,board}=fixture();
  unionContactRings(data,0,board);
  assert.equal(board.pours.length,1);
  const {calls,rows}=artwork(board);
  const turns=rows.copper_pour_segment!.filter(s=>s.segment_type==="3");
  assert.deepEqual(turns.map(s=>[s.x1,s.y1,s.sweep_angle_deg].map(Number)),[[5000000,1000000,360],[2000000,-2000000,-360]]);
  assert.deepEqual(calls,[[{t:"L",x:2,y:-2},{t:"A",x:2,y:-2,cx:2,cy:1,cw:true}],[2,1,2,true]]);
});

// 破坏任一必要条件均保留两岛，包括仅差一个源单位的内径。
test("接点、分支、层、静态归属或精确支撑圆不符时保留独立实例",()=>{
  for (const change of [
    ({put})=>put(188,9),({put})=>put(32,71),({put})=>put(92,21),({put})=>put(52,52),
    ({put})=>put(20,0x1000),({put})=>put(160,0x1060009),({data})=>data.copy(data,216,160,208),
    ({board})=>board.pours[1]!.sourceBaseKey=99,({board})=>board.plotNegByLayer[0]=true,
    ({board})=>board.pours[1]!.holes=[voidCircle(2,1,1.001,0)],
    ({board})=>board.pours[1]!.pts[2]!.singleCircle=false,
    ({board})=>board.pours[1]!.netName="G",({board})=>board.pours[1]!.holes=[],
  ] as Array<(item:ReturnType<typeof fixture>)=>unknown>) {
    const item=fixture();
    change(item);
    unionContactRings(item.data,0,item.board);
    assert.equal(item.board.pours.length,2);
    assert.ok(item.board.pours.every(p=>!p.sourceOuter));
  }
});

test("同层连续 CLEAR 只闪一次，两个独立无孔岛只在各自时序画一次",()=>{
  for (const late of [false,true]) {
    const {board}=fixture();
    board.pours.push(...board.pours.map(p=>({...p,holes:[]})));
    const {calls,rows}=artwork(board,late);
    // 两个原孔独立保存在各自 BASE 和 ACTUAL 下，只有同一批次的清除指令合并。
    assert.equal(rows.copper_pour_contour!.filter(c=>c.contour_type==="2").length,4);
    assert.equal(calls.length,5);
    // 无孔岛与同网整圆 VOID 相交，两种胶片顺序都在合并后的 CLEAR 之后各画一次。
    assert.deepEqual(calls[2],[2,1,2,true]);
  }
  const {board}=fixture();
  board.pours[1]!.holes=[voidCircle(2,1,1.001,0)];
  assert.equal(artwork(board).calls.length,4);
});

// 两个区域都有同一圆孔时只消除跨区重复，不合并某一源区内的独立孔记录。
test("同一 ACTUAL 内多次声明的同位开窗保留重数，与区域遍历顺序无关",()=>{
  for (const pos of [0,1]) {
    const {board}=fixture();
    board.pours[pos]!.holes.push(voidCircle(2,1,1,0));
    assert.deepEqual(artwork(board).calls.slice(2),[[2,1,2,true],[2,1,2,true]]);
  }
});

// 两个实心圆也可能在同一接点互指。若其中一端经 +52 另有归属，两次暗曝光均有来源。
test("同一接点的无孔圆仍按两个实例绘制",()=>{
  const {board,data,put}=fixture();
  put(52,99);
  for (const p of board.pours) p.holes=[];
  unionContactRings(data,0,board);
  assert.equal(board.pours.length,2);
  // 同时触发后画 ETCH，验证首次处理时只入队，不会再追加两次相同的暗曝光。
  const {calls}=artwork(board,true);
  assert.equal(calls.length,2);
  assert.deepEqual(calls[0],calls[1]);
});

// 同层另一铜区的孔内还有独立实心岛。它既不要求同网，也不需要先经过 CONTACT 合并。
function nested() {
  const {board}=fixture();
  const [outer,island]=board.pours;
  outer!.holes=[voidCircle(2,1,4,0)];
  outer!.pts=etchCircle({next:7,parent:7,fileOff:0,isArc:true,exactRadius:true,
    sx:7000,sy:1000,ex:7000,ey:1000,centerX:2000,centerY:1000,radiusMm:5,width:0,clockwise:false},7,board.units)!;
  island!.netName="";
  island!.holes=[];
  return board;
}

test("同心实心岛按导入次序在清孔之后曝光一次，原始记录顺序和整层时序不影响结果",()=>{
  for (const late of [true,false]) for (const reverse of [true,false]) {
    const board=nested();
    if (reverse) board.pours.reverse();
    const {calls,rows}=artwork(board,late);
    assert.deepEqual(rows.copper_pour!.map(p=>JSON.parse(p.properties_json!).pour_order),reverse?[1,0]:[0,1]);
    assert.equal(calls.length,3);
    assert.deepEqual(calls[1],[2,1,8,true]);
    assert.deepEqual(calls[2],[{t:"L",x:5,y:1},{t:"A",x:5,y:1,cx:2,cy:1,cw:false}]);
  }
});

test("非严格包含、热桥、非原生弧、负片或仅 BASE 孔均不建立次序",()=>{
  for (const change of [
    (o,i)=>i.layerIndex=1, (o,i,b)=>b.plotNegByLayer[0]=true,
    o=>o.holes=[voidCircle(2,1,3,0)], o=>o.holes=[voidCircle(2,1,2.999,0)],
    o=>o.holes=[voidCircle(2.001,1,4,0)], o=>o.holes=[voidCircle(2,1,4,0.001)],
    o=>o.holes[0]![2]!.isArc=false, o=>o.holes[0]![3]!.xMm+=0.001,
    o=>{o.sourceHoles=o.holes;o.holes=[];}, (o,i)=>i.pts[2]!.singleCircle=false,
    (o,i)=>i.holes=[voidCircle(2,1,1,0)],
  ] as Array<(outer:AllegroPoly,island:AllegroPoly,board:AllegroBoard)=>unknown>) {
    const board=nested();
    change(board.pours[0]!,board.pours[1]!,board);
    assert.deepEqual([...resolvePourOrder(board)],[0,0]);
  }
});

test("同网无孔岛与另一铜区整圆 VOID 相交时清孔后再曝光",()=>{
  const {board}=fixture();
  const [outer,island]=board.pours;
  outer!.holes=[voidCircle(2,1,1.5,0)];
  outer!.pts=etchCircle({next:7,parent:7,fileOff:0,isArc:true,exactRadius:true,
    sx:7000,sy:1000,ex:7000,ey:1000,centerX:2000,centerY:1000,radiusMm:5,width:0,clockwise:false},7,board.units)!;
  island!.holes=[];
  island!.pts=[
    {xMm:2,yMm:1,isArc:false,cxMm:0,cyMm:0,radiusMm:0,clockwise:false,widthMm:0},
    {xMm:4,yMm:1,isArc:false,cxMm:0,cyMm:0,radiusMm:0,clockwise:false,widthMm:0},
    {xMm:4,yMm:3,isArc:false,cxMm:0,cyMm:0,radiusMm:0,clockwise:false,widthMm:0},
    {xMm:2,yMm:3,isArc:false,cxMm:0,cyMm:0,radiusMm:0,clockwise:false,widthMm:0},
    {xMm:2,yMm:1,isArc:false,cxMm:0,cyMm:0,radiusMm:0,clockwise:false,widthMm:0},
  ];
  assert.deepEqual([...resolvePourOrder(board)],[0,1]);
  island!.netName="G";
  assert.deepEqual([...resolvePourOrder(board)],[0,0]);
});
