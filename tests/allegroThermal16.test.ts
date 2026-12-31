import assert from "node:assert/strict";
import test from "node:test";
import { NativeIndex } from "../src/allegro/objects";
import { pinFilmDeclarations } from "../src/allegro/artworkSuppress";
import { mirrorViaSpan } from "../src/allegro/viaMirror";
import { writeVias } from "../src/allegro/write/vias";
import type { WriteCtx } from "../src/allegro/write/context";
import { readPadGeom17 } from "../src/allegro/padGeom17";
import { createPadReader } from "../src/allegro/padScan";
import { readThermalFigures } from "../src/allegro/thermalFigures16";
import { resolveThermalPins, resolveTopSolderPad, ringContainsPin } from "../src/allegro/thermalConnection";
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

test("弧的弓形与弦分别计入奇偶性，反向闭环的归属相同", () => {
  const points = [[1,0],[0,1],[-1,0],[0,-1]].map(([x,y]) => ({
    ...emptyPt(), xMm:x!, yMm:y!, isArc:true, radiusMm:1, clockwise:false,
  }));
  // (0.6,0.6) 位于圆内且在四条弦组成的菱形之外，反向不能改变包含关系。
  for (const ring of [points, points.slice().reverse().map(p => ({...p,clockwise:true}))]) {
    assert.equal(ringContainsPin(ring,600000,600000),true);
    assert.equal(ringContainsPin(ring,800000,800000),false);
    assert.equal(ringContainsPin(ring,0,0),true);
    assert.equal(ringContainsPin(ring,1000000,0),undefined);
  }
});

test("顶面 PIN 负片按实例变换、同网独立岛和本岛内孔选片", () => {
  const rect = (r: number) => [[-r,-r],[r,-r],[r,r],[-r,r]].map(([x,y]) =>
    ({ ...emptyPt(), xMm:x!, yMm:y! }));
  // 同栈同脚号在孔中独立岛、空洞、边界、铜内及异网上的结果不同。
  const pin = { stackName:"shared", number:"X", hasCopper:true, drillMm:0,
    boardLevel:true, netName:"A", xMm:3, yMm:0 };
  const board = {
    comps:[{key:1, xMm:0, yMm:3, angleDeg:90, onBottom:false}],
    pads:[...[0,1,2,3,6].map(xMm => ({...pin,xMm})), {...pin,netName:"B"},
      {...pin,onBottom:true}, {...pin,drillMm:1},
      {...pin,boardLevel:false,sourceInstKey:1,xMm:-2},
      {...pin,boardLevel:false,sourceInstKey:1,xMm:-3}, {...pin,stackName:"other"}],
    pours:[{layerIndex:0,netName:"A",pts:rect(6),holes:[rect(2)]},
      {layerIndex:0,netName:"A",pts:rect(0.5),holes:[]}],
  } as unknown as AllegroBoard;
  resolveTopSolderPad(board, new Set(["shared"]));
  assert.deepEqual(board.pads.map(p => !!p.solderPadTop),
    [true,false,false,true,false,false,false,false,false,true,false]);
});

