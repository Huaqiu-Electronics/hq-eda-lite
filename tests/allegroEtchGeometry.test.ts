import assert from "node:assert/strict";
import test from "node:test";
import type { AllegroBoard } from "../src/allegro/types.js";
import { etchCircle, etchRectangle, readPours } from "../src/allegro/polyScan.js";
import { AllegroUnits } from "../src/allegro/units.js";
import { mmToStore } from "../src/allegro/layers.js";
import { makeArcLayout, makeSegLayout, type BoardBox } from "../src/allegro/scanLayout.js";
import { indexSegNodes, indexArcNodes, walkSegRing, type SegNode } from "../src/allegro/scanRing.js";

test("native arc centers retain half-DBU ties on both axes", () => {
  // 1.25 个原始单位为 317.5 nm。先把比例约成浮点数会得到 317.499…。
  const units = new AllegroUnits(1,100);
  const arc: SegNode = {
    next: 81, parent: 81, sx: 1, sy: 0, ex: 0, ey: 1, width: 0, fileOff: 0,
    isArc: true, clockwise: true, exactRadius: true, centerX: 1.25, centerY: 1.25,
    radiusMm: units.rawToMm(Math.hypot(0.25,1.25)),
  };
  const end = walkSegRing(11,81,new Map([[11,[arc]]]),units)!.arcs[1]!;
  assert.deepEqual([mmToStore(end.cxMm),mmToStore(end.cyMm)],[318,318]);
  assert.equal(end.radiusMm,arc.radiusMm);
  assert.equal(end.clockwise,true);
});

test("ETCH FRECT uses the first corner as anchor, including for negative angles", () => {
  const units = new AllegroUnits(3,1000);
  const data = Buffer.alloc(60);
  [1000,2000,4000,3000].forEach((v,i) => data.writeInt32LE(v,28+i*4));
  for (const [turn,x,y] of [[0,4,3],[90000,0,5],[180000,-2,1],[-90000,2,-1]] as const) {
    data.writeInt32LE(turn,56);
    const ring = etchRectangle(data,0,units,true)!;
    assert.deepEqual(ring[0],ring[4]);
    assert.deepEqual([ring[0]!.xMm,ring[0]!.yMm],[1,2]);
    assert.deepEqual([ring[2]!.xMm,ring[2]!.yMm],[x,y]);
  }
  // 16.x requires the full angle field. Other layouts do not read this slot.
  assert.equal(etchRectangle(data.subarray(0,59),0,units,true),undefined);
  const layout17 = Buffer.alloc(52);
  [1000,2000,4000,3000].forEach((v,i) => layout17.writeInt32LE(v,36+i*4));
  assert.equal(etchRectangle(layout17,0,units,false)![2]!.xMm,4);
  data.writeInt32LE(1000,36);
  assert.equal(etchRectangle(data,0,units,true),undefined);
});

test("铜岛与孔要求源端点和尾键同时闭合，不能靠邻近或截断拼接", () => {
  const units = new AllegroUnits(1, 100);
  const line = (sx:number, sy:number, ex:number, ey:number, next:number): SegNode => ({
    sx, sy, ex, ey, next, parent:81, width:0, fileOff:0,
    isArc:false, clockwise:false, exactRadius:false, centerX:0, centerY:0, radiusMm:0,
  });
  // 第二条段逆向存储，接续时必须同时翻转弧方向，圆心和半径不变。
  const back = { ...line(0,100,100,0,13), isArc:true, exactRadius:true,
    clockwise:true, radiusMm:units.rawToMm(100) };
  const last = line(0,100,0,0,81);
  function read(second:SegNode, tail:SegNode) {
    return walkSegRing(11,81,new Map([[11,[line(0,0,100,0,12)]],
      [12,[second]],[13,[tail]]]),units,true);
  }
  for (const next of [81,0]) {
    const ring = read(back,{...last,next})!;
    assert.deepEqual(ring.xs,[0,100,0,0]);
    assert.deepEqual(ring.ys,[0,0,100,0]);
    assert.equal(ring.arcs[2]!.clockwise,false);
    assert.equal(ring.arcs[2]!.radiusMm,back.radiusMm);
  }
  // 有旧浮点半径但没有原生圆心的记录，也不能把弧替换成直线或拟合弧。
  assert.equal(read({...back,exactRadius:false},last),null);
  assert.equal(read({...back,radiusMm:0},last),null);
  // 一个源单位的内部断口和尾部断口都小于制图闭合容差。
  assert.equal(read({...back,ex:101},last),null);
  assert.equal(read(back,{...last,ey:1}),null);
  for (const next of [11,12,404])
    assert.equal(read(back,{...last,next}),null);
});

