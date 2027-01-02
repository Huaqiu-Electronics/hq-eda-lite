import { projectFilms172 } from "../src/allegro/films172.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readTexts } from "../src/allegro/textScan.js";
import { AllegroUnits } from "../src/allegro/units.js";
import type { AllegroBoard } from "../src/allegro/types.js";

// 板头从属性到普通板框字。板级 SHAPE 另有一条属性链，持有带状态的 ETCH 字。
function fixture() {
  const data = Buffer.alloc(1600);
  function put(at:number,...words:number[]) {
    words.forEach((v,i)=>data.writeUInt32LE(v>>>0,at+i*4));
  }
  put(0,0x140400);
  put(0x54,10,11);
  put(0x8c,20,21);
  put(200,0x80036,100,0,0,1);
  put(240,2000,1200,100,0,0,150);
  put(320,0xb070028,11,10,10);
  put(368,31);
  put(416,3,31,32,11);
  put(448,3,21,22,20);
  // 两种正文共用坐标。板框字必须按被选铜片展开。
  put(512,0xfd010030,22,20,20,0,0x10001,0,40,0,0,5000,1000);
  put(576,0x1060030,32,11,11,0,0x10001,0,41,0,0,5000,1000,0,90000);
  put(640,0xfd010031,40,22,5000,1000,0x20000,65);
  put(700,0x1060231,41,32,5000,1000,0x20000,66);
  function labels(use=[true,false,true], widths=new Map<string, number>()){
    const board={magic:data.readUInt32LE(0),units:new AllegroUnits(3,1000),notes:[],copperCount:3,
      filmOutlineByLayer:use,fpDefKeys:new Set(),boardSubNames:["TOP"],layerNames:["TOP","MID","BOTTOM"]} as unknown as AllegroBoard;
    readTexts(board,data,widths);
    return board.texts.filter(t=>t.use==="etch");
  }
  return {put,labels};
}

test("17.2 SHAPE 持有的状态正文核验归属并按 FontDef 出片，板框字只落选定铜片",()=>{
  const {labels}=fixture();
  assert.deepEqual(labels().map(t=>[t.text,t.copperLayer,t.angleDeg,t.strokeMm]),
    [["B",1,90,0.15],["A",0,0,0.15],["A",2,0,0.15]]);
  assert.deepEqual(labels([false,false,false]).map(t=>t.text),["B"]);
});

// 父链、子链、正文回指、原点或层号损坏时，不得从定义或孤立正文补字。
test("17.2 无效 SHAPE 和正文链不能污染独立板级字",()=>{
  for (const [at,value] of [[328,11],[332,77],[424,31],[428,88],[584,22],[588,99],
                              [700,0x2060231],[708,99],[712,5001],[716,0]] as const) {
    const {put,labels}=fixture();
    put(at,value);
    assert.deepEqual(labels().map(t=>t.text),["A","A"]);
  }
  const {put,labels}=fixture();
  put(800,0x1060231,41,32,5000,1000,0x20000,66);
  assert.deepEqual(labels().map(t=>t.text),["A","A"]);
  put(456,21);
  assert.deepEqual(labels(),[]);
});

// 物理层名称与 BOARD 自定义子类名允许重复。该字未出现在被选胶片的成员表。
test("17.2 同名 BOARD 字不能随 ETCH 发布",()=>{
  const {put,labels}=fixture();
  put(800,0x10030,50,20,20,0,0x10001,0,51,0,0,1000,2000);
  put(864,0x10031,51,50,1000,2000,0x20000,67);
  put(520,50);
  assert.deepEqual(labels().map(t=>t.text),["B","A","A"]);
});

test("17.2 双零笔宽不落铜，正值字块、正值胶片和未声明胶片独立处理",()=>{
  const {put,labels}=fixture();
  const widths=new Map([["ETCH/0",0],["ETCH/1",0],["ETCH/2",0.2]]);
  assert.equal(labels(undefined,widths).length,3);
  // 同一个板框字被两张片选中，只有一张片提供了笔宽。
  put(260,0);
  assert.deepEqual(labels(undefined,widths).map(t=>[t.text,t.copperLayer,t.strokeMm]),[["A",2,0.2]]);
  widths.delete("ETCH/1");
  assert.deepEqual(labels(undefined,widths).map(t=>t.text),["B","A"]);
});

