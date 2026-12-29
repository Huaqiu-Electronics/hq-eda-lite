import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { copperFilms } from "../src/allegro/copperFilm";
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
  put(group+8,101);
  assert.equal(read(),undefined);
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
  assert.deepEqual([...unexpected],[]);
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