test("单弧 ETCH 外环保留起点、方向、非整数圆心和原生半径", () => {
  const units = new AllegroUnits(3,1000);
  const node: SegNode = { next:81, parent:81, sx:4, sy:6, ex:4, ey:6, width:2, fileOff:0,
    isArc:true, clockwise:false, exactRadius:true, centerX:2.5, centerY:4,
    radiusMm:units.rawToMm(2.5) };
  for (const next of [0,81]) for (const clockwise of [true,false]) {
    const pts = etchCircle({...node,next,clockwise},81,units)!;
    const expected = [[4,6],[0.5,5.5],[1,2],[4.5,2.5],[4,6]];
    if (clockwise) expected.reverse();
    assert.deepEqual(pts.map(p => [p.xMm,p.yMm]),expected.map(q => q.map(v => units.rawToMm(v))));
    // 第一个点是移动起点，实际闭合弧位于末项。
    assert.equal(pts[0]!.isArc,false);
    for (const p of pts.slice(1)) {
      assert.deepEqual([p.isArc,p.clockwise,p.cxMm,p.cyMm,p.radiusMm,p.widthMm],
        [true,clockwise,units.rawToMm(2.5),units.rawToMm(4),node.radiusMm,units.rawToMm(2)]);
    }
  }
  // 不从包围盒推圆，不把断链、短弧、错父键或零长直线扩展成实铜。
  for (const patch of [{next:82},{parent:82},{ex:5},{ey:7},{exactRadius:false},{isArc:false},
    {radiusMm:0},{centerX:4,centerY:6}]) {
    assert.equal(etchCircle({...node,...patch},81,units),undefined);
  }
});

test("单弧实铜外环独立挂孔，封装定义、断链和跨父键的单弧不能成为板级铜岛", () => {
  const data = Buffer.alloc(1600);
  const put = (at:number, v:number) => data.writeUInt32LE(v,at);
  // 17.x 圆参数为高字在前的双精度数，坐标及首段槽沿用原始布局。
  function arc(at:number, owner:number, id:number, radius:number) {
    put(at,1); put(at+4,id); put(at+8,owner); put(at+12,owner);
    for (const k of [28,36]) { put(at+k,20000+radius); put(at+k+4,20000); }
    for (const [j,v] of [20000,20000,radius].entries()) {
      const buf=Buffer.alloc(8);
      buf.writeDoubleLE(v);
      put(at+44+8*j,buf.readUInt32LE(4));
      put(at+48+8*j,buf.readUInt32LE(0));
    }
  }
  put(256,0x060028); put(260,111); put(268,999); put(292,222); put(296,300);
  arc(512,111,300,10000);
  put(768,0x060034); put(772,222); put(776,111); put(780,111); put(792,400);
  arc(832,222,400,1000);
  function scan(defs: number[]) {
    const board = {units:new AllegroUnits(3,1000),segLayout16:false,copperCount:2,
      nets:[],comps:[],notes:[],fpDefKeys:new Set(defs)} as unknown as AllegroBoard;
    return readPours(board,data);
  }
  assert.deepEqual(scan([]).map(p=>[p.sourceKey,p.pts.length,p.holes.length]),[[111,5,1]]);
  assert.equal(scan([999]).length,0);
  // 外接框刻意给出另一半径。圆参数失效时不得反推一个看似可用的热隔离孔。
  [15000,15000,25000,25000].forEach((v,i)=>put(832+68+4*i,v));
  assert.equal(scan([])[0]!.holes[0]![1]!.radiusMm,1);
  const high = data.readUInt32LE(832+60);
  put(832+60,0);
  assert.equal(scan([])[0]!.holes.length,0);
  put(832+60,high);
  put(520,301);
  assert.equal(scan([]).length,0);
  put(520,111); put(524,112);
  assert.equal(scan([]).length,0);
});

