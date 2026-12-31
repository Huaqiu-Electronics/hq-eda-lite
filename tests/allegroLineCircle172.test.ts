import assert from "node:assert/strict";
import test from "node:test";
import { readTracks17 } from "../src/allegro/trackScan17.js";
import type { AllegroBoard } from "../src/allegro/types.js";
import { AllegroUnits } from "../src/allegro/units.js";

test("ETCH LINE 按唯一单弧闭链保留整圆描边，排除开放链、定义和歧义",()=>{
  const data=Buffer.alloc(1024);
  const put=(pos:number,...words:number[])=>words.forEach((v,i)=>data.writeUInt32LE(v,pos+4*i));
  put(0,0x140400);
  put(256,0x60014,71,0,7,0,0,72);
  put(384,0x40000201,72,71,71,0,0,100,2000,1000,2000,1000);
  // 中心为 (1000,1000)，半径为 1000，描边起点和终点在圆的最右侧。
  for (let i=428;i<452;i+=8) put(i,0x408f4000,0);
  const read=()=>{
    const board={units:new AllegroUnits(3,1000),copperCount:2,comps:[],nets:[],
      fpDefKeys:new Set([19]),notes:[]} as unknown as AllegroBoard;
    readTracks17(board,data);
    return board.segs;
  };
  const arcs=read();
  assert.equal(arcs.length,1);
  const s=arcs[0]!;
  assert.deepEqual([s.isArc,s.clockwise,s.sourcePathKey,s.sourceKey,s.layerIndex],[true,true,71,72,0]);
  assert.deepEqual([s.x1Mm,s.y1Mm,s.x2Mm,s.y2Mm,s.cxMm,s.cyMm,s.radiusMm,s.widthMm],[2,1,2,1,1,1,1,0.1]);
  // 变更版本、首段、父键、后继、线宽、圆心或对象类别均须拒绝。
  const initial=Buffer.from(data);
  for (const [offset,value] of [[0,0x140500],[280,70],[396,82],[392,0],[408,0],[428,0],
    [268,19],[256,0x60005],[640,0x60014]] as const) {
    put(offset,value);
    if (offset===640) put(644,71);
    assert.equal(read().length,0,String(offset));
    initial.copy(data);
  }
  data.copy(data,640,384,468);
  assert.equal(read().length,0);
});
