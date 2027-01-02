import assert from "node:assert/strict";
import test from "node:test";
import { readVias17 } from "../src/allegro/viaScan17";
import { AllegroUnits } from "../src/allegro/units";
import type { AllegroBoard } from "../src/allegro/types";

import { bottomDrillMask172, drillMaskLayers172 } from "../src/allegro/padGeom17";

test("17.2 背钻开窗须验证实例、层跨和独立孔栈槽", () => {
  const data=Buffer.alloc(768), pad=64, slot=pad+192+9*36;
  const board={magic:0x140400,units:new AllegroUnits(3,1000),copperCount:6,
    manufacturingSubNames:["NCBACKDRILL-6-4"]} as unknown as AllegroBoard;
  [47,10,11,12,6,0,3*256].forEach((n,i)=>data.writeUInt32LE(n,i*4));
  data.writeUInt32LE(28,pad); data.writeUInt32LE(11,pad+4);
  data.writeUInt32LE(2,slot); data.writeUInt32LE(900,slot+8); data.writeUInt32LE(900,slot+12);
  const size=bottomDrillMask172(data,board,0,pad,12);
  assert.equal(size,board.units.rawToMm(900));
  assert.equal(bottomDrillMask172(data,board,0,pad,13),0);
  data.writeUInt32LE(2*256,24);
  assert.equal(bottomDrillMask172(data,board,0,pad,12),0);
  // 同一栈的其余孔保持原开窗，不把引脚的对侧开窗借给过孔。
  const stock=[{layerIndex:-2,sizeXMm:0.4,sizeYMm:0.4,figType:2,outline:[]}];
  assert.equal(drillMaskLayers172(stock,size).length,1);
  assert.equal(drillMaskLayers172(stock,size,true).find(x=>x.layerIndex===-1)?.sizeXMm,size);
  assert.equal(stock[0]!.sizeXMm,0.4);
});

test("Native17 只按 VIA 父键排除模板，同坐标、空网和有属性的板级孔仍保留", () => {
  const board = {units:new AllegroUnits(3,1000),comps:[],nets:[],notes:[],
    copperCount:2,fpDefKeys:new Set([77])} as unknown as AllegroBoard;
  // 四条有效实例共用栈键 30，第五条实例的栈键 31 没有 0x1c 定义。
  const bytes = Buffer.alloc(440);
  // +8 引用同链记录或父键，不能据此决定过孔归属。
  [77,0,98,77].forEach((owner,i)=>{
    const at=i*80;
    bytes.writeUInt32LE(0x80120233,at);
    bytes.writeUInt32LE(i+10,at+4);
    bytes.writeUInt32LE(i===1 ? 77 : 10,at+8);
    bytes.writeUInt32LE(owner,at+12);
    bytes.writeUInt32LE(30,at+44);
  });
  // 无真实焊盘栈的记录即使落在板框内，也不能按默认直径发布。
  bytes.writeUInt32LE(0x80120233,320);
  bytes.writeUInt32LE(14,324);
  bytes.writeUInt32LE(98,332);
  bytes.writeUInt32LE(31,364);
  // 共享栈键必须能在文件尾找到对应的 0x1c 记录。
  bytes[400]=0x1c;
  bytes.writeUInt32LE(30,404);
  // 空父键及非 FDEF 父键都保持实例身份，两个定义成员均排除。
  assert.deepEqual(readVias17(board,bytes).map(v=>v.sourceKey),[11,12]);
  assert.match(board.notes[0]!,/definition_only=2/);
  assert.match(board.notes[0]!,/unresolved_pad=1/);
});
