import assert from "node:assert/strict";
import test from "node:test";
import { readDrillSymbols172 } from "../src/allegro/drillSymbols172";
import { readPadGeom17 } from "../src/allegro/padGeom17";
import type { AllegroBoard } from "../src/allegro/types";
import { AllegroUnits, kAlgUnitMm } from "../src/allegro/units";

const units = new AllegroUnits(kAlgUnitMm,1000);

test("17.2 单铜槽使用局部起层并停在声明的槽数，阻焊保留固定角色", () => {
  const d = Buffer.alloc(2048), off=128;
  d.writeUInt32LE(0x140401);
  d.writeUInt32LE(0x0300001c,off);
  d.writeUInt32LE(1,off+44);
  // 第二个物理位置即使恰好能解析为常规槽，也在本栈之外。
  for (const pos of [0x3fc,0x48c,0xc0+15*36]) {
    [6,0,700,3800].forEach((v,i)=>d.writeUInt32LE(v,off+pos+4*i));
  }
  const read = () => readPadGeom17(d,off,units,4,new Map());
  assert.deepEqual(read()?.layers.map(l=>l.layerIndex),[3,-2]);
  d.writeUInt32LE(0x0400001c,off);
  assert.equal(read(),null);
  d.writeUInt32LE(0x1c,off);
  assert.deepEqual(read()?.layers.map(l=>l.layerIndex),[0,-2]);
  d.writeUInt32LE(2,off+44);
  assert.deepEqual(read()?.layers.map(l=>l.layerIndex),[0,1,-2]);
});

test("17.2 孔标读取独立样式和工具号，并核对过孔回指及出片位", () => {
  const d = Buffer.alloc(600);
  const board = {units,comps:[],pads:[],gfx:[],vias:[{sourceKey:77,padKey:22}]} as unknown as AllegroBoard;
  const via=256, pad=384;
  d.writeUInt32LE(0x10120033,via);
  d.writeUInt32LE(77,via+4);
  d.writeInt32LE(-2000,via+32);
  d.writeInt32LE(5000,via+36);
  d.writeUInt32LE(22,via+44);
  d.writeUInt32LE(0x1c,pad);
  d.writeUInt32LE(22,pad+4);
  d.writeUInt32LE(300,pad+64);
  [800,800,2,65].forEach((v,i)=>d.writeUInt32LE(v,pad+92+4*i));
  const read = () => {
    readDrillSymbols172(d,via,board,new Set(),0.1);
    return board.drillSymbols;
  };
  assert.deepEqual(read(),[{xMm:-2,yMm:5,diameterMm:0.8,letter:"A",widthMm:0.1}]);
  d.writeUInt32LE(23,via+44);
  assert.deepEqual(read(),[]);
  d.writeUInt32LE(22,via+44);
  d.writeUInt32LE(0x00120033,via);
  assert.deepEqual(read(),[]);
});

test("17.2 多页孔标按实际层跨分别写入，图例外框独立绕孔心旋转",()=>{
  const d=Buffer.alloc(1024), legend=640, stack=496;
  const board={units,comps:[],pads:[],gfx:[],texts:[],copperCount:6,vias:[
    {sourceKey:77,padKey:22,layerFromIndex:0,layerToIndex:5},
    {sourceKey:78,padKey:22,layerFromIndex:0,layerToIndex:1},
  ]} as unknown as AllegroBoard;
  d.writeUInt32LE(0x140404);
  // 两个实例共享同一孔栈，层跨来自实例。两个制片目标都需要保留。
  for (const [i,at] of [256,352].entries()) {
    d.writeUInt32LE(0x10120033,at);
    d.writeUInt32LE(77+i,at+4);
    d.writeInt32LE(2000+i*1000,at+32);
    d.writeUInt32LE(22,at+44);
  }
  d.writeUInt32LE(0x1c,stack);
  d.writeUInt32LE(22,stack+4);
  d.writeUInt32LE(300,stack+64);
  [800,800,2,65].forEach((v,i)=>d.writeUInt32LE(v,stack+92+4*i));
  // NCLEGEND 的图形和实际钻孔互相独立，只在选中 0x307 的页上出图。
  d.writeUInt32LE(93,0xbc);
  d.writeUInt32LE(94,0xc0);
  d.writeUInt32LE(0x0307000c,legend);
  d.writeUInt32LE(94,legend+4);
  d.writeUInt32LE(93,legend+8);
  d.writeUInt32LE(6,legend+20);
  d.writeUInt32LE(3000,legend+44);
  d.writeUInt32LE(1000,legend+48);
  d.writeInt32LE(90000,legend+60);
  readDrillSymbols172(d,256,board,new Set([0x207]),0.1,{drillSpan:[0,5]});
  readDrillSymbols172(d,256,board,new Set([0x307]),0.2,{drillSpan:[0,1],fabSheet:1});
  assert.deepEqual(board.drillSymbols!.map(t=>[t.xMm,t.fabSheet??0,t.widthMm]),[[2,0,0.1],[3,1,0.2]]);
  assert.equal(board.gfx.length,1);
  assert.equal(board.gfx[0]!.fabSheet,1);
  const p=board.gfx[0]!.pts[0]!;
  assert.deepEqual([units.mmToRaw(p.xMm),units.mmToRaw(p.yMm)],[-500,1500]);
});
