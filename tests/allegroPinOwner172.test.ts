import test from "node:test";
import assert from "node:assert/strict";
import { AllegroUnits } from "../src/allegro/units.js";
import { readObjects17 } from "../src/allegro/objects17.js";
import { readPads17 } from "../src/allegro/padScan17.js";
import type { AllegroBoard } from "../src/allegro/types.js";

function readPins172(configure?: (bytes: Buffer) => void) {
  const bytes=Buffer.alloc(2600);
  const put=(at:number,...words:number[])=>words.forEach((v,i)=>bytes.writeUInt32LE(v>>>0,at+i*4));
  const board={ magic:0x140401,units:new AllegroUnits(3,1000),nets:[],notes:[],copperCount:2,
    comps:[{key:77,definitionKey:88,refdes:"U1",xMm:1,yMm:1,angleDeg:0,onBottom:false,layerIndex:-1},
           {key:78,definitionKey:89,refdes:"U2",xMm:3,yMm:3,angleDeg:0,onBottom:false,layerIndex:-1}]
  } as unknown as AllegroBoard;
  put(0,board.magic);
  put(128,0x1c,1234,0,900,0,0,0,2,1,0,0x10001,1);
  put(128+0x3fc,6,0,800,900);
  // +16 为有符号局部 X。正坐标恰好与另一个封装键相同，+28 又恰好与栈键相同。
  put(1400,13,101,901,88,-89,100,1234,1234);
  put(1460,13,102,902,101,89,100,1234,1234);
  put(1520,13,103,903,102,0,100,1234,1234);
  // +32 是连接对象。即使与另一个 PIN 键碰撞也不能替代 +36。
  put(1700,0xc0032,201,202,0,0,0,0,77,103,101);
  put(1800,0xc0232,202,77,0,0,0,0,77,0,102);
  put(1900,0xc0032,203,78,0,0,0,0,78,0,103);
  configure?.(bytes);
  readPads17(board,bytes,new Map([[900,"LAND"],[901,"1"],[902,"2"],[903,"3"]]));
  return board.pads;
}

test("17.2 uses placed pin membership, never local coordinates or track keys for ownership",()=>{
  const pads=readPins172();
  assert.deepEqual(pads.map(p=>[p.refdes,p.number,p.sourceDefKey,p.sourceInstKey,p.sourcePinKey,p.xMm]),[
    ["U1","1",88,77,101,-0.089],["U1","2",88,77,102,0.089],["U2","3",89,78,103,0],
  ]);
});

test("17.2 resolves one registered PIN stack through its placed owner only", () => {
  const keys = (owner: number, stack=1234, offset=2100, duplicate=false) => readPins172(bytes => {
    bytes.writeUInt32LE(500, 1400+24);
    // +28 仍保存另一个可读的栈键，不能在 +24 缺失时借用。
    [0x2f,500,stack,owner].forEach((word,i) => {
      if (offset+4*i+4 <= bytes.length) bytes.writeUInt32LE(word, offset+4*i);
    });
    if (duplicate) bytes.copy(bytes, 2200, offset, offset+16);
  }).map(p => p.sourcePinKey);
  assert.deepEqual(keys(201), [101,102,103]);
  assert.deepEqual(keys(202), [102,103]);
  assert.deepEqual(keys(201,500), [102,103]);
  assert.deepEqual(keys(201,1234,2100,true), [102,103]);
  assert.deepEqual(keys(201,1234,2588), [102,103]);
});

test("17.2 NET 从板头抵达具名尾网，拒绝伪尾项、重键、断链和循环", () => {
  const data = Buffer.alloc(0x400);
  const put = (at: number, ...words: number[]) => words.forEach((v,i) => data.writeUInt32LE(v,at+4*i));
  put(0,0x140400);
  put(0x64,99,11);
  // 按键访问，与文件内存放次序无关。另一个伪尾项不能获得电气归属。
  put(0x100,0x1b,12,99,2);
  put(0x180,0x21b,11,12,1);
  put(0x200,0x21b,13,99,3);
  const names = new Map([[1,"VBUS"],[2,"RETURN"],[3,"X"]]);
  const read = () => readObjects17(data,0x100,names,new AllegroUnits()).nets;
  assert.deepEqual(read().map(n=>n.name),["VBUS","RETURN"]);
  for (const next of [0,11,15]) {
    put(0x108,next);
    assert.throws(read,/NET 链/);
  }
  put(0x108,99);
  put(0x280,0x1b,12,99,2);
  assert.throws(read,/NET 链/);
});

// 和 0x0005 同一槽布局。只有通过 SYMBOL 引用的栈才会生成实例。
test("17.2 的 0x0105 从分层槽取普通盘，未登记模式和无引用定义不出盘",()=>{
  const read=(mode:number)=>readPins172(data=>{
    data.writeUInt32LE(mode,128+32);
    data.writeUInt32LE(500,128+64);
    data.writeUInt32LE(2,128+44);
    for (const off of [128+0x3fc,128+0x3fc+0x90]){
      data.writeUInt32LE(2,off);
      data.writeUInt32LE(800,off+8);
      data.writeUInt32LE(800,off+12);
    }
    data.writeUInt32LE(0,1800+36);
  });
  const pads=read(0x105);
  assert.deepEqual(pads.map(p=>p.number),["1","3"]);
  assert.equal(pads[0]!.drillMm,0.5);
  assert.deepEqual(pads[0]!.layerGeometries.filter(l=>l.layerIndex>=0).map(l=>[l.layerIndex,l.sizeXMm]),[[0,0.8],[1,0.8]]);
  assert.deepEqual(read(0x205),[]);
});
