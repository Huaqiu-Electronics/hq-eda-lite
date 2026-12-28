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
