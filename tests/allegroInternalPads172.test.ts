import assert from "node:assert/strict";
import test from "node:test";
import { resolveInternalPads172 } from "../src/allegro/internalPads172";
import { readPadGeom17 } from "../src/allegro/padGeom17";
import { AllegroUnits } from "../src/allegro/units";
import { copperFilms } from "../src/allegro/copperFilm";
import { readTracks17, scanTrackKeys17 } from "../src/allegro/trackScan17";
import type { AllegroBoard } from "../src/allegro/types";

// 两个放置共用封装与 PIN，只有第一个实例有布尔保盘属性。第二个在底面。
function fixture() {
  const data = Buffer.alloc(1408);
  const words = (at:number, ...values:number[]) =>
    values.forEach((v,i)=>data.writeUInt32LE(v,at+i*4));
  words(0,0x140400);
  words(100,0x2d,11,0,71);
  words(152,101);
  words(200,0x2d,12,0,71);
  words(300,0xfb0d0030,101,102,11);
  words(400,0x02830003,102,11,11,0x65,0);
  words(500,0x800c0032,21,0,0,0,0,0,11,0,81);
  words(600,0x800c0032,22,0,0,0,0,0,12,31,81);
  // CONTACT 取第二端点，TRACK 取第一端点。两者均指向相同的物理层。
  words(700,0x1060009,31);
  words(740,22,32);
  words(800,0x1060005,32);
  words(836,22,0);
  words(900,0x90120033,41,0,0,0,0,0,11,0,0,0,51);
  words(1000,0x10120033,42,0,0,0,0,0,0,0,0,33,51);
  words(1100,0x2060005,33);
  words(1148,42,0);
  const slots = [-1,0,1,2,3].map(layerIndex=>({
    layerIndex, sizeXMm:1, sizeYMm:1, clearSizeXMm:1.2, thermalSizeXMm:1.4,
  }));
  const board = {
    copperCount:4, viaSuppressByLayer:[false,true,true,false],
    comps:[{key:11,definitionKey:71}, {key:12,definitionKey:71,onBottom:true}],
    pads:[11,12].map(sourceInstKey=>({ sourceInstKey,sourcePinKey:81,drillMm:0.6,layerGeometries:slots })),
    vias:[41,42].map(sourceKey=>({ sourceKey,padKey:51,layerFromIndex:0,layerToIndex:3,layerGeometries:slots })),
  } as unknown as AllegroBoard;
  const run = () => resolveInternalPads172(data,100,board,new Set([1,2]));
  return { board, run, words, data };
}

test("17.2 同栈异实例分别保盘，接触与走线按物理层投影，不改热槽、避让和技术槽",()=>{
  const {board,run} = fixture();
  run();
  const [a,b] = board.pads;
  assert.equal(a!.layerGeometries.some(l=>l.suppressRegular),false);
  assert.deepEqual(b!.layerGeometries.filter(l=>l.suppressRegular).map(l=>l.layerIndex),[1]);
  const [v,w] = board.vias;
  assert.deepEqual(v!.layerGeometries.map(l=>l.sizeXMm),[1,1,1,1,1]);
  assert.deepEqual(w!.layerGeometries.map(l=>l.sizeXMm),[1,1,0,1,1]);
  assert.equal(w!.layerGeometries[2]!.clearSizeXMm,1.2);
  assert.equal(w!.layerGeometries[2]!.thermalSizeXMm,1.4);
  assert.ok(!board.viaSuppressByLayer.some(Boolean));
});

test("17.2 孤立属性、错误回指、类型冲突和属性链自环都不能触发保盘",()=>{
  for (const [offset,value] of [[152,0],[412,12],[416,0x64],[308,101],[420,1]] as const) {
    const {board,words,run} = fixture();
    words(offset,value);
    run();
    assert.equal(board.pads[0]!.layerGeometries.filter(l=>l.suppressRegular).length,2);
    assert.deepEqual(board.vias[0]!.layerGeometries.map(l=>l.sizeXMm),[1,1,0,0,1]);
  }
});

test("17.2 断链、重键、错误端点或栈归属不能产生半套实例选择",()=>{
  for (const edit of [[744,99],[744,31],[740,21],[1044,52],[1200,0x2060005,33],[1100,0x4060005]] as const) {
    const {board,words,run} = fixture();
    words(edit[0],...edit.slice(1));
    const before = JSON.stringify(board);
    run();
    assert.equal(JSON.stringify(board),before);
  }
});

test("17.2 封装定义的局部 TRACK 不在板原点重放，实际 BRANCH 走线仍保留",()=>{
  const {data,words} = fixture();
  words(812,71);
  words(1112,72);
  const result = scanTrackKeys17(data,new Map([[72,"N"]]),new Set([71]),{} as never,{} as never);
  assert.deepEqual([...result.subclassByKey],[[33,2]]);
  assert.equal(result.netByTrack.get(33),"N");
});

