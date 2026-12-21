import assert from "node:assert/strict";
import test from "node:test";
import { NativeIndex } from "../src/allegro/objects";
import { createPadReader } from "../src/allegro/padScan";
import { readThermalFigures } from "../src/allegro/thermalFigures16";
import { resolveThermalPins, ringContainsPin } from "../src/allegro/thermalConnection";
import { emptyPt, type AllegroBoard } from "../src/allegro/types";
import { AllegroUnits } from "../src/allegro/units";
import { thermalRegions } from "../src/export/gerbvThermal";
import type { ProjectTables } from "../orm";
import type { GerbvImage } from "../src/export/gerbvNative";

const units = new AllegroUnits(3,1000);
test("Native16 的末层 Thermal 和 AntiPad 在 Regular 之前，记录不越界", () => {
  for (const [magic, offset] of [[0x130c03,112 + 11*28],[0x131504,116 + 12*28]]) {
    // 缓冲区恰好在 Regular 的最后一个引用后结束。
    const at = 128, reg = at + offset!;
    const data = Buffer.alloc(reg + 24);
    data.writeUInt32LE(magic!, 0);
    data.writeUInt32LE(0x1c, at);
    data.writeUInt32LE(90, at+4);
    data.writeUInt32LE(91, at+12);
    data.writeUInt32LE(1<<16, at+48);
    // 独立长圆避让槽短于普通盘，不能被尺寸过滤丢弃。
    for (const [pos,type,w,h] of [[reg-56,12,900,1300],[reg-28,2,1200,1200],[reg,2,1500,1500]]) {
      data.writeUInt32LE(type!,pos!);
      data.writeUInt32LE(w!,pos!+4);
      data.writeUInt32LE(h!,pos!+8);
    }
    const index = new NativeIndex(data,new Map([[91,"stack"]]),at);
    const layer = createPadReader(index,units).read(90).layers[0]!;
    assert.equal(layer.sizeXMm,1.5);
    assert.equal(layer.thermalSizeXMm,1.2);
    assert.deepEqual(layer.antipad,{fig:11,w:0.9,h:1.3,x:0,y:0});
  }
});

/** 构造两个独立的原生整圆。子形和子段分别以所属定义和所属形状终止。 */
function symbol() {
  const data = Buffer.alloc(512);
  const word = (i:number,v:number) => data.writeUInt32LE(v,i);
  word(0,43); word(4,80); word(8,91);
  for (let i=0;i<2;i++) {
    const a=80+i*80, e=256+i*80;
    word(a,i ? 0x60228 : 0x60028); word(a+4,100+i);
    word(a+8,i ? 80 : 101); word(a+12,80); word(a+32,200+i);
    word(e,0x40000001); word(e+4,200+i); word(e+8,100+i); word(e+12,100+i);
    word(e+24,100+i*300); word(e+32,100+i*300);
    // Cadence 以高字在前、每个字小端的顺序存放 IEEE 双精度。
    for (const [j,value] of [i*300,0,100].entries()) {
      const bytes=Buffer.alloc(8);
      bytes.writeDoubleLE(value);
      word(e+40+j*8,bytes.readUInt32LE(4)); word(e+44+j*8,bytes.readUInt32LE(0));
    }
  }
  return data;
}

test("热符号保留所有整圆弧，拒绝错误引用、重键、开环和部分链", () => {
  const data = symbol();
  const read = readThermalFigures(data,units,0);
  const rings=read(100,91)!;
  assert.deepEqual(rings.map(r=>r.length),[5,5]);
  assert.ok(rings.every(r=>r.slice(1).every(p=>p.isArc && p.clockwise && p.radiusMm===0.1)));
  assert.equal(read(100,92),undefined);
  // 最后一环损坏时，第一环也不得作为完整符号返回。
  for (const [at,v] of [[172,81],[168,100],[348,100],[368,401],[344,201]]) {
    const bad = symbol();
    bad.writeUInt32LE(v!,at!);
    assert.equal(readThermalFigures(bad,units,0)(100,91),undefined);
  }
  assert.equal(readThermalFigures(Buffer.concat([data,data]),units,0)(100,91),undefined);
});

test("同栈引脚分别按岛、内孔、网络和负片极性选择，边界未决", () => {
  const rect = (r:number) => [[-r,-r],[r,-r],[r,r],[-r,r]].map(([x,y]) =>
    ({...emptyPt(),xMm:x!,yMm:y!}));
  // 共用对象可暴露错误的原地修改，第二岛覆盖第一岛的孔心。
  const shared = {layerIndex:1,thermal:{key:100,rings:[rect(1)]},antipad:{fig:2}};
  const pins = [[0,"A"],[2,"A"],[4,"A"],[2,"B"],[3,"A"]].map(([xMm,netName]) =>
    ({xMm,yMm:0,netName,boardLevel:true,drillMm:1,layerGeometries:[shared]}));
  const board = {pads:pins,comps:[],plotNegByLayer:[false,true],pours:[
    {layerIndex:1,netName:"A",pts:rect(3),holes:[rect(1)]},
    {layerIndex:1,netName:"A",pts:rect(0.5),holes:[]},
  ]} as unknown as AllegroBoard;
  resolveThermalPins(board);
  assert.deepEqual(board.pads.map(p=>{
    const l=p.layerGeometries[0]!;
    return l.thermalConnected ? "T" : l.antipadActive ? "A" : "?";
  }),["T","T","A","A","?"]);
  assert.equal(ringContainsPin(rect(3),3000000,0),undefined);
  assert.ok(!("thermalConnected" in shared));
  board.plotNegByLayer[1]=false;
  board.pads[0]!.layerGeometries=board.pads[4]!.layerGeometries;
  resolveThermalPins(board);
  assert.equal(board.pads[0]!.layerGeometries[0],shared);
});

test("负片长圆只按正式槽的两轴、位置和引脚方向投影", () => {
  const rows = {
    object_node:[{id:"1",object_id:"s"},{id:"2",object_id:"g",parent_node_id:"1"}],
    pad_geometry:[{id:"g",layer_id:"2",pad_use_type:"3",geometry_type:"4",
      width_mm:"4000000",height_mm:"1200000",offset_x_mm:"500000"}],
  };
  const render = thermalRegions({rows:(k:keyof typeof rows)=>rows[k]??[]} as unknown as ProjectTables);
  // 先镜像，再旋转，局部 X 偏移最终落在负 Y 方向。
  const calls:unknown[][]=[];
  const img = {addFlashObround:(...args:unknown[])=>calls.push(args)} as unknown as GerbvImage;
  assert.equal(render(img,"s",1,0,0,90,true),false);
  assert.ok(render(img,"s",2,1000000,2000000,90,true));
  assert.deepEqual(calls,[[1,1.5,1.2,4,false]]);
});
