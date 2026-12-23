import assert from "node:assert/strict";
import test from "node:test";
import { copperFilms } from "../src/allegro/copperFilm";
import { copperPlotOptions, filmYesFlagsForLayers } from "../src/allegro/artworkSuppress";

const start = 0x100;
const names = new Map([[41,"plane-a"],[42,"drawing"],[43,"Other"]]);
const layers = ["TOP","SIG9"];

/** Build a typed sentinel chain with unrelated record keys and a real group backlink. */
function fixture(rows: number[][], inline = false) {
  const b = Buffer.alloc(start+rows.length*256);
  const put = (offset:number, value:number) => b.writeUInt32LE(value,offset);
  put(0,inline ? 0x130c03 : 0x131504);
  put(0xac,99);
  put(0xb0,100);
  rows.forEach((codes,i) => {
    const film = start+256*i, group = 200+i, first = 300+16*i;
    put(film,0x03010038);
    put(film+4,100+i);
    put(film+8,i === rows.length-1 ? 99 : 101+i);
    put(film+12,group);
    if (inline) b.write("plane-a",film+16); else put(film+16,41+i);
    put(film+(inline ? 36 : 24),750);
    put(film+64,0x39);
    put(film+68,group);
    put(film+72,100+i);
    put(film+76,first);
    codes.forEach((code,j) => {
      const at = film+80+j*16;
      put(at,code*65536+0x3a);
      put(at+4,first+j);
      put(at+8,j === codes.length-1 ? group : first+j+1);
    });
  });
  return b;
}

const copper = [0x112,0x10c,0x106];
const read = (b: Buffer) => copperFilms(b,start,names,layers);

test("FILM 以内嵌名或字符串键定位，保留物理层、绘制次序、笔宽和极性", () => {
  for (const inline of [true,false]) {
    const b = fixture([[0xfd01,...copper,0xfa01]],inline);
    assert.deepEqual(read(b),[undefined,{name:"PLANE-A",width:750,etchAfterPads:true,
      negative:true,outline:true,tooling:true,composite:false}]);
  }
  const reversed = fixture([[...copper].reverse()]);
  reversed.writeUInt32LE(0x01000038,start);
  assert.equal(read(reversed)[1]!.etchAfterPads,false);
  assert.equal(read(reversed)[1]!.negative,false);
});

test("组合图不覆盖独立铜片，重复候选、混层、断链及父键错误不提供部分结果", () => {
  assert.equal(read(fixture([copper,[...copper,0xfd09]]))[1]?.name,"PLANE-A");
  assert.equal(read(fixture([copper,copper]))[1],undefined);
  assert.equal(copperFilms(fixture([copper,copper]),start,names,["TOP","drawing"])[1]?.name,"DRAWING");
  for (const codes of [[0x112,12,0x106],[...copper,0x106],copper.slice(1)]) {
    assert.equal(read(fixture([codes]))[1],undefined);
  }
  for (const [at,key] of [[8,100],[72,101],[88,999],[120,300]] as const) {
    const b = fixture([copper]);
    b.writeUInt32LE(key,start+at);
    assert.equal(read(b)[1],undefined);
  }
  assert.equal(read(fixture([copper]).subarray(0,start+120))[1],undefined);
});

test("抑制和热闪替代按原始片名和极性绑定，不能靠子类尾号或相似名称借用", () => {
  const films = read(fixture([copper]));
  const body = 'PROCESSING FILM < plane-a >\nPlot negative YES\nSuppress unconnected internal pads DYNAMIC\n' +
    'No thermal flash for padstack "P", regular pad used.\n';
  const options = (s:string) => copperPlotOptions(s,films)[1]!;
  assert.ok(options(body).dynamic && options(body).suppress);
  assert.ok(options(body).pins.regularReliefs.has("P"));
  for (const s of [body+body,body.replace("YES","NO"),body.replace("plane-a","plane_a"),""]) {
    assert.equal(options(s).suppress,false);
    assert.equal(options(s).pins.regularReliefs.size,0);
  }
  assert.deepEqual(filmYesFlagsForLayers(["TOP","SIG9","GND"],new Set(["L2","L3_GND"])),[false,false,false]);
});