test("过孔负片按铜岛和孔选择开窗，镜像与同栈去重均保留线弧", () => {
  const rect = (r:number) => [[-r,-r],[r,-r],[r,r],[-r,r]].map(([x,y]) =>
    ({...emptyPt(),xMm:x!,yMm:y!}));
  const ring = rect(0.1);
  ring[1] = {...ring[1]!,isArc:true,radiusMm:0.1,cyMm:-0.1,clockwise:true};
  const native = {layerIndex:1,outline:[],figType:0,sizeXMm:0,sizeYMm:0,
    thermalSizeXMm:1,thermalSizeYMm:1,
    thermal:{key:7,rings:[ring,rect(0.2)],x:0.25,y:0},
    antipad:{fig:11,x:0.1,y:0,w:1.5,h:2}};
  // 同一共享定义，不同位置分别为孔中独立岛、孔、实铜、异网和翻面。
  const vias = [0,1,3,4,5].map(xMm=>({xMm,yMm:0,netName:xMm===4?"B":"A",
    sizeMm:0.5,drillMm:0.2,layerFromIndex:1,layerToIndex:1,layerGeometries:[native]}));
  const src = {units,vias,pads:[],comps:[],plotNegByLayer:[false,true,false],pours:[
    {layerIndex:1,netName:"A",pts:rect(6),holes:[rect(2)]},
    {layerIndex:1,netName:"A",pts:rect(0.5),holes:[]},
  ]} as unknown as AllegroBoard;
  mirrorViaSpan(src.vias[4]!,3);
  resolveThermalPins(src);
  assert.ok(!("thermalConnected" in native));
  // 用真实写入器生成正式表，按对象树重新关联并投影。
  type Row = Record<string,string>;
  const data = new Map<string,Row[]>();
  function rows(k:string) {
    if (!data.has(k)) data.set(k,[]);
    return data.get(k)!;
  }
  let counter = 0;
  const edit = {
    nextId:()=>String(++counter),
    table:(k:string)=>({add:(r:Row)=>rows(k).push(r)}),
    addNode:(object_id:string,parent_node_id="")=>{
      const id=String(++counter);
      rows("object_node").push({id,object_id,parent_node_id});
      return id;
    },
  };
  writeVias({src,copper:3,edit,nets:{netIdByName:new Map()},stats:{viaWritten:0}} as unknown as WriteCtx);
  // 对五个实例应生成普通热槽、独立避让槽和镜像热槽三份定义。
  const ids = rows("via").map(v=>v.padstackdef_id!);
  assert.equal(new Set(ids).size,3);
  assert.equal(ids[0],ids[2]);
  assert.equal(ids[1],ids[3]);
  assert.equal(rows("pad_geometry_contour").length,4);
  const arcs = rows("pad_geometry_contour_segment").filter(s=>s.segment_type==="2");
  assert.deepEqual(arcs.map(a=>[a.x1,a.clockwise]),[["-100000","1"],["100000","0"]]);
  const render = thermalRegions({rows} as unknown as ProjectTables,true);
  const xOrigins:number[]=[];
  const img = {addFlashFreePoly:(x:number)=>xOrigins.push(x),
    addFlashObround:(x:number)=>xOrigins.push(x)} as unknown as GerbvImage;
  for (const id of ids) assert.ok(render(img,id,1,0,0,0,false));
  assert.deepEqual(xOrigins,[0.25,0.25,0.1,0.25,0.25,0.1,-0.25,-0.25]);
  // 同一正式热槽的两环只生成一个光圈。异网或孔中的实例仍使用避让槽。
  const flashes: {x:number,y:number,angle:number,rings:{x:number,y:number}[][]}[]=[];
  const anti:number[]=[];
  const composite = {
    addFlashMultiPoly:(x:number,y:number,rings:{x:number,y:number}[][],angle:number)=>
      flashes.push({x,y,angle,rings}),
    addFlashObround:(x:number)=>anti.push(x),
  } as unknown as GerbvImage;
  for (const id of ids) assert.ok(render(composite,id,1,0,0,0,false));
  assert.deepEqual(anti,[0.1,0.1]);
  assert.deepEqual(flashes.map(f=>[f.x,f.rings.length]),[[0.25,2],[0.25,2],[-0.25,2]]);
  assert.ok(flashes[0]!.rings[0]!.length>4);
  assert.equal(flashes[0]!.rings[1]!.length,4);

  // 相同位置的两次引脚调用仍然独立。镜像只对局部 X 生效，旋转由光圈统一执行。
  const pin = thermalRegions({rows} as unknown as ProjectTables);
  for (let i=0;i<2;i++) assert.ok(pin(composite,ids[0]!,1,1000000,2000000,90,true));
  assert.equal(flashes.length,5);
  const placed=flashes[3]!;
  assert.deepEqual([placed.x,placed.y,placed.angle],[1,1.75,90]);
  assert.deepEqual(placed.rings[0]![0],{x:0.1,y:flashes[0]!.rings[0]![0]!.y});
  // 子环段链破损时，不能只出第一环，也不能把缺损热槽改判成避让槽。
  const broken=rows("pad_geometry_contour_segment")[0]!;
  broken.seq_no="10";
  const reject=thermalRegions({rows} as unknown as ProjectTables);
  assert.equal(reject(composite,ids[0]!,1,0,0,0,false),false);
  assert.equal(flashes.length,5);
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
  // 同样的两轴经正式连接槽投影时为清除曝光，不能沿用避让槽的暗闪。
  Object.assign(rows.pad_geometry[0]!,{ pad_use_type:"4", figure_name:"allegro_fig_11" });
  const relief = thermalRegions({rows:(k:keyof typeof rows)=>rows[k]??[]} as unknown as ProjectTables);
  assert.ok(relief(img,"s",2,1000000,2000000,90,true));
  assert.deepEqual(calls[1],[1,1.5,1.2,4,true]);
});

