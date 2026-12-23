import assert from "node:assert/strict";
import test from "node:test";
import { readDrillSymbols16 } from "../src/allegro/drillSymbols16";
import { mmToStore } from "../src/allegro/layers";
import { fabricationPages16, type OutlineFilm16 } from "../src/allegro/silkFilm16";
import { rectangle } from "../src/allegro/filmShapes16";
import { NativeIndex } from "../src/allegro/objects";
import type { AllegroBoard } from "../src/allegro/types";
import { AllegroUnits } from "../src/allegro/units";

// 合成孔栈只有一个 VIA 实例。直接指定源坐标，避免受板框、密度或周围对象影响。
function sample(style: number, code: number, dx = 80, dy = 80, edit?: (d: Buffer) => void,
                units = new AllegroUnits(3,1), page?: OutlineFilm16) {
  const d = Buffer.alloc(768);
  const put = (at: number, v: number) => d.writeUInt32LE(v >>> 0, at);
  put(200, 0x10120033);
  put(204, 50);
  put(224, -100);
  put(228, 20);
  put(236, 51);
  put(340, 0x1c);
  put(344, 51);
  put(352, 52);
  put(356, 20);
  put(364, dx);
  put(368, dy);
  // 样式字只回显工具号首字节，其余三字节来自独立的 +68 槽。
  put(380, ((code & 255) << 16) | style);
  put(388, 1 << 16);
  put(408, code);
  edit?.(d);
  const index = new NativeIndex(d, new Map([[52,"stack"]]), 192);
  const b = {units, copperCount:6, vias:[{sourceKey:50,layerFromIndex:0,layerToIndex:1}], pads:[], gfx:[], texts:[]} as unknown as AllegroBoard;
  const circles = readDrillSymbols16(index,b,new Set([7]),0.1,page);
  return { circles, gfx:b.gfx, texts:b.texts };
}

test("单位换算在精确半 DBU 处保持圆标直径与字框的关系", () => {
  const {diameterMm} = sample(2,68,59055,59055,undefined,new AllegroUnits(1,1000)).circles[0]!;
  assert.equal(mmToStore(diameterMm),1499997);
  assert.equal(mmToStore(diameterMm/2),749999);
});

test("NC 圆标保留独立字框，空格只产生圆，未知样式与冲突不造标", () => {
  assert.equal(sample(2,68).circles[0]?.letter,"D");
  const unequal = sample(2,68,80,60);
  // 圆周固定为 36 笔，字框独立缩放。
  const ring = unequal.gfx[0]!;
  assert.equal(ring.closed,true);
  assert.equal(ring.pts.length,36);
  assert.equal(ring.pts[0]?.xMm,-60);
  assert.equal(ring.pts[9]?.yMm,-20);
  assert.equal(unequal.texts[0]?.heightMm,30);
  assert.equal(sample(2,32).texts.length,0);
  assert.equal(sample(2,32).gfx.length,1);
  for (const x of [sample(99,68),sample(2,0x1f44),
      sample(2,68,80,80,d=>d.writeUInt32LE(0x120033,200)),
      sample(2,68,80,80,d=>d.writeUInt32LE(70,408))])
    assert.deepEqual(x,{circles:[],gfx:[],texts:[]});
});

test("孔栈工具号在首个 NUL 截止，空标识仍保留独立孔形", () => {
  // 比较全部图形与标签，确保终止符后的字节不改变单字圆标或八边形。
  assert.deepEqual(sample(2,0x330044),sample(2,68));
  assert.deepEqual(sample(3,0x380051),sample(3,81));
  assert.deepEqual(sample(6,0x5200),sample(6,0));
  assert.equal(sample(6,0x5200).gfx.length,1);
  // 满四字节的标识不要求额外的 NUL，也不能越界读取下一字段。
  assert.deepEqual(sample(2,0x38003251),sample(2,0x3251));
  assert.equal(sample(2,0x34333251).texts[0]?.text,"Q234");
});