// 17.2 的有状态弧必须同时具备父 TRACK、有效圆参数以及真实的端点。
test("17.2 走线弧的 0x200 不改变弧向，封装局部弧和非法类型仍不可见",()=>{
  function read(tag:number,parent=13,track=0x60005) {
    const data = Buffer.alloc(680);
    const put = (pos:number,...words:number[]) => words.forEach((v,i)=>data.writeUInt32LE(v,pos+4*i));
    put(0,0x140400);
    put(256,track,71,0,parent);
    put(312,72);
    put(384,tag,72,71,71,0,0,100,2000,1000,1000,2000);
    // 每项均为高字优先的 IEEE-754 双精度。
    for (let at=428;at<452;at+=8) put(at,0x408f4000,0);
    const board = { units:new AllegroUnits(3,1000), copperCount:2, comps:[],nets:[],
      fpDefKeys:new Set([19]), notes:[] } as unknown as AllegroBoard;
    readTracks17(board,data);
    return board.segs;
  }
  assert.equal(read(0x201)[0]!.clockwise,false);
  assert.equal(read(0x40000201)[0]!.clockwise,true);
  assert.deepEqual(read(0x201,19),[]);
  assert.deepEqual(read(0x401),[]);
  assert.equal(read(0x201,13,0x60205).length,1);
  // ETCH LINE 可以直接持有 ARC，封装定义的局部 LINE 和非零子型不能出片。
  assert.equal(read(0x40000001,13,0x60014)[0]!.clockwise,true);
  assert.deepEqual(read(1,19,0x60014),[]);
  assert.deepEqual(read(1,13,0x60214),[]);
  assert.deepEqual(read(0x201,19,0x60205),[]);
  assert.deepEqual(read(0x201,13,0x60405),[]);
});

// FILMMASKBOTTOM 可与本层两个电气类并列，不能充当真实 PIN 或 VIA。
test("17.2 制片成员保留 ROUTE 与 VIA KEEPOUT，禁止跨导体层混用",()=>{
  const read = (codes:number[])=>{
    const data=Buffer.alloc(1024);
    function put(at:number,...words:number[]) { words.forEach((v,i)=>data.writeUInt32LE(v,at+i*4)); }
    put(0,0x140400);
    put(0xac,99,100);
    put(256,0x38,100,99,200,41);
    put(320,0x39,200,100,300);
    codes.forEach((c,i)=>put(384+16*i,c*65536+0x3a,300+i,i+1===codes.length?200:301+i));
    return copperFilms(data,256,new Map([[41,"TOP"]]),["TOP","BOTTOM"])[0];
  };
  const members = [0xfd13,0x113,0xfd0f,0xf,0xf812,18,0xf80c,12,6,0xfd01];
  const film=read(members);
  assert.deepEqual(film?.drawingFormats,[0xfd13,0x113,0xfd0f,0xf]);
  assert.ok(film?.via && film.pin);
  assert.equal(read([...members,0x112]),undefined);
  assert.equal(read([...members,0x106]),undefined);
  assert.equal(read([...members,0xfd0f]),undefined);
  assert.equal(read([0xf80c,0xf812,6])?.pin,false);
});

// 大开孔的钻径和铜环均由原生槽明确给出，不能丢失或互相代用。
test("17.2 固定孔径及圆盘可超过五英寸，空铜层仍为空",()=>{
  const data=Buffer.alloc(2560), start=256;
  data.writeUInt32LE(0x140400);
  data.writeUInt32LE(0x1c,start);
  data.writeUInt32LE(3,start+44);
  data.writeUInt32LE(55000,start+64);
  for (const slot of [0,2]) {
    const at=start+0x3fc+slot*0x90;
    data.writeUInt32LE(2,at);
    data.writeUInt32LE(57000,at+8);
    data.writeUInt32LE(57000,at+12);
  }
  const read=()=>readPadGeom17(data,start,new AllegroUnits(1,10),3,new Map());
  assert.equal(read()!.drillMm.toFixed(3),"139.700");
  assert.deepEqual(read()!.layers.map(l=>[l.layerIndex,l.sizeXMm.toFixed(3)]),[[0,"144.780"],[2,"144.780"]]);
  data.writeUInt32LE(0,start+64);
  assert.equal(read()!.drillMm,0);
  data.writeUInt32LE(0,start+0x3fc+8);
  assert.deepEqual(read()!.layers.map(l=>l.layerIndex),[2]);
});

test("17.2 TRACK 状态不丢失端点层，非 17.2 文件不放宽类型", () => {
  const {board,data,words,run} = fixture();
  words(1100,0x2060205);
  const scan = () => scanTrackKeys17(data,new Map(),new Set(),{} as never,{} as never);
  assert.equal(scan().subclassByKey.get(33),2);
  run();
  assert.deepEqual(board.vias[1]!.layerGeometries.map(l=>l.sizeXMm),[1,1,0,1,1]);
  words(0,0x140500);
  assert.equal(scan().subclassByKey.has(33),false);
});