test("正片暗闪须有原生单环、普通槽名称引用及同片角度声明", () => {
  const text = "PROCESSING FILM < TOP >\nPlot negative NO\nFLASH SYM UNIT 90.000 NO DARK\n";
  const ring = readThermalFigures(symbol(), units, 0)(100,91)![0]!;
  const layer = { layerIndex:0, figType:2, sizeXMm:1, sizeYMm:1, regularFlashName:"UNIT",
    thermal:{key:100,rings:[ring],x:0,y:0}, thermalSizeXMm:0.2, thermalSizeYMm:0.2 };
  const pin = { xMm:0, yMm:0, angleDeg:90, drillMm:0.7, boardLevel:true, layerGeometries:[layer] };
  const board = {plotNegByLayer:[false,false],copperCount:2,comps:[],vias:[],pours:[],
    pads:[pin,{...pin,angleDeg:0},{...pin,onBottom:true},
      {...pin,layerGeometries:[{...layer,regularFlashName:"OTHER"}]},
      {...pin,layerGeometries:[{...layer,thermal:undefined}]}]} as unknown as AllegroBoard;
  const films = pinFilmDeclarations(text,["TOP","BOTTOM"]);
  resolveThermalPins(board, films);
  assert.deepEqual(board.pads.map(p => p.layerGeometries[0]!.figType), [22,2,2,2,2]);
  assert.ok(board.pads[0]!.layerGeometries[0]!.outline[1]!.isArc);
  assert.equal(layer.sizeXMm,1);
  assert.equal(pinFilmDeclarations(text+text,["TOP"])[0]!.darkFlashes.size,0);
});

test("负片长圆替代限定同层同栈及本岛实铜，独立槽优先", () => {
  const film = 'PROCESSING FILM < LAYER2_NET >\nPlot negative YES\n' +
    'No thermal flash for padstack "slot", regular pad used.\n';
  const films = pinFilmDeclarations(film,["TOP","L2_NET","L2_OTHER"]);
  assert.equal(films[2]!.regularReliefs.size,0);
  const rect = (r:number) => [[-r,-r],[r,-r],[r,r],[-r,r]].map(([x,y]) =>
    ({...emptyPt(),xMm:x!,yMm:y!}));
  const layer = {layerIndex:1,figType:11,antipad:{fig:11,w:2,h:3,x:0,y:0}};
  const pin = {xMm:2,yMm:0,drillMm:1,netName:"N",boardLevel:true,stackName:"slot",layerGeometries:[layer]};
  const board = {comps:[],vias:[],plotNegByLayer:[false,true,false],copperCount:3,
    pours:[{layerIndex:1,netName:"N",pts:rect(4),holes:[rect(1)]}],
    pads:[pin,{...pin,xMm:0},{...pin,xMm:4},{...pin,stackName:"other"},
      {...pin,layerGeometries:[{...layer,thermal:{key:2,rings:[rect(1)]}}]}]} as unknown as AllegroBoard;
  resolveThermalPins(board,films);
  const slots = board.pads.map(p=>p.layerGeometries[0]!);
  assert.deepEqual(slots.map(l=>!!l.regularRelief),[true,false,false,false,false]);
  assert.ok(slots[1]!.antipadActive);
  assert.ok(slots[4]!.thermalConnected);
  // Native16 未启用走线端点解析，过孔仍按各自网络和铜岛判定显式避让槽。
  // 依次覆盖同网实铜、岛内孔、边界和异网实铜四种位置。
  const via={...pin,stackName:"other"};
  board.vias=[via,{...via,xMm:0},{...via,xMm:4},{...via,netName:"OTHER"}] as unknown as AllegroBoard["vias"];
  resolveThermalPins(board);
  // 位于边界时证据不足，不绑定避让槽。
  assert.deepEqual(board.vias!.map(v=>!!v.layerGeometries[0]!.antipadActive),[false,true,false,true]);
});

