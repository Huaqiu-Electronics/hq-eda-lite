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