test("17.2 载荷低字节不能抢占同父同键的弧段，状态位和反向半圆仍可闭合",()=>{
  const data=Buffer.alloc(1024), parent=81;
  const set=(at:number,...values:number[])=>values.forEach((v,i)=>data.writeUInt32LE(v>>>0,at+4*i));
  set(0,0x140400);
  // 低字节像直段或圆弧，键和父键都相同，但完整类型或记录对齐不成立。
  for (const [pos,tag] of [[80,0x46117],[192,0x800001],[289,0x15]] as const)
    set(pos,tag,11,21,parent,0,0,0,10,20,30,40);
  set(416,0x40000201,11,12,parent,0,0,0,10,20,30,20);
  for(const [i,value] of [20,20,10].entries()){
    const tmp=Buffer.alloc(8);
    tmp.writeDoubleLE(value);
    set(460+i*8,tmp.readUInt32LE(4),tmp.readUInt32LE(0));
  }
  set(544,0x215,12,parent,parent,0,0,0,30,20,10,20);
  const box={} as BoardBox, exempt=new Set([parent]), units=new AllegroUnits(1,100);
  const nodes=indexSegNodes(data,box,makeSegLayout(false),exempt);
  assert.equal(nodes.has(11),false);
  indexArcNodes(data,box,makeArcLayout(false),units,exempt,nodes);
  const ring=walkSegRing(11,parent,nodes,units,true);
  assert.deepEqual(ring?.xs,[10,30,10]);
  assert.equal(ring?.arcs[1]?.clockwise,true);
  // 位 30 单独或和状态位组合均不改变直线端点。其他高位与错误父键不放行。
  for (const tag of [0x40000015,0x40000215,0x80000015,0x40000415]) {
    set(544,tag);
    const mixed=indexSegNodes(data,box,makeSegLayout(false),exempt);
    indexArcNodes(data,box,makeArcLayout(false),units,exempt,mixed);
    assert.deepEqual(walkSegRing(11,parent,mixed,units,true)?.xs,
      tag===0x40000015 || tag===0x40000215 ? [10,30,10] : undefined);
  }
});

test("17.2 相同父键和段键的无效三元组不能遮住 VOID 整圆", () => {
  const data = Buffer.alloc(576);
  const parent = 73, key = 88, units = new AllegroUnits(3, 1000);
  data.writeUInt32LE(0x140400);
  const arc = (at: number, x: number, radius: number) => {
    // 两条记录都满足字对齐、类型和链回指，旧浮点槽位置也可读出非零数。
    [0x40000001,key,parent,parent,32,0,0,60,40,60,40].forEach((n,i)=>data.writeUInt32LE(n,at+4*i));
    for (const [j,v] of [x,40,radius].entries()) {
      const raw = Buffer.alloc(8);
      raw.writeDoubleLE(v);
      data.writeUInt32LE(raw.readUInt32LE(4),at+44+8*j);
      data.writeUInt32LE(raw.readUInt32LE(0),at+48+8*j);
    }
  };
  const scan = () => {
    const nodes = new Map<number, SegNode[]>();
    indexArcNodes(data, {} as BoardBox, makeArcLayout(false), units, new Set([parent]), nodes);
    return nodes.get(key);
  };
  for (const [x,r] of [[50,0],[50,-10],[Infinity,10],[50,NaN]] as const) {
    arc(112,x,r);
    assert.equal(scan(),undefined);
    arc(336,50,10);
    const hits=scan();
    assert.equal(hits?.length,1);
    assert.equal(hits?.[0]?.fileOff,336);
    assert.equal(hits?.[0]?.radiusMm,0.01);
    data.fill(0,336);
  }
  // 三元组可读且半径为正，但两端点不在该圆上时，后到的真弧仍须替换它。
  arc(112,50,1e-12);
  arc(336,50,10);
  const recovered=scan();
  assert.equal(recovered?.length,1);
  assert.equal(recovered?.[0]?.fileOff,336);
  assert.equal(recovered?.[0]?.exactRadius,true);
});

