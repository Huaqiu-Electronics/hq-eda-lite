import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { plottedFilmPolarities } from "../src/allegro/artworkSuppress";
import { projectFilms172 } from "../src/allegro/films172";
import type { AllegroBoard } from "../src/allegro/types";
import { copperFilms, negativeRectOversize } from "../src/allegro/copperFilm";
import { drawingShapes16 } from "../src/allegro/drawingShapes16";
import { etchRectangle } from "../src/allegro/polyScan";
import { AllegroUnits } from "../src/allegro/units";
import { readArcTriple } from "../src/allegro/buf";
import { loadAllegroBoard } from "../src/allegro/scan";

test("BRD FILM suppression uses the linked group byte, independent of adjacent options", () => {
  const data = Buffer.alloc(512);
  const put = (at: number, value: number) => data.writeUInt32LE(value,at);
  const film = 256, group = 320;
  put(0,0x140404);
  put(0xac,99);
  put(0xb0,100);
  put(film,0x01000038);
  put(film+4,100);
  put(film+8,99);
  put(film+12,200);
  put(film+16,41);
  put(film+24,750);
  put(group,0x39);
  put(group+4,200);
  put(group+8,100);
  put(group+12,300);
  [0x112,0x10c,0x106].forEach((code,i) => {
    const member = 384+i*16;
    put(member,code*65536+0x3a);
    put(member+4,300+i);
    put(member+8,i===2 ? 200 : 301+i);
  });
  const read = () => copperFilms(data,film,new Map([[41,"L2"]]),["TOP","L2"])[1];
  data[group+45]=1;
  assert.equal(read()?.suppressUnused,true);
  for (const value of [1,2,255]) {
    data[group+46]=value;
    assert.equal(read()?.name,"L2");
    assert.ok(!read()?.suppressUnused);
  }
  data[group+46]=0;
  // 负片组尾只在可达、完整且一致时生效。正片不可借用其值。
  put(0,0x131504);
  put(group+56,1234);
  assert.equal(read()?.rectOversize,undefined);
  put(film,0x01010038);
  const neg=read()!;
  assert.equal(negativeRectOversize([neg,{...neg,negative:false,rectOversize:8}]),1234);
  assert.equal(negativeRectOversize([neg,{...neg,rectOversize:0}]),0);
  assert.equal(negativeRectOversize([neg,{...neg,rectOversize:undefined}]),0);
  data.copy(data,group+52,384,432);
  data.fill(0,group+52+48,432);
  assert.equal(read()?.rectOversize,undefined);
  put(group+8,101);
  assert.equal(read(),undefined);
});