test("17.2 位号按父键排除封装模板，保留相同正文和原点附近的实例", () => {
  const data = Buffer.alloc(1100);
  const put = (at:number,...words:number[]) => words.forEach((v,i)=>data.writeUInt32LE(v>>>0,at+4*i));
  put(0,0x140400);
  put(200,0x80036,100,0,0,1);
  put(240,2000,1200,100,0,0,150);
  // 实例正文与模板相同，仅父键和坐标不同。定义在远处也应排除。
  for (const [j,owner] of [81,82].entries()) {
    const code = j ? 0xfd0d : 0xfb0d;
    const base = 320 + j*240;
    const label = (at:number, key:number, parent:number, x:number) => {
      put(at,code*65536+0x30,key,0,parent,0,0x10001,0,key+100,0,0,x,500);
      put(at+64,code*65536+0x31,key+100,key,x,500,0x30000,0x3152);
    };
    label(base,owner,90,100000);
    label(base+120,owner+10,91,500);
  }
  const board = {magic:0x140400, units:new AllegroUnits(3,1000), notes:[], copperCount:2,
    filmOutlineByLayer:[false,false], fpDefKeys:new Set([90])} as unknown as AllegroBoard;
  readTexts(board,data);
  assert.deepEqual(board.texts.map(t=>[t.text,t.use,t.xMm]), [["R1","silk",0.5],["R1","assembly",0.5]]);
});

test("17.2 图形阻焊片只排除同面 PIN 和 VIA 阻焊槽，错面和断链不改变图层", () => {
  function slots(codes:number[], invalid=false) {
    const b = Buffer.alloc(768);
    const put = (at:number,...words:number[]) => words.forEach((v,i)=>b.writeUInt32LE(v>>>0,at+4*i));
    put(0,0x140400);
    put(0xac,60,61);
    put(256,0x1000038,61,60,62);
    put(320,0x39,62,invalid ? 90 : 61,63);
    codes.forEach((c,i)=>put(384+16*i,(c<<16)|0x3a,63+i,i+1===codes.length ? 62 : 64+i));
    const stack = () => ({ layerGeometries:[0,-1,-2,-3,-4].map(layerIndex=>({layerIndex})) });
    const board = { units:new AllegroUnits(3,1000), copperCount:2, comps:[], pads:[stack()],
      vias:[stack()], texts:[], gfx:[], filmOutlineByLayer:[false,false] } as unknown as AllegroBoard;
    projectFilms172(b,192,board);
    return [board.pads[0]!,board.vias[0]!].map(p=>p.layerGeometries.map(l=>l.layerIndex));
  }
  const top = [0xee01,0xf409,0xea01], all = [0,-1,-2,-3,-4];
  assert.deepEqual(slots(top), [[0,-2,-3,-4],[0,-2,-3,-4]]);
  assert.deepEqual(slots([0xed01,0xf309,0xea01]), [[0,-1,-3,-4],[0,-1,-3,-4]]);
  // 异面、额外成员、组回指异常都不能推导出不含 PIN 的制片声明。
  assert.deepEqual(slots([0xed01,0xf409,0xea01]),[all,all]);
  assert.deepEqual(slots([...top,0xfd0c]),[all,all]);
  assert.deepEqual(slots(top,true),[all,all]);
});

test("17.2 空制片链按面读取板级丝印，损坏的非空制片链不启用默认笔径", () => {
  function draw(root:number, head:number) {
    const data=Buffer.alloc(512);
    const put=(at:number,...v:number[])=>v.forEach((x,i)=>data.writeUInt32LE(x,at+4*i));
    put(0,0x140400);
    put(0xac,root,head);
    put(0x5c,91,92);
    // 正面为零宽，背面显式指定 0.2 mm。两个 LINE 共用板级哨兵。
    put(208,0xf1010014,92,94,91,0,0,93);
    put(256,21,93,92,92,0,0,0,1000,1000,2000,1000);
    put(320,0xf0010014,94,91,91,0,0,95);
    put(368,21,95,94,94,0,0,200,2000,1000,2000,2000);
    const board={units:new AllegroUnits(3,1000),copperCount:2,comps:[],pads:[],vias:[],
      texts:[],gfx:[],filmOutlineByLayer:[false,false]} as unknown as AllegroBoard;
    projectFilms172(data,192,board);
    return board.gfx.map(g=>[g.use,g.onBottom,g.widthMm]);
  }
  assert.deepEqual(draw(60,0),[["silk",false,0.1],["silk",true,0.2]]);
  assert.deepEqual(draw(60,61),[]);
  assert.deepEqual(draw(0,0),[]);
});