test("负片无热槽无避让槽时，胶片声明的普通盘直接作为清除", () => {
  const film = 'PROCESSING FILM < LAYER2_GND >\nPlot negative YES\n' +
    'No thermal flash for padstack "P65X1P7SLT", regular pad used.\n';
  const films = pinFilmDeclarations(film, ["TOP", "L2_GND", "L6_PWR"]);
  const layer = { layerIndex: 1, figType: 11, sizeXMm: 1.5, sizeYMm: 2.55 };
  const pin = {
    xMm: 2, yMm: 0, drillMm: 0.65, netName: "GND", boardLevel: true,
    stackName: "P65X1P7SLT",
    layerGeometries: [layer, { ...layer, layerIndex: 2, antipad: { fig: 11, w: 1.5, h: 2.54, x: 0, y: 0 } }],
  };
  const board = {
    comps: [], vias: [], plotNegByLayer: [false, true, true], copperCount: 3,
    pours: [], pads: [pin, { ...pin, stackName: "other" }],
  } as unknown as AllegroBoard;
  resolveThermalPins(board, films);
  assert.equal(board.pads[0]!.layerGeometries[0]!.regularRelief, true);
  assert.equal(board.pads[0]!.layerGeometries[1]!.regularRelief, undefined);
  assert.equal(board.pads[1]!.layerGeometries[0]!.regularRelief, undefined);
});

/** 单层 Native16 孔栈，普通盘、热槽、避让盘均有独立的原生字。 */
function pinTable() {
  const at = 640, reg = at + 112 + 11*28, data = Buffer.alloc(reg + 24);
  const word = (pos:number, v:number) => data.writeUInt32LE(v,pos);
  word(0,0x130c03);
  word(at,0x1c); word(at+4,90); word(at+12,92); word(at+48,1<<16);
  word(reg-56,12); word(reg-52,1400); word(reg-48,2400);
  word(reg,12); word(reg+4,1500); word(reg+8,2500);
  const read = () => createPadReader(new NativeIndex(data,
    new Map([[91,"FLASH"],[92,"STACK"],[93,"FLASH"]]),128),units).read(90).layers[0]!;
  return { data, reg, word, read };
}

test("Native16 七字全零才是空热槽，残留名称、偏移和失效几何引用都不得降级", () => {
  const {word,reg,read} = pinTable();
  assert.ok(read().emptyThermalSlot);
  for (let off = -32; off <= -8; off += 4) {
    word(reg+off,1);
    assert.ok(!read().emptyThermalSlot);
    word(reg+off,0);
  }
  word(reg-28,23); word(reg-24,200); word(reg-20,200); word(reg-8,100);
  assert.ok(!read().thermal && !read().emptyThermalSlot);
});

test("显式空热槽仅对同网负片实铜内的通孔引脚选普通盘，局部内孔不消掉其它岛", () => {
  const rect = (r:number) => [[-r,-r],[r,-r],[r,r],[-r,r]].map(([x,y]) =>
    ({...emptyPt(),xMm:x!,yMm:y!}));
  const l = pinTable().read();
  const pin = {xMm:0,yMm:0,netName:"N",boardLevel:true,drillMm:1,layerGeometries:[l]};
  const board = {plotNegByLayer:[true,false],copperCount:2,comps:[],vias:[{...pin}],
    pours:[{layerIndex:0,netName:"N",pts:rect(4),holes:[rect(2)]},
      {layerIndex:0,netName:"N",pts:rect(1),holes:[]}],
    pads:[pin,{...pin,xMm:1.5},{...pin,netName:"F"},{...pin,xMm:4},{...pin,drillMm:0},
      {...pin,layerGeometries:[{...l,layerIndex:1}]},
      {...pin,layerGeometries:[{...l,emptyThermalSlot:undefined}]},
      {...pin,layerGeometries:[{...l,thermal:{key:10,rings:[rect(1)]}}]}]} as unknown as AllegroBoard;
  resolveThermalPins(board);
  const slots = board.pads.map(p => p.layerGeometries[0]!);
  assert.deepEqual(slots.map(s => s.regularRelief ? "R" : s.antipadActive ? "A" : s.thermalConnected ? "T" : "-"),
    ["R","A","A","-","-","-","-","T"]);
  assert.equal(slots[0]!.sizeXMm,1.5);
  assert.equal(slots[1]!.antipad!.w,1.4);
  assert.ok(!l.regularRelief && !board.vias[0]!.layerGeometries[0]!.regularRelief);
});