/** 标志来自设计头和 ETCH 物理层，不能由片名、片序或相邻的布尔项推定。 */
test("动态抑制保留外层及未授权层，逐片静态模式与板级模式分开", () => {
  const data = Buffer.alloc(0x900);
  const put = (at: number,value: number) => data.writeUInt32LE(value,at);
  const etch = [0x88001,0x103,0x8003,0x108002].map((flags,i) => ({name:"layer"+i,flags}));
  const names = new Map(etch.map((_,i) => [100+i,"film"+i]));
  const start = 0x400;
  put(0,0x131504);
  put(0xac,99);
  put(0xb0,100);
  // 链从顶到底，各片有独立的组及 ETCH、PIN、VIA 成员。
  for (let i=0;i<etch.length;i++) {
    const film=start+i*256, group=film+64, first=300+3*i;
    [0x38,100+i,i===3?99:101+i,200+i,100+i].forEach((v,j)=>put(film+j*4,v));
    [0x39,200+i,100+i,first].forEach((v,j)=>put(group+j*4,v));
    // 两个内层只有一层要求静态抑制，便于观察关闭动态模式后的状态。
    data[group+46]=Number(i!==2);
    [6,12,18].forEach((kind,j) => {
      const member=group+64+j*16;
      put(member,((i<<8)+kind)*65536+0x3a);
      put(member+4,first+j);
      put(member+8,j===2?200+i:first+j+1);
    });
  }
  const modes = (entries=etch) => copperFilms(data,start,names,etch.map(e=>e.name),undefined,entries)
    .map(f => !f ? -1 : f.suppressDynamic ? 2 : Number(!!f.suppressUnused));
  // 动态打开时，两个内层采用相同连通规则，关闭时分别回到原片设置。
  put(0x190,0x2000);
  assert.deepEqual(modes(),[0,0,1,0]);
  put(0x190,0x6008);
  assert.deepEqual(modes(),[0,2,2,0]);
  // 层名顺序或层数不一致时不能把某层的抑制位移给相邻层。
  assert.deepEqual(modes(etch.slice(0,-1)),[0,0,1,0]);
  assert.deepEqual(modes([...etch].reverse()),[0,0,1,0]);
  // 相同的设计头也不能令未验证的旧修订继承新修订的语义。
  put(0,0x131503);
  assert.deepEqual(modes(),[0,0,1,0]);
  // 17.2 的逐层授权位独立于 PLANE 类型和板级开关。
  put(0,0x140400);
  for (const flags of [0x100,0x300,0x500,0x700]) {
    etch[1]!.flags=flags;
    etch[2]!.flags=0x8600;
    // 仅 PIN 保持独立片设置。未授权的层仍能识别动态来源，但没有过孔抑制权。
    assert.deepEqual(modes(),[0,flags===0x300?0:2,2,0]);
    const film = copperFilms(data,start,names,etch.map(e=>e.name),undefined,etch)[1]!;
    assert.equal(!!film.suppressUnused,Boolean(flags & 0x400));
  }
  put(0x190,0);
  assert.deepEqual(modes(),[0,0,1,0]);
  // 无效组回指不能借设计开关发布该片的连接状态。
  put(0x190,0x4000);
  put(start+256+64+8,100);
  assert.deepEqual(modes(),[0,-1,2,0]);
  // 制片主链断开时所有候选均不可用，包括此前完整的组。
  put(start+3*256+8,100);
  assert.deepEqual(modes(),[-1,-1,-1,-1]);
});

test("17.2 ETCH FRECT rotates about its first corner and requires the final angle", () => {
  const units = new AllegroUnits(3,1000);
  const data = Buffer.alloc(68);
  data.writeUInt32LE(0x140404);
  [1000,2000,4000,3000].forEach((n,i)=>data.writeInt32LE(n,36+i*4));
  data.writeInt32LE(180000,64);
  const ring = etchRectangle(data,0,units,false)!;
  assert.deepEqual(ring.map(p=>[p.xMm,p.yMm]),[[1,2],[-2,2],[-2,1],[1,1],[1,2]]);
  assert.equal(etchRectangle(data.subarray(0,67),0,units,false),undefined);
});