test("加号与十字均为两笔，方框闭合，多字节工具号保持顺序", () => {
  for (const x of [sample(0,43),sample(4,0)]) {
    assert.deepEqual(x.gfx.map(g=>g.closed),[false,false]);
    assert.deepEqual(x.gfx.map(g=>g.pts.map(p=>[p.xMm,p.yMm])),
      [[[-60,20],[-140,20]],[[-100,60],[-100,-20]]]);
  }
  const square = sample(5,0x3348);
  assert.equal(square.gfx[0]?.closed,true);
  assert.equal(square.gfx[0]?.pts.length,4);
  assert.equal(square.texts[0]?.text,"H3");
  assert.equal(sample(2,0x323351).texts[0]?.text,"Q32");
});

test("板级图例回到哨兵后才能发布，其槽口转角不旋转工具号", () => {
  const legend = (next: number) => sample(99,0,0,0,d=>{
    // 首键 73 在 500 字节处，+52 保存千分之一度。
    for (const [at,v] of [[188,72],[192,73],[500,0x7000c],[504,73],[508,next],
        [520,0x480b],[524,0x3348],[536,120],[540,40],[552,90000]] as const)
      d.writeUInt32LE(v,at);
  });
  const closed = legend(72);
  assert.equal(closed.gfx[0]?.pts.length,38);
  assert.equal(closed.gfx[0]?.pts[0]?.xMm,-20);
  assert.equal(closed.gfx[0]?.pts[0]?.yMm,40);
  assert.equal(closed.gfx[0]?.pts[37]?.yMm,-40);
  assert.equal(closed.texts[0]?.angleDeg,0);
  assert.deepEqual(legend(73),{circles:[],gfx:[],texts:[]});
  assert.deepEqual(legend(0),{circles:[],gfx:[],texts:[]});
});

test("多张 NCLEGEND 按唯一物理层跨分页，链顺序不影响页码", () => {
  const sheet = (idx: number): OutlineFilm16 => ({use:"dimension",onBottom:false,widthMm:0.1,
    boardLayers:new Set([0xfd01,4,idx*256+7])});
  const names = ["NCLEGEND-3-4","NCLEGEND-1-6","NCLEGEND-1-2","NCLEGEND-1-8","NCLEGEND-5-4"];
  const split = (ids: number[]) => fabricationPages16(ids.map(sheet),names,6);
  const pages = split([0,2,1]);
  assert.deepEqual(pages,split([2,1,0]));
  assert.deepEqual(pages.map(p => [p.fabSheet ?? 0,p.drillSpan]),[[0,[0,5]],[1,[0,1]],[2,[2,3]]]);
  // 未登记、越界、重复层跨、缺少全跨和混合声明都不能拆页。
  for (const ids of [[1,5],[1,3],[1,4],[1,2,2],[2,0]]) assert.deepEqual(split(ids),[]);
  const mixed = {...sheet(0),boardLayers:new Set([7,519])};
  assert.deepEqual(fabricationPages16([mixed,sheet(1)],names,6),[]);
  assert.deepEqual(fabricationPages16([mixed],names,6),[mixed]);
  // VIA 只落在实际层跨页，圆标、笔画和字符必须携带同一个目标页。
  assert.equal(sample(2,65,80,80,undefined,undefined,pages[0]).circles.length,0);
  assert.equal(sample(2,65,80,80,undefined,undefined,pages[1]).circles[0]?.fabSheet,1);
  const square = sample(5,65,80,80,undefined,undefined,pages[1]);
  assert.equal(square.gfx[0]?.fabSheet,1);
  assert.equal(square.texts[0]?.fabSheet,1);
});

test("绘图 RECT 的状态位 0x20 保留对角，板框校验仍独立", () => {
  const data=Buffer.alloc(52);
  const units=new AllegroUnits(3,1);
  data.writeUInt32LE(0x20,16);
  data.writeInt32LE(-10,20);
  data.writeInt32LE(40,32);
  assert.equal(rectangle(data,0,units),undefined);
  const pts=rectangle(data,0,units,true)!;
  assert.deepEqual(pts.map(p=>[p.xMm,p.yMm]),[[-10,0],[-10,40],[0,40],[0,0],[-10,0]].map(
    ([x,y])=>[units.rawToMm(x!),units.rawToMm(y!)]));
  data.writeUInt32LE(0x21,16);
  assert.equal(rectangle(data,0,units,true),undefined);
});
