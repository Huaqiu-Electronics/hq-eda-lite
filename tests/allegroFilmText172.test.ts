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
  function labels(use=[true,false,true]){
    const board={magic:data.readUInt32LE(0),units:new AllegroUnits(3,1000),notes:[],copperCount:3,
      filmOutlineByLayer:use,fpDefKeys:new Set(),boardSubNames:[]} as unknown as AllegroBoard;
    readTexts(board,data);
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