// Observe even failed probes. An empty directory alone would hide fallback lookups.
const source = path.resolve(__dirname,"../../temp-samples/Allegro_1000/boards/AR0199/plot.brd");
test("repoured BRD is the only board input", { skip: !fs.existsSync(source) }, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"single-brd-"));
  const input = path.join(dir,"input.brd");
  t.after(() => fs.rmSync(dir,{ recursive: true, force: true }));
  fs.copyFileSync(source,input);
  const unexpected = new Set<string>();
  for (const method of ["existsSync","openSync","readFileSync","statSync","readdirSync"] as const) {
    const original = fs[method];
    t.mock.method(fs,method,(...args: unknown[]) => {
      const file = args[0];
      if (typeof file === "string" && path.resolve(file).startsWith(dir+path.sep) && path.resolve(file)!==input)
        unexpected.add(file);
      return Reflect.apply(original,fs,args);
    });
  }
  const board = loadAllegroBoard(input);
  // 同目录出片日志只补充毫米网格、热闪替代和本次抑制模式，不读取参考 Gerber。
  const plotLogs = new Set(["audit/photoplot.log","Gerber/photoplot.log","photoplot.log"].map(rel => path.join(dir, rel)));
  assert.deepEqual([...unexpected].filter(file => !plotLogs.has(file)),[]);
  assert.deepEqual(board.viaSuppressByLayer,[false,true,true,true,true,false]);
  // Unnumbered mechanical pins must remain distinct even when they share a stack.
  const holes = board.pads.filter(p => p.refdes==="J1" && p.isMechanical && !p.number);
  assert.equal(new Set(holes.map(p=>p.sourcePinKey)).size,2);
  assert.equal(holes.length,2);
  for (const pin of holes) {
    assert.equal(pin.stackName,"C102HN102");
    assert.equal(pin.drillMm,board.units.rawToMm(4020));
    assert.equal(pin.layerGeometries.find(l=>l.layerIndex===0)?.sizeXMm,board.units.rawToMm(980));
  }
  // Compare every decoded arc to its original record, including both sweep directions.
  const data = fs.readFileSync(input);
  const arcs = board.segs.filter(s=>s.isArc);
  assert.equal(arcs.length,17);
  const byKey = new Map(arcs.map(a=>[a.sourceKey,a]));
  const scale = board.units.unitToMm()/board.units.divOrDef();
  for (let i=0;i+84<=data.length;i+=4) {
    if (data.readUInt16LE(i)!==1) continue;
    const a=byKey.get(data.readUInt32LE(i+4));
    if (!a || a.sourcePathKey!==data.readUInt32LE(i+12)) continue;
    const c=readArcTriple(data,i+44)!;
    assert.deepEqual([a.cxMm,a.cyMm,a.radiusMm,a.clockwise],
      [c.x*scale,c.y*scale,c.r*scale,!!(data[i+3]!&0x40)]);
    byKey.delete(a.sourceKey);
  }
  assert.equal(byKey.size,0);
});

test("17.2 工艺片 FRECT 读取末字并绕首角旋转，截断角度时拒绝整条链",()=>{
  const units=new AllegroUnits(3,1000);
  const at=0x100, layer=0xec09;
  const data=Buffer.alloc(at+68);
  data.writeUInt32LE(0x140404);
  data.writeUInt32LE(101,0x54);
  data.writeUInt32LE(102,0x58);
  data.writeUInt32LE(layer*65536+0x0e,at);
  [102,101,101].forEach((v,i)=>data.writeUInt32LE(v,at+4+4*i));
  [1000,2000,4000,3000].forEach((n,i)=>data.writeInt32LE(n,at+36+i*4));
  const film={use:"pastemask" as const,process:true,onBottom:true,widthMm:0};
  const read=(bytes:Buffer)=>drawingShapes16(bytes,at,{units},new Set(),new Map([[layer,film]]));
  for (const angle of [90000,180000,270000,-90000]) {
    data.writeInt32LE(angle,at+64);
    const expected=etchRectangle(data,at,units,false)!.slice(0,4).reverse();
    const actual=read(data)[0]!.pts;
    const xy=(p:{xMm:number,yMm:number})=>[units.mmToRaw(p.xMm)+0,units.mmToRaw(p.yMm)+0];
    assert.deepEqual(actual.map(xy),expected.map(xy));
    assert.deepEqual(read(data.subarray(0,at+67)),[]);
  }
});

// 同一块板的机械孔可使用不同的栈模式，有编号的 GND 引脚与机械孔不能共享保留位。
const dynamicSource = path.resolve(__dirname, "../../temp-samples/Allegro_1000/boards/AR0343/plot.brd");
test("17.2 DYNAMIC 只为无编号无网机械孔保留普通盘", { skip: !fs.existsSync(dynamicSource) }, () => {
  const board = loadAllegroBoard(dynamicSource);
  const holes = board.pads.filter(p => p.isMechanical && p.drillMm > 0 && !p.number && !p.netName);
  const electrical = board.pads.filter(p => p.stackName === "C47H37" && p.number && p.netName);
  assert.equal(holes.length, 10);
  assert.equal(electrical.length, 12);
  assert.ok(holes.every(p=>p.keepUnusedInternal));
  assert.ok(electrical.every(p=>!p.keepUnusedInternal));
});