// 正方形以外的长宽可分别验证四个角的弧心和局部方向。
test("17.2 圆角槽只按角位产生四分之一弧，零导体钻孔不会跨记录读铜", () => {
  const data=Buffer.alloc(2800), start=256, at=start+0x3fc;
  const put=(pos:number,...v:number[])=>v.forEach((x,i)=>data.writeUInt32LE(x,pos+i*4));
  put(0,0x140400);
  put(start,0x200001c);
  put(start+44,1);
  const read=()=>readPadGeom17(data,start,new AllegroUnits(3,1000),4,new Map());
  const centers=[[-2,-1],[2,-1],[2,1],[-2,1]];
  for (const mask of [6,9,12,15]) {
    put(at,mask*65536+27,0,6000,4000,1000);
    const layer=read()!.layers[0]!;
    assert.deepEqual([layer.layerIndex,layer.figType,layer.sourceFigType],[2,22,27]);
    const arcs=layer.outline.filter(p=>p.isArc);
    assert.deepEqual(arcs.map(p=>[p.cxMm,p.cyMm]),centers.filter((_,i)=>mask & (1<<i)));
    assert.ok(arcs.every(p=>p.radiusMm===1 && !p.clockwise));
  }
  put(at,0xf0006);
  const rect=read()!.layers[0]!;
  assert.deepEqual([rect.figType,rect.sourceFigType,rect.outline],[6,6,[]]);
  put(at,0x100006);
  assert.equal(read(),null);
  put(at,0x10001b);
  assert.equal(read(),null);
  put(start+44,0);
  put(start+64,500);
  put(at+3*0x90,6,0,6000,4000);
  const hole=read()!;
  assert.equal(hole.drillMm,0.5);
  assert.equal(hole.hasCopper,false);
  assert.deepEqual(hole.layers,[]);
});

// 修订 3 的放置指向 COMP，旧属性无父键，只有闭合到本次放置的链才有效。
function native166() {
  const {board,words,data,run}=fixture();
  data.fill(0);
  words(0,0x131503);
  board.comps[0]!.componentKey=51;
  board.comps[1]!.componentKey=52;
  // 两个放置复用脚定义 81。第一个放置经字串找到布尔属性，第二个只有字串。
  // 单独变更其中一个属性就能检验错误地按脚定义共享保盘决定的实现。
  words(100,0x2d,11,0,51);
  words(144,101);
  words(200,0x1002d,12,0,52);
  words(244,103);
  words(300,0xfb0d0030,101,102);
  words(400,0x02830003,102,11,0x65);
  words(448,0xfd0d0030,103,12);
  words(500,0xc0032,21,0,0,0,0,11,0,81);
  words(600,0xc0232,22,0,0,0,0,12,31,81);
  // CONTACT 的第二端指向 TRACK，TRACK 的第一端回指 PIN。
  words(700,0x1060009,31);
  words(736,22,32);
  words(800,0x1060205,32);
  words(828,22,0);
  board.viaSuppressByLayer.fill(false);
  const suppressed=(i:number)=>board.pads[i]!.layerGeometries.filter(l=>l.suppressRegular).map(l=>l.layerIndex);
  return {board,run,words,suppressed};
}

test("16.6 修订 3 按实例属性和反向端点选普通槽，底面映射只做一次",()=>{
  const {board,run,suppressed}=native166();
  const before=JSON.stringify(board.vias);
  run();
  assert.deepEqual(suppressed(0),[]);
  assert.deepEqual(suppressed(1),[1]);
  assert.equal(board.pads[1]!.layerGeometries[2]!.thermalSizeXMm,1.4);
  assert.equal(board.pads[1]!.layerGeometries[2]!.clearSizeXMm,1.2);
  assert.equal(JSON.stringify(board.vias),before);
  const other=native166();
  // 保持属性类型、链首和尾键不变，只改属性编号，排除把所有布尔属性都当作保盘。
  other.words(412,0x64);
  other.run();
  assert.deepEqual(other.suppressed(0),[1,2]);
});

// 旧布局不允许在无效链上推断“未连接”，也不能把该规则用于修订 4。
test("16.6 修订 3 遇到断链、重键、伪父键或机械脚时不丢原槽",()=>{
  // 分别破坏属性后继、所属放置、COMP 键、接触端点和走线后继，再验证重键和版本隔离。
  for (const edit of [[456,103],[456,11],[212,51],[736,21],[832,31],
                      [900,0x1060009,31],[0,0x131504]] as const) {
    const {board,words,run}=native166();
    words(edit[0],...edit.slice(1));
    const before=JSON.stringify(board);
    run();
    assert.equal(JSON.stringify(board),before);
  }
  for (const field of ["boardLevel","isMechanical","keepUnusedInternal"] as const) {
    const {board,run,suppressed}=native166();
    board.pads[1]![field]=true;
    run();
    assert.deepEqual(suppressed(1),[]);
  }
});