test("17.2 无 BOARD 时可用闭合放置边界，不能误选内缩的铜区", () => {
  const data = Buffer.alloc(2048);
  const put = (at: number, n: number) => data.writeUInt32LE(n, at);
  put(0, 0x140400);
  // 采用两个满覆盖的同分候选。源序靠前的放置边界应保留，后续正式板框仍有优先权。
  function rectangle(at: number, head: number, key: number, size: number) {
    put(at, head); put(at + 4, key); put(at + 12, 108); put(at + 40, key + 1);
    const points = [[0,0],[size,0],[size,size],[0,size],[0,0]];
    for (let j = 0; j < 4; ++j) {
      const offset = at + 128 + 48 * j;
      put(offset, j % 2 ? 0x17 : 0x15);
      put(offset + 4, key + j + 1); put(offset + 8, j === 3 ? key : key + j + 2);
      put(offset + 12, key);
      [...points[j]!, ...points[j+1]!].forEach((n, k) => put(offset + 28 + k * 4, n));
    }
  }
  function scan(defs: number[] = []) {
    const comps = [2,8].map(n => ({ refdes:"R" + n, xMm:n, yMm:n }));
    const board = { units:new AllegroUnits(3,1000), segLayout16:false, copperCount:2,
      nets:[], comps, notes:[], fpDefKeys:new Set(defs) } as unknown as AllegroBoard;
    assert.deepEqual(readPours(board,data), []);
    return board.outlines.map(o => Math.max(...o.pts.map(v => v.xMm)));
  }
  rectangle(128, 0xfd0a0028, 888, 10000);
  rectangle(512, 0x01150028, 7306, 9500);
  assert.deepEqual(scan(), [10]);
  // 封装定义、错误子类、断链不能替换有效的后备边界。
  assert.deepEqual(scan([108]), [9.5]);
  put(128, 0xff0a0028);
  assert.deepEqual(scan(), [9.5]);
  put(128, 0xfd0a0028); put(264, 777);
  assert.deepEqual(scan(), [9.5]);
  put(264, 890);
  rectangle(1024, 0xea010028, 8000, 11000);
  assert.deepEqual(scan(), [11]);
  // 定义侧轮廓和已放置副本的板框标记相同。前者即使更大也不能入选。
  put(1036, 900);
  rectangle(1408, 0xea010028, 9000, 10500);
  assert.deepEqual(scan([900]), [10.5]);
});

test("开放 BOARD LINE 保留直线、半圆和后续引出段，只供胶片描边", () => {
  const data = Buffer.alloc(1024);
  const put = (at: number, ...values: number[]) =>
    values.forEach((v, i) => data.writeUInt32LE(v, at + 4 * i));
  put(0, 0x140400);
  put(128, 0xfd010014, 81, 0, 0, 0, 0, 11);
  put(256, 0x15, 11, 12, 81, 0, 0, 200, 0, 2000, 1000, 2000);
  put(384, 1, 12, 13, 81, 0, 0, 200, 1000, 2000, 3000, 2000);
  // 圆心 (2, 2) mm，半径 1 mm。高字在前，与原生记录一致。
  for (const [i, value] of [2000, 2000, 1000].entries()) {
    const tmp = Buffer.alloc(8);
    tmp.writeDoubleLE(value);
    put(428 + 8*i, tmp.readUInt32LE(4), tmp.readUInt32LE(0));
  }
  put(512, 0x17, 13, 81, 81, 0, 0, 200, 3000, 2000, 3000, 6000);
  const board = { units:new AllegroUnits(3,1000), segLayout16:false, copperCount:2,
    nets:[], comps:[], notes:[], fpDefKeys:new Set() } as unknown as AllegroBoard;
  assert.deepEqual(readPours(board,data), []);
  assert.deepEqual(board.outlines, []);
  assert.equal(board.filmOutlines.length, 1);
  const path = board.filmOutlines[0]!;
  assert.equal(path.lineWidthMm, 0.2);
  assert.deepEqual(path.pts.map(p => [p.xMm,p.yMm,p.isArc]),
    [[0,2,false],[1,2,false],[3,2,true],[3,6,false]]);
  assert.equal(path.pts[2]!.radiusMm, 1);
});
