import test from "node:test";
import assert from "node:assert/strict";
import { linkBases172 } from "../src/allegro/baseLinks16.js";
import { AllegroUnits } from "../src/allegro/units.js";
import type { AllegroPoly } from "../src/allegro/types.js";

function fixture() {
  const data = Buffer.alloc(1800);
  const put = (at: number, ...words: number[]) =>
    words.forEach((v,i) => data.writeUInt32LE(v, at + 4*i));
  put(0,0x140400);
  put(128,0x150028,81);
  put(164,87,101,0,0,82);
  put(224,0xc002c,82,81,81);
  put(252,83);
  // 17.2 数组中可有版本索引与空槽。对象引用必须按 NET、ETCH 类型核实。
  put(320,0x37,83,82,0,100,5,0,71,0,11,4,12);
  put(780,0x60028,11);
  put(860,0x60228,12);
  put(940,0x150034,87,81,81,0,0,111);
  function rectangle(at: number, key: number, owner: number, lo: number, hi: number) {
    const corners = [[lo,lo],[hi,lo],[hi,hi],[lo,hi]];
    corners.forEach((p,i) => put(at+44*i,21,key+i,i===3 ? owner : key+i+1,owner,
      0,0,0,...p,...corners[(i+1)%4]!));
  }
  rectangle(1000,101,81,0,100);
  rectangle(1200,111,87,10,20);
  return data;
}

function decode(data: Buffer) {
  const pours: AllegroPoly[] = [11,12].map(sourceKey => ({
    sourceKey,layerIndex: 0,netName: "SIGNAL",pts: [],holes: [[],[]],
  }));
  linkBases172(data,128,{units: new AllegroUnits(3,1000),copperCount: 2,pours,nets: [{key:71,name:"SIGNAL"}]});
  return pours;
}

test("17.2 shares the declared BASE and permanent void without copying island holes", () => {
  // 两个 ETCH 成员指向同一编辑源，各自保留原有的实际开窗。
  const [a,b] = decode(fixture());
  assert.equal(a!.sourceOuter!.length,5);
  assert.equal(a!.sourceHoles!.length,1);
  assert.equal(a!.sourceHoles![0]!.length,5);
  assert.equal(a!.sourceOuter,b!.sourceOuter);
  assert.equal(a!.sourceHoles,b!.sourceHoles);
  assert.deepEqual(a!.holes,[[],[]]);
});

test("a two-arc permanent hole retains both arcs and rejects retracing", () => {
  const data = fixture();
  for (const [at,key,next,x,end] of [[1200,111,112,10,30],[1300,112,87,30,10]] as const) {
    [0x40000001,key,next,87,0,0,0,x,20,end,20].forEach((v,i) => data.writeUInt32LE(v,at+i*4));
    // 双精度值在 ARC 中按高字在前存放。
    [20,20,10].forEach((v,i) => {
      const bits = Buffer.alloc(8);
      bits.writeDoubleLE(v);
      data.writeUInt32LE(bits.readUInt32LE(4),at+44+8*i);
      data.writeUInt32LE(bits.readUInt32LE(0),at+48+8*i);
    });
  }
  const ring = decode(data)[0]!.sourceHoles![0]!;
  assert.equal(ring.length,3);
  assert.ok(ring[1]!.isArc && ring[2]!.isArc);
  data.writeUInt32LE(1,1300);
  assert.ok(decode(data).every(p => !p.sourceOuter));
});

test("17.2 rejects foreign layouts, incomplete groups and broken void geometry", () => {
  // 版本、TABLE 回指、数组前驱、尾页、重复成员、跨层、孔归属、孔端点。
  for (const [offset,value] of [[0,0x140900],[232,999],[328,999],[332,999],[364,11],
                                 [860,0x1060228],[952,999],[1228,13]] as const) {
    const data = fixture();
    data.writeUInt32LE(value,offset);
    assert.ok(decode(data).every(p => !p.sourceOuter && !p.sourceHoles),String(offset));
  }
});

test("17.2 requires agreement between the ETCH links and the entire TABLE", () => {
  const data = fixture();
  // 正向表分别指向 11 和 12。每条 0x26 链由对应的岛键封尾。
  for (const [shape,owner,link,key] of [[780,11,1480,91],[860,12,1520,92]] as const) {
    data.writeUInt32LE(key,shape+52);
    [0x26,key,owner,owner,82].forEach((v,i) => data.writeUInt32LE(v,link+i*4));
  }
  assert.ok(decode(data).every(p => p.sourceOuter?.length === 5));
  // 丢失尾岛、错误归属、回链成环、错表及单侧缺少引用均不得发布部分 BASE。
  for (const [offset,value] of [[364,0],[1532,11],[1528,92],[1536,81],[912,0]] as const) {
    const broken = Buffer.from(data);
    broken.writeUInt32LE(value,offset);
    for (const island of decode(broken)) {
      assert.equal(island.sourceOuter,undefined,String(offset));
      assert.deepEqual(island.sourceHoles,[]);
      assert.deepEqual(island.holes,[[],[]]);
    }
  }
});

