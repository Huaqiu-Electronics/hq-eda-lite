import test from "node:test";
import assert from "node:assert/strict";
import { AllegroUnits } from "../src/allegro/units.js";
import { readPads17 } from "../src/allegro/padScan17.js";
import type { AllegroBoard } from "../src/allegro/types.js";

function readPins172() {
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
  readPads17(board,bytes,new Map([[900,"LAND"],[901,"1"],[902,"2"],[903,"3"]]));
  return board.pads;
}

test("17.2 uses placed pin membership, never local coordinates or track keys for ownership",()=>{
  const pads=readPins172();
  assert.deepEqual(pads.map(p=>[p.refdes,p.number,p.sourceDefKey,p.sourceInstKey,p.sourcePinKey,p.xMm]),[
    ["U1","1",88,77,101,-0.089],["U1","2",88,77,102,0.089],["U2","3",89,78,103,0],
  ]);
});