test("正片普通槽按 FDEF 名称键和闭合单环取形，字符串同名、断链及多环不能代替", () => {
  const {word,reg,read,data} = pinTable();
  symbol().copy(data,128);
  word(reg,2); word(reg+8,1500); word(reg-4,91); word(reg-32,91);
  word(reg-28,23); word(reg-24,200); word(reg-20,200); word(reg-8,100);
  const multi = read();
  word(128+88,80);
  const exact = read();
  word(reg-4,93);
  const alias = read();
  word(reg-4,91); word(reg-8,777);
  const broken = read();
  const pads = [exact,alias,multi,broken].map(l=>({
    xMm:0,yMm:0,angleDeg:90,boardLevel:true,drillMm:1,layerGeometries:[l]}));
  const board = {pads,comps:[],pours:[],vias:[],plotNegByLayer:[false],copperCount:1} as unknown as AllegroBoard;
  resolveThermalPins(board);
  const slots = board.pads.map(p=>p.layerGeometries[0]!);
  assert.deepEqual(slots.map(l=>l.figType),[22,2,2,2]);
  assert.equal(slots[0]!.sizeXMm,0.2);
  assert.equal(slots[0]!.outline[1]!.radiusMm,0.1);
  assert.equal(exact.sizeXMm,1.5);
});

// 盲孔从第二层开始。普通槽和热槽均以局部槽零寻址，名称相同但键不同不得替代。
test("17.2 正片只按同槽名称键和已验证的单环定义发布闪光符号",()=>{
  const data=Buffer.alloc(2200), start=256, pad=start+0x3fc;
  const put=(i:number,...values:number[])=>values.forEach((v,j)=>data.writeUInt32LE(v,i+j*4));
  put(0,0x140400);
  put(start,0x0100001c);
  put(start+44,2);
  put(start+64,250);
  put(pad-36,23,0,200,200,0,0,0,91,100);
  put(pad,2,0,600,600,0,0,0,91,0);
  const names=new Map([[91,"UNIT"],[92,"UNIT"]]);
  const rings=readThermalFigures(symbol(),units,0)(100,91)!;
  function read(n=1,bottom=false) {
    const geom=readPadGeom17(data,start,units,3,new Map(),
      (key,name)=>key===100 && name===91 ? rings.slice(0,n) : undefined,{names,positiveOnly:true})!;
    const pin={boardLevel:true,onBottom:bottom,angleDeg:0,xMm:0,yMm:0,drillMm:geom.drillMm,layerGeometries:geom.layers};
    const board={plotNegByLayer:[false,false,false],copperCount:3,pads:[pin],segs:[],comps:[],vias:[],pours:[]} as unknown as AllegroBoard;
    resolveThermalPins(board,undefined,true);
    const layer=board.pads[0]!.layerGeometries[0]!;
    return [layer.layerIndex,layer.figType,layer.sizeXMm,layer.outline.length];
  }
  assert.deepEqual(read(),[1,22,0.2,5]);
  // 多环、翻面、名称键不同和找不到定义都保留原生圆盘。
  const original=[1,2,0.6,0];
  assert.deepEqual(read(2),original);
  assert.deepEqual(read(1,true),original);
  put(pad+28,92);
  assert.deepEqual(read(),original);
  put(pad+28,91);put(pad-4,101);
  assert.deepEqual(read(),original);
});