test("17.2 validates each BOUNDARY owner through indirect TABLE links", () => {
  const data = fixture();
  // +8 为后继，+12 为所属边界。+16 不是寻表指针。
  data.writeUInt32LE(95, 180);
  for (const [at, key, next] of [[1500,95,96],[1540,96,82]] as const) {
    [0x26,key,next,81,999].forEach((v,i) => data.writeUInt32LE(v,at+4*i));
  }
  assert.ok(decode(data).every(p => p.sourceOuter?.length === 5));
  // 仍有可见 TABLE 也不能修复断链，更不能把别的边界分配给这两个岛。
  for (const [at, bad] of [[1512,99],[1552,99],[1548,95],[1508,97],[1544,95],[232,99],[236,99]] as const) {
    const bytes = Buffer.from(data);
    bytes.writeUInt32LE(bad,at);
    for (const p of decode(bytes)) {
      assert.equal(p.sourceOuter,undefined);
      assert.deepEqual(p.holes,[[],[]]);
    }
  }
});

test("a broken BOUNDARY must not promote dynamic island clearances to BASE voids", () => {
  const data = fixture();
  // 岛回链仍然有效。破坏边界到表的联系，整组都不能继承表上的永久孔。
  for (const [shape,owner,link,key] of [[780,11,1480,91],[860,12,1520,92]] as const) {
    data.writeUInt32LE(key,shape+52);
    [0x26,key,owner,owner,82].forEach((v,i) => data.writeUInt32LE(v,link+i*4));
  }
  for (const [at, bad] of [[180,0],[232,999],[236,999]] as const) {
    const bytes = Buffer.from(data);
    bytes.writeUInt32LE(bad,at);
    for (const p of decode(bytes)) {
      assert.equal(p.sourceOuter,undefined);
      assert.deepEqual(p.sourceHoles,[]);
      assert.deepEqual(p.holes,[[],[]]);
    }
  }
});

/** 末页才声明 NET。短首页、空槽和跨页重复的非对象索引都不能截断整组。 */
function pagedFixture() {
  const data=Buffer.concat([fixture(), Buffer.alloc(1200)]);
  function put(at:number,...words:number[]) {
    words.forEach((v,i)=>data.writeUInt32LE(v,at+4*i));
  }
  put(320,0x37,83,82,84,100,3,0,11,0,4);
  put(1832,0x37,84,83,85,100,3,0,4,12,0);
  put(2312,0x37,85,84,0,100,1,0,71);
  for (const [shape,owner,link,key] of [[780,11,1480,91],[860,12,1520,92]] as const) {
    put(shape+52,key);
    put(link,0x26,key,owner,owner,82);
  }
  return data;
}

test("17.2 跨页铜岛要验证全部正向成员、反向关联和末页网络",()=>{
  const [a,b]=decode(pagedFixture());
  assert.equal(a!.sourceBaseKey,81);
  assert.equal(b!.sourceBaseKey,81);
  assert.equal(a!.sourceOuter,b!.sourceOuter);
  assert.equal(a!.sourceHoles?.length,1);
  assert.equal(a!.sourceHoles,b!.sourceHoles);
  assert.notEqual(a!.holes,b!.holes);
});

test("17.2 续页损坏、交叉重键、漏岛或没有网络时不发布任何成员前缀",()=>{
  // 前驱错误、自环、返回首页、容量越界、尾页断开、跨页同键、漏岛、漏网与回指错误。
  for (const [offset,value] of [[1840,82],[1844,84],[2324,83],[2328,101],[1844,999],
      [1864,11],[1864,0],[2340,0],[1536,84],[1848,2],[1852,101],[912,0]] as const) {
    const data=pagedFixture();
    data.writeUInt32LE(value,offset);
    for (const p of decode(data)) {
      assert.equal(p.sourceOuter,undefined,String(offset));
      assert.equal(p.sourceBaseKey,undefined,String(offset));
      assert.deepEqual(p.holes,[[],[]]);
    }
  }
  assert.ok(decode(pagedFixture().subarray(0,2312+427)).every(p=>!p.sourceOuter));
});
