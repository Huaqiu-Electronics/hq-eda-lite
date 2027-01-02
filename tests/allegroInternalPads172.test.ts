import assert from "node:assert/strict";
import test from "node:test";
import { resolveInternalPads172 } from "../src/allegro/internalPads172";
import { readPadGeom17 } from "../src/allegro/padGeom17";
import { placedPinDbu } from "../src/allegro/write/position";
import { AllegroUnits } from "../src/allegro/units";
import { copperPlotOptions } from "../src/allegro/artworkSuppress";
import { copperFilms } from "../src/allegro/copperFilm";
import { readTracks17, scanTrackKeys17, scanSegments17 } from "../src/allegro/trackScan17";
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
test("16.6 / 17.2 制片成员保留 ROUTE 与 VIA KEEPOUT，禁止跨导体层混用",()=>{
  const read = (codes:number[],magic=0x140400)=>{
    const data=Buffer.alloc(1024);
    function put(at:number,...words:number[]) { words.forEach((v,i)=>data.writeUInt32LE(v,at+i*4)); }
    put(0,magic);
    put(0xac,99,100);
    put(256,0x38,100,99,200,41);
    put(320,0x39,200,100,300);
    codes.forEach((c,i)=>put(384+16*i,c*65536+0x3a,300+i,i+1===codes.length?200:301+i));
    return copperFilms(data,256,new Map([[41,"TOP"]]),["TOP","BOTTOM"])[0];
  };
  const members = [0xfd13,0x113,0xfd0f,0xf,0xf812,18,0xf80c,12,6,0xfd01];
  const native=read(members,0x131503);
  assert.ok(native?.outline && native.pin && native.via && native.etchAfterPads);
  assert.deepEqual(native.drawingFormats,[0xfd13,0x113,0xfd0f,0xf]);
  assert.equal(read([0xf80c,0xf812,6],0x131503)?.via,false);
  assert.equal(read([...members,0x112],0x131503),undefined);
  assert.equal(read([...members,0x106],0x131503),undefined);
  assert.equal(read([...members,0xf812],0x131503),undefined);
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
  // 左上直倒角使用两个线端点。相邻切角不能让共用边倒行。
  put(at,0x8001c,0,6000,4000,1000);
  const chamfer=read()!.layers[0]!;
  assert.equal(chamfer.sourceFigType,28);
  assert.deepEqual(chamfer.outline.map(p=>[p.xMm,p.yMm,p.isArc]),
    [[-3,-2,false],[3,-2,false],[3,2,false],[-2,2,false],[-3,1,false]]);
  put(at,0x9001c,0,6000,4000,2001);
  assert.equal(read(),null);
  // 直边在板内整数格上取半宽，名义尺寸不变。
  put(at,0xf001b,0,2087,2283,512);
  const odd=read()!.layers[0]!;
  assert.equal(odd.sizeXMm,2.087);
  assert.equal(odd.outline[0]!.xMm,-1.043);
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

test("17.2 表贴实例空外框仅约束闭链的本次放置，定义、钻孔和工艺层保持独立",()=>{
  for (const [offset,value] of [[0,0],[148,0],[524,21],[528,12],[568,1],[580,1],[536,0]] as const) {
    const {board,data,words}=fixture();
    words(148,21);
    words(248,22);
    words(524,11);
    words(624,12);
    words(668,100,200,300,400);
    if (offset) words(offset,value);
    // 两个实例共用脚号与槽数组，修改必须发生在实例副本上。
    const shared=board.pads[0]!.layerGeometries.slice(0,2);
    shared[1]!.singleCopperSlot=true;
    for (const pin of board.pads) { pin.drillMm=0; pin.layerGeometries=shared; }
    resolveInternalPads172(data,100,board,new Set());
    assert.equal(!!board.pads[0]!.layerGeometries[1]!.suppressRegular,!offset);
    assert.equal(!!board.pads[0]!.layerGeometries[0]!.suppressRegular,false);
    assert.equal(!!board.pads[1]!.layerGeometries[1]!.suppressRegular,false);
  }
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
  return {board,run,words,suppressed,data};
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

test("16.x 静态 YES 逐脚核对直接栈、顶层走线及同分支接触，只去未连接正片普通槽",()=>{
  for (const magic of [0x130402,0x130c03]) {
    const {board,data,words}=fixture();
    board.nets=[{key:91,name:"GND"}];
    board.plotNegByLayer=[false,false,false,false];
    board.suppressDynamicByLayer=[false,false,false,false];
    for (const c of board.comps) c.componentKey=71;
    const shared=board.pads[1]!.layerGeometries;
    words(0,magic);
    words(500,0x800c0032,21,0,72,0,0,11,0,81);
    words(600,0x800c0032,22,0,72,0,0,12,31,81);
    // CONTACT 的实际层取对端 SHAPE。底面第二脚只在本地槽 1 缺少连接。
    words(700,0x60009,31);
    words(724,61);
    words(736,22,32,0);
    words(800,0x60005,32,0,72);
    words(828,22,0,0);
    words(900,13,81,0,0,0,0,51);
    words(1000,28,51);
    words(1040,0x02000100,0,0x40001);
    words(1200,4,72,0,91);
    words(1280,0x1060028,61,0,72);
    const run=()=>{
      board.pads[1]!.layerGeometries=shared;
      resolveInternalPads172(data,100,board,new Set());
      assert.equal(board.pads[0]!.layerGeometries,shared);
      return board.pads[1]!.layerGeometries.filter(l=>l.suppressRegular).map(l=>l.layerIndex);
    };
    assert.deepEqual(run(),[1]);
    // 失去栈、层数或网络证明、反向端点不全、整栈保留及跨分支均不得删盘。
    for (const [at,value] of [[924,80],[1040,0x01000100],[1048,0x60001],[1212,92],
                              [740,0],[812,70],[1292,70],[628,0],[1040,0]] as const) {
      const old=data.readUInt32LE(at);
      words(at,value);
      assert.deepEqual(run(),[]);
      words(at,old);
    }
    board.suppressDynamicByLayer[2]=true;
    assert.deepEqual(run(),[]);
    assert.ok(shared.every(g=>!g.suppressRegular));
  }
});

test("16.x 负片空热槽以实例端点确认同网连接，底面按物理层核对",()=>{
  for (const magic of [0x130402,0x130c03]) {
    const {board,data,words} = fixture();
    words(0,magic);
    for (const c of board.comps) c.componentKey=71;
    words(500,0xc0032,21,0,0,0,0,11,0,81);
    words(600,0xc0232,22,0,0,0,0,12,31,81);
    // 第二个实例只在物理层 1 有 CONTACT，另一条 TRACK 在顶层。
    words(612,72);
    words(700,0x1060209,31);
    words(724,61);
    words(736,22,32,0);
    words(1280,0x1060028,61,0,72);
    words(800,0x60005,32);
    words(828,22,0,0);
    board.plotNegByLayer=[false,true,true,false];
    const shared=board.pads[0]!.layerGeometries;
    for (const g of shared) Object.assign(g,{emptyThermalSlot:true,regularRelief:true,antipad:{fig:2}});
    const run=()=>resolveInternalPads172(data,100,board,new Set());
    run();
    const anti=()=>board.pads.map(p=>p.layerGeometries.filter(g=>g.antipadActive).map(g=>g.layerIndex));
    assert.deepEqual(anti(),[[1,2],[1]]);
    assert.ok(shared.every(g=>g.regularRelief));
    // 断尾、丢头、错误所有者和重复边都不能借空链撤销普通盘。
    for (const [at,value] of [[740,0],[628,0],[736,42],[1200,0x1060209]] as const) {
      const before=Buffer.from(data);
      board.pads[1]!.layerGeometries=shared;
      words(at,value);
      if (at===1200) words(at+4,31);
      run();
      assert.deepEqual(anti()[1],[]);
      before.copy(data);
    }
  }
});

test("17.2 完整分支走线在放置范围外仍有效，游离、重键和断链不能越界",()=>{
  const data=Buffer.alloc(1024);
  const put=(at:number,...words:number[])=>words.forEach((v,i)=>data.writeUInt32LE(v,at+i*4));
  put(0,0x140400);
  put(100,4,71,72,72,81);
  put(200,0x1060005,81,71,71);
  put(256,90);
  // 先存末段，后存首段。两段均在放置范围外，只有声明的后继链可以确定方向。
  put(400,0x215,91,81,81,0,0,200,3000,2000,4000,2000);
  put(500,0x215,90,91,81,0,0,200,2000,2000,3000,2000);
  const box={xMin:0,xMax:1000,yMin:0,yMax:1000,coreXMin:0,coreXMax:1000,coreYMin:0,coreYMax:1000,fromPlace:true};
  const read=()=>scanSegments17(data,new Map([[81,1]]),new Map(),box,
    {widthOff:20,xyOff:24},new AllegroUnits(3,1000)).map(g=>g.sourceKey);
  assert.deepEqual(read(),[90,91]);
  // 本段带位 30 时仍需完整后继链，不能凭类型字接受跨父或孤立段。
  put(500,0x40000215);
  assert.deepEqual(read(),[90,91]);
  for (const patch of [[212,73],[256,91],[408,90],[412,82],[428,3001],[600,4,71],[600,0x1060005,81],[0,0x140500]]) {
    const before=Buffer.from(data);
    put(patch[0]!,...patch.slice(1));
    assert.deepEqual(read(),[],String(patch));
    before.copy(data);
  }
  // 单段也必须以本段为首并以所属 TRACK 收尾。
  put(400,0);
  put(508,81);
  assert.deepEqual(read(),[90]);
  put(508,91);
  assert.deepEqual(read(),[]);
});

test("旧版负片按 CONTACT 对端同分支铜岛选热槽，断链和歧义不撤销已有选择",()=>{
  const {data,board,words}=fixture();
  words(0,0x130402);
  board.comps[0]!.componentKey=71;
  board.plotNegByLayer=[false,true,true,false];
  // CONTACT 头记录指向 0，目标铜岛在物理层 2，物理层 1 的同网覆盖不能借用连接。
  words(500,0xc0032,21,0,72,0,0,11,31,81);
  words(700,0x60009,31);
  words(724,21,0);
  words(736,61,0);
  words(1280,0x2060228,61,0,72);
  const pin=board.pads[0]!, original=pin.layerGeometries;
  for (const g of original) Object.assign(g,{thermal:{key:11},thermalConnected:true,antipad:{fig:2}});
  const run=()=>{
    pin.layerGeometries=original;
    resolveInternalPads172(data,100,board,new Set());
    return pin.layerGeometries.filter(g=>g.antipadActive).map(g=>g.layerIndex);
  };
  assert.deepEqual(run(),[1]);
  assert.equal(pin.layerGeometries[2]!.thermalConnected,false);
  assert.equal(pin.layerGeometries[3]!.thermalConnected,true);
  for (const [at,value] of [[1292,73],[736,62],[728,31],[1200,0x1060028]] as const) {
    const before=Buffer.from(data);
    words(at,value);
    if (at===1200) words(at+4,61);
    assert.deepEqual(run(),[]);
    before.copy(data);
  }
  // 空首键与独立反查都为空才可判定未接触。
  words(528,0);
  words(700,0);
  assert.deepEqual(run(),[1,2]);
});

function directVia(change?: (set: (at: number, ...words: number[]) => void) => void) {
  const data = Buffer.alloc(1536);
  const set = (at:number, ...words:number[]) => words.forEach((v,i)=>data.writeUInt32LE(v,at+4*i));
  set(0,0x140400);
  set(100,4,7,8,8);
  set(200,0x1c,51);
  set(232,1,0,0,5);
  set(300,0x10120233,41,7,7);
  set(340,31,51);
  // 第一条边是同分支 TRACK，第二条是直接回指过孔的 CONTACT。
  set(400,0x00060005,31,41,7);
  set(436,41,32);
  set(500,0x02060009,32);
  set(528,61,0,0,41,0);
  set(600,0x02060228,61,0,7);
  change?.(set);
  const slots = [0,1,2,3,4].map(layerIndex=>({layerIndex,sizeXMm:1,sizeYMm:1,clearSizeXMm:1.4}));
  const board = { copperCount:5, comps:[], pads:[], nets:[{key:8,name:"N"}],
    viaSuppressByLayer:[false,true,true,false,false], suppressDynamicByLayer:Array(5).fill(false),
    plotNegByLayer:Array(5).fill(false),
    vias:[{sourceKey:41,padKey:51,layerFromIndex:0,layerToIndex:4,layerGeometries:slots}]
  } as unknown as AllegroBoard;
  resolveInternalPads172(data,100,board,new Set());
  assert.deepEqual(board.viaSuppressByLayer,[false,true,true,false,false]);
  assert.equal(board.vias[0]!.layerGeometries[1]!.clearSizeXMm,1.4);
  assert.equal(slots[1]!.sizeXMm,1);
  return board.vias[0]!.layerGeometries.map(l=>l.sizeXMm);
}

test("静态 YES 仅移除直接栈未接普通盘，CONTACT、NO、孔跨和共享槽都保留",()=>{
  assert.deepEqual(directVia(),[1,0,1,1,1]);
});

test("间接栈、保盘位、断头或截尾、分支或层失配及歧义记录不推断静态去盘",()=>{
  for(const [at,...values] of [[200,0x2f],[232,0x101],[244,6],[340,0],[440,0],[440,32,0,41,31],
    [412,9],[612,10],[600,0x01060028],[700,0x02060028,61,0,7],[700,0x02830003,20,41,41,0x65,0],
    [300,0x90120033],[700,4,7,8,8],[112,9],[700,0x1c,51]] as [number,...number[]][]) {
    assert.deepEqual(directVia(set=>set(at,...values)),[1,1,1,1,1],String(at));
  }
});

// 孔跨起层和记录内槽号相互独立，尾后的合法图元也不能占用本栈的铜层。
test("17.2 盲孔按起层和局部槽数投影，热槽和工艺槽保持各自的地址",()=>{
  const data=Buffer.alloc(2304), start=128;
  const set=(off:number,v:number)=>data.writeUInt32LE(v,start+off);
  data.writeUInt32LE(0x140400);
  set(0,0x0200001c); set(44,2); set(64,150);
  for(const [slot,w] of [[0x3fc,300],[0x48c,320],[0x51c,350],[0x2b8,400],[0x3fc-0x48,500]] as const) {
    set(slot,2);set(slot+8,w);set(slot+12,w);
  }
  const read=()=>readPadGeom17(data,start,new AllegroUnits(3,1000),4,new Map());
  assert.deepEqual(read()!.layers.map(g=>[g.layerIndex,g.sizeXMm]),[[2,0.3],[3,0.32],[-1,0.4]]);
  assert.equal(read()!.layers[0]!.clearSizeXMm,0.5);
  set(44,3);
  assert.equal(read(),null);
  set(44,0);
  assert.deepEqual(read()!.layers.map(g=>g.layerIndex),[-1]);
  set(0,0x1c);set(44,2);
  assert.deepEqual(read()!.layers.map(g=>g.layerIndex),[0,1,-1]);
});

// 同脚定义的两个放置只允许从自己的 0x23 链取坐标，不能用外框估盘心。
test("17.2 非正交放置沿端点两侧取板格位置，拒绝断链、重键、缺成员和坐标冲突",()=>{
  for (const [offset,value] of [[0,0],[524,21],[528,12],[536,0],[544,0],[420,22],[424,99],
                                [428,21],[528,0],[1032,61],[1048,79]] as const) {
    const {board,words,data}=fixture();
    board.viaSuppressByLayer.fill(false);
    board.comps[0]!.angleDeg=210;
    board.comps[1]!.angleDeg=90;
    words(148,21);
    words(248,22);
    words(524,11);
    words(624,12);
    words(544,61);
    words(568,(-82)>>>0,10,40,110);
    // 第一条取 A 端，第二条取 B 端。另一端与当前放置无关。
    words(400,0x1010023,61,0,0,256,21,62,99,0,(-20)>>>0,80,30,70);
    words(1000,0x1010023,62,0,0,256,98,0,21,0,50,70,(-20)>>>0,80);
    if (offset) words(offset,value);
    resolveInternalPads172(data,100,board,new Set());
    assert.deepEqual(board.pads[0]!.instanceCenterRaw,offset?undefined:[-20,80]);
    assert.equal(board.pads[1]!.instanceCenterRaw,undefined);
    if (!offset) {
      const again=fixture();
      again.data.set(data);
      again.board.comps[0]!.angleDeg=210;
      again.words(1200,0x1010023,61);
      resolveInternalPads172(again.data,100,again.board,new Set());
      assert.equal(again.board.pads[0]!.instanceCenterRaw,undefined);
    }
  }
});

test("16.6 修订 3 使用放置和实例各自的 +40，变换一轴不符时两轴均保留",()=>{
  const {board,data,words}=native166();
  words(140,21);
  words(520,11);
  words(540,61);
  words(1000,0x1010023,61,0,0,256,98,0,21,0,50,70,(-20)>>>0,80);
  board.comps[0]!.angleDeg=30;
  resolveInternalPads172(data,100,board,new Set());
  const center=board.pads[0]!.instanceCenterRaw;
  assert.deepEqual(center,[-20,80]);
  const units=new AllegroUnits(1,10);
  const world={x:units.rawToMm(-19.8),y:units.rawToMm(79.8)};
  assert.deepEqual(placedPinDbu(units,world,false,center),{x:-50800,y:203200});
  const normal={x:-50292,y:202692};
  assert.deepEqual(placedPinDbu(units,world,false,[-21,80]),normal);
  assert.deepEqual(placedPinDbu(units,world,false,[-20,79]),normal);
  assert.deepEqual(placedPinDbu(units,world,false),normal);
});

test("16.6 修订 4 只核对旋转实例坐标，保盘逻辑与修订 3 隔离",()=>{
  for (const bad of ["","cycle","wrongOwner","differentPosition","otherLayout","orthogonal"]) {
    const {board,data,words}=native166();
    words(0,bad==="otherLayout" ? 0x131505 : 0x131504);
    board.comps[0]!.angleDeg=bad==="orthogonal" ? 90 : 45;
    // 放置首脚、定义键和实例链首来自三个不同字段。
    words(140,21);
    words(520,11);
    words(540,61);
    words(1000,0x1010023,61,0,0,256,98,0,21,62,50,70,(-20)>>>0,80);
    words(1100,0x1010023,62,0,0,256,bad==="wrongOwner"?99:21,bad==="cycle"?61:0,
      98,0,(-20)>>>0,bad==="differentPosition"?81:80,50,70);
    const before=JSON.stringify(board);
    resolveInternalPads172(data,100,board,new Set([1]));
    assert.deepEqual(board.pads[0]!.instanceCenterRaw,bad ? undefined : [-20,80],bad);
    // 请求内层也只能改变当前实例的坐标证据，不能抑制普通槽或改变其它脚。
    delete board.pads[0]!.instanceCenterRaw;
    assert.equal(JSON.stringify(board),before,bad);
  }
});

test("17.2 阻焊和钢网使用各自的尺寸、角位和半径，空槽不从铜形补齐", () => {
  const data=Buffer.alloc(2048), start=256;
  const put=(at:number,...v:number[])=>v.forEach((x,i)=>data.writeUInt32LE(x,at+4*i));
  put(0,0x140400);
  put(start,0x1c);
  put(start+44,1);
  put(start+0x3fc,6,0,6000,4000);
  const mask=start+0xc0+14*36;
  // 顶阻焊仅上方两角为弧，顶钢网四角均为弧。非法的底层角位应忽略。
  put(mask,0xc001b,0,6200,4200,1000);
  put(mask+36,0x10001b,0,6100,4100,1000);
  put(mask+72,0xf001b,0,5900,3900,800);
  const {layers}=readPadGeom17(data,start,new AllegroUnits(3,1000),2,new Map())!;
  assert.deepEqual(layers.map(l=>[l.layerIndex,l.sourceFigType,l.sizeXMm,l.outline.filter(p=>p.isArc).map(p=>p.radiusMm)]),
    [[0,6,6,[]],[-1,27,6.2,[1,1]],[-3,27,5.9,[0.8,0.8,0.8,0.8]]]);
});

// 修订 4 的同栈过孔，一个在内层接到铜岛，另一个只在顶层有走线。
// 省略盘心和铜岛轮廓，避免测试依赖外框或几何相交。
function via16(change?:(put:(at:number,...w:number[])=>void,board:AllegroBoard)=>void) {
  const data=Buffer.alloc(1024);
  const put=(at:number,...w:number[])=>w.forEach((x,i)=>data.writeUInt32LE(x,at+4*i));
  put(0,0x131504);
  put(100,4,7,0,8);
  put(160,0x1c,51);
  put(200,0x02000000,0,4<<16);
  put(300,0x10120033,41,0,7);
  put(332,31,51);
  put(400,0x90120033,42,0,7);
  put(432,32,51);
  put(500,0x01060209,31);
  put(524,61,0,0,41,0);
  put(600,0x01060028,61,0,7);
  put(700,0x00060005,32,0,7);
  put(728,42,0);
  const slots=[0,1,2,3].map(layerIndex=>({layerIndex,sizeXMm:1,sizeYMm:1,clearSizeXMm:1.4,thermalSizeXMm:1.5}));
  const board={copperCount:4,comps:[],pads:[],nets:[{key:8}],layerTypes:Array(4).fill("signal"),
    viaSuppressByLayer:[false,true,true,false],suppressDynamicByLayer:[false,false,true,false],
    plotNegByLayer:Array(4).fill(false),filmViaByLayer:Array(4).fill(true),
    vias:[41,42].map(sourceKey=>({sourceKey,padKey:51,layerFromIndex:0,layerToIndex:3,layerGeometries:slots}))
  } as unknown as AllegroBoard;
  change?.(put,board);
  resolveInternalPads172(data,100,board,new Set());
  assert.equal(slots[1]!.sizeXMm,1);
  assert.deepEqual(board.viaSuppressByLayer,[false,true,true,false]);
  return board;
}

// 修订 3 允许混合孔跨。每个通孔独立验证，不能把整层标记为已解析。
test("16.6 修订 3 静态信号层的普通通孔分别核对 CONTACT 和 TRACK",()=>{
  const board=via16(put=>put(0,0x131503));
  assert.equal(board.resolvedViaLayers,undefined);
  assert.deepEqual(board.vias.map(v=>v.layerGeometries.map(l=>l.sizeXMm)),[[1,1,1,1],[1,0,1,1]]);
  const slot=board.vias[1]!.layerGeometries[1]!;
  assert.deepEqual([slot.sizeYMm,slot.clearSizeXMm,slot.thermalSizeXMm],[0,1.4,1.5]);
  // 不相关实例的断链不能取消当前孔已核实的端点选择。
  const mixed=via16(put=>{put(0,0x131503);put(332,0);});
  assert.equal(mixed.vias[1]!.layerGeometries[1]!.sizeXMm,0);
});

test("16.6 修订 3 遇到保留属性、盲孔端层、断链或跨层接触不移除普通盘",()=>{
  for (const change of [
    put=>put(200,1<<24),put=>put(208,3<<16),put=>put(432,0),put=>put(732,32),
    put=>put(800,0x02830003,60,0,42,0x65,0),put=>put(800,0x01060005,33,0,7,0,0,0,42),
    put=>{put(700,0x00060009,32);put(724,42,0,0,61,0);},
    (_,b)=>{b.vias[1]!.layerFromIndex=1;},(_,b)=>{b.vias[1]!.layerToIndex=2;},
    (_,b)=>{b.layerTypes![1]="plane";},(_,b)=>{b.plotNegByLayer[1]=true;},
    (_,b)=>{b.filmViaByLayer[1]=false;},(_,b)=>{b.filmViaMembers=[undefined,[1,2]];},
  ] as NonNullable<Parameters<typeof via16>[0]>[]) {
    const board=via16((put,b)=>{put(0,0x131503);change(put,b);});
    assert.equal(board.vias[1]!.layerGeometries[1]!.sizeXMm,1);
  }
});

test("16.6 修订 4 正片 YES 按端点决定普通通孔盘，保留热槽、引脚开关和 DYNAMIC 层",()=>{
  const board=via16();
  assert.deepEqual(board.resolvedViaLayers,new Set([1]));
  assert.deepEqual(board.vias.map(v=>v.layerGeometries.map(l=>l.sizeXMm)),[[1,1,1,1],[1,0,1,1]]);
  const slot=board.vias[1]!.layerGeometries[1]!;
  assert.deepEqual([slot.sizeYMm,slot.clearSizeXMm,slot.thermalSizeXMm],[0,1.4,1.5]);
});

test("16.6 修订 4 端点证据不完整、盲埋、负片、复合片不提交任何实例",()=>{
  for (const change of [
    put=>put(432,0), put=>put(732,32), put=>put(612,77), put=>put(600,0x02060028),
    put=>put(800,0x01060009,31), put=>put(800,0x01060005,33,0,7,0,0,0,42),
    (_,b)=>{b.vias[1]!.layerToIndex=2;}, (_,b)=>{b.plotNegByLayer[1]=true;},
    (_,b)=>{b.filmViaMembers=[undefined,[1,2]];}, (_,b)=>{b.layerTypes[1]="plane";},
  ] as NonNullable<Parameters<typeof via16>[0]>[]) {
    const board=via16(change);
    assert.equal(board.resolvedViaLayers,undefined);
    assert.equal(board.vias[1]!.layerGeometries[1]!.sizeXMm,1);
  }
});

// 两个复用 PIN 定义的实例分别在顶底面。层 2 有一个受保护的圆盘，另一个长圆盘在层 1 接线。
const dynamicPlot = `OUTPUT-UNITS MM
SCALE 1
PROCESSING FILM < POWER >
Plot negative NO
Draw holes only NO
Suppress unconnected internal pads DYNAMIC
APERTURES USED:
----------------------
TYPE SIZE/NAME ROT MIRROR MODE
----------------------
CIRCLE 1.00000 DARK
POWER created with warnings`;

function rev4Pins(text=dynamicPlot) {
  const t=native166();
  t.words(0,0x131504);
  const {board}=t;
  const film={name:"POWER",negative:false,width:0,etchAfterPads:false,outline:false,tooling:false,
    composite:false,pin:true,via:true};
  const tools=copperPlotOptions(text,[film])[0]!.tools;
  board.filmMetric=true;
  board.plotNegByLayer=[false,false,false,false];
  board.filmPinByLayer=[true,true,true,true];
  board.suppressDynamicByLayer=[false,true,true,false];
  board.darkPinTools=[undefined,tools,tools,undefined];
  board.pads.forEach((p,i)=>{
    p.layerGeometries=p.layerGeometries.map(g=>({...g,figType:i ? 11 : 2,sizeYMm:i ? 2 : 1}));
  });
  return t;
}

test("16.6 修订 4 唯一动态 PIN 解只抑制底面未接的普通槽",()=>{
  const t=rev4Pins();
  const before=JSON.stringify(t.board.vias);
  t.run();
  assert.deepEqual(t.suppressed(0),[]);
  assert.deepEqual(t.suppressed(1),[1]);
  assert.equal(JSON.stringify(t.board.vias),before);
  assert.equal(t.board.pads[1]!.layerGeometries[2]!.thermalSizeXMm,1.4);
  const inch=rev4Pins(dynamicPlot.replace(" MM"," INCHES").replace("1.00000","0.03937"));
  inch.board.filmMetric=false;
  inch.run();
  assert.deepEqual(inch.suppressed(1),[1]);
});

test("缺表、缺必需工具、全保留、片名重复和未完成的日志均不能删盘",()=>{
  for (const log of ["",dynamicPlot.repeat(2),dynamicPlot.replace("1.00000","1.10000"),
      dynamicPlot.replace("POWER created","OBLONG 1.00000 x 2.00000 90.000 NO DARK\nPOWER created"),
      dynamicPlot.replace("created","failed"),dynamicPlot.replace("SCALE 1","SCALE 2"),
      dynamicPlot.replace("Plot negative NO","Plot negative YES"),dynamicPlot.replace("DYNAMIC","YES"),
      dynamicPlot.replace("CIRCLE","RECTANGLE"),dynamicPlot.replace("DARK","CLEAR")]) {
    const t=rev4Pins(log);
    t.run();
    assert.deepEqual(t.suppressed(1),[],log);
  }
});

test("双解、断链、实例缺失及保留引脚不改变修订 4 的普通盘",()=>{
  for (const mode of ["shared","cut","orphan","missing","property","stack","mechanical","film"]){
    const {board,words,run,suppressed}=rev4Pins();
    const p=board.pads[1]!;
    if (mode==="shared") p.layerGeometries=board.pads[0]!.layerGeometries;
    if (mode==="cut") words(740,0);
    if (mode==="orphan") words(628,0);
    if (mode==="missing") words(612,99,0,0,13);
    if (mode==="property") words(448,0x02830003,103,12,0x65);
    if (mode==="stack") p.keepUnusedInternal=true;
    if (mode==="mechanical") p.isMechanical=true;
    if (mode==="film") board.filmPinByLayer[2]=false;
    run();
    assert.deepEqual(suppressed(1),[],mode);
  }
});