// 同层有名称等于层名的负片及一张实际出片的正片。日志不能给板内不存在的片提供极性。
test("17.2 同层铜片只有唯一同名同极性记录可以消歧", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"allegro-film-"));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const data = Buffer.alloc(1024), start=512;
  const put=(off:number,n:number) => data.writeUInt32LE(n,off);
  put(0,0x140400); put(0xac,99); put(0xb0,100);
  for (const i of [0,1]) {
    const at=start+192*i, first=300+i*3;
    [i ? 0x38 : 0x10038,100+i,i ? 99 : 101,200+i,40+i].forEach((v,k)=>put(at+4*k,v));
    [0x39,200+i,100+i,first].forEach((v,k)=>put(at+64+4*k,v));
    [0x112,0x10c,0x106].forEach((code,k)=>{
      const offset=at+128+16*k;
      put(offset,code*65536+58); put(offset+4,first+k); put(offset+8,k===2 ? 200+i : first+k+1);
    });
  }
  const read=(body:string) => {
    fs.writeFileSync(path.join(dir,"photoplot.log"),body);
    const log=plottedFilmPolarities(path.join(dir,"board.brd"));
    return copperFilms(data,start,new Map([[40,"GND"],[41,"OUT"]]),["TOP","GND"],undefined,undefined,log)[1];
  };
  const positive="PROCESSING FILM <OUT>\nPlot negative NO\n";
  assert.equal(read(positive)?.name,"OUT");
  assert.equal(read(positive)?.negative,false);
  for (const text of ["",positive+positive,positive.replace("NO","YES"),positive+"PROCESSING FILM <GND>\nPlot negative YES\n"])
    assert.equal(read(text)?.name,"GND");
});

// STR 键低位与属性类型相同，只有字串和包装完整互指才能排除假属性。
test("17.2 STR 键与属性头冲突不截断铜片文字链", () => {
  const data=Buffer.alloc(1024), start=256, at=448, str=508;
  const put=(off:number,n:number)=>data.writeUInt32LE(n,off);
  put(0,0x140400); put(0x8c,99); put(0x90,100);
  put(start,0x80036); put(start+16,1);
  put(start+40,200); put(start+44,100); put(start+60,10);
  [0x14010030,100,99,99,0,0x10001,0,0x10003,0,0,123,234].forEach((v,k)=>put(at+4*k,v));
  [0x14010031,0x10003,100,123,234,0x20000,65].forEach((v,k)=>put(str+4*k,v));
  const read=(extra:number[]=[])=>{
    const board={comps:[],copperCount:1,boardSubNames:{20:"ALL"},units:new AllegroUnits(),
      gfx:[],texts:[],fpDefKeys:new Set()} as unknown as AllegroBoard;
    projectFilms172(data,start,board,[{name:"SIG",width:10,drawingFormats:[0x1401,...extra],negative:false,
      etchAfterPads:false,outline:false,tooling:false,composite:false,pin:true,via:true}]);
    return board.texts.map(t=>t.text);
  };
  assert.deepEqual(read(),["A"]);
  // 组合片中内置的装配、引脚编号与禁布区不依赖板级子类表。未知组合仍整组拒绝。
  const common=[0xf909,0xfd0a,0xfb0b,0xfc0b,0xfd0b,0xfd0e];
  assert.deepEqual(read([...common,0xfc09,0xfc0d]),["A"]);
  assert.deepEqual(read([...common,0xfd09,0xfd0d]),["A"]);
  assert.deepEqual(read([...common,0xfb0a]),[]);
  put(str+16,235);
  assert.deepEqual(read(),[]);
});
