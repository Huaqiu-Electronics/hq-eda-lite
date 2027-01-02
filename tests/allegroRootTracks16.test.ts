import assert from "node:assert/strict";
import test from "node:test";
import { readTracks } from "../src/allegro/trackScan";
import type { AllegroBoard } from "../src/allegro/types";
import { AllegroUnits, kAlgUnitMm } from "../src/allegro/units";

const start = 128;
const track = start + 80;
const first = track + 80;
const second = first + 80;

function fixture() {
  const data = Buffer.alloc(second + 160);
  function write(at: number, ...values: number[]) {
    values.forEach((v, i) => data.writeUInt32LE(v >>> 0, at + 4 * i));
  }
  // The header sentinel owns a BRANCH, which owns a single two-segment TRACK.
  write(0x3c, 100, 101);
  write(start, 4, 101, 100, 100, 102);
  write(track, 0x02060005, 102, 101, 101);
  write(track + 48, 103);
  write(first, 0x16, 103, 104, 102, 0, 250, -3000, -1000, -2000, 0);
  write(second, 0x15, 104, 102, 102, 0, 250, -2000, 0, -1000, 0);
  return { data, write };
}

function decode(data: Buffer, nets: AllegroBoard["nets"] = []) {
  const board = {
    nets, comps: [], segs: [], notes: [], segLayout16: true, copperCount: 4,
    units: new AllegroUnits(kAlgUnitMm, 1000), fpDefKeys: new Set<number>(),
  } as unknown as AllegroBoard;
  readTracks(board, data, start, new Map([[701, "VCC"], [702, ""]]));
  return board.segs;
}

function filmLine(change?: (write: ReturnType<typeof fixture>["write"])=>void) {
  const data = Buffer.alloc(1152);
  function write(at:number, ...values:number[]) {
    values.forEach((v,i)=>data.writeUInt32LE(v>>>0,at+4*i));
  }
  // 胶片本身的数字序号与目标导体无关。成员子类 2 的 PACKAGE 与 ETCH 3 同片。
  write(128,0x05000038,10,0,11,700);
  write(208,0x39,11,10,12);
  write(288,0x0209003a,12,13,0);
  write(368,0x0306003a,13,11,0);
  write(448,0x02090014,20,80,80,0,821);
  write(528,0x15,821,20,20,0,250,-3000,500,-1000,500);
  change?.(write);
  const board = {
    nets:[], comps:[{key:80}], notes:[], segLayout16:true, copperCount:4,
    units:new AllegroUnits(kAlgUnitMm,1000), fpDefKeys:new Set([81]),
  } as unknown as AllegroBoard;
  readTracks(board,data,start,new Map([[700,"film"]]));
  return board.segs;
}

test("Native16 仅沿胶片成员和放置父链发布 PACKAGE 铜线，保留源坐标且不借网",()=>{
  const lines=filmLine();
  assert.deepEqual(lines.map(s=>[s.sourcePathKey,s.sourceKey,s.layerIndex,s.netName,s.x1Mm,s.widthMm]),
    [[20,821,3,"",-3,0.25]]);
  // 错误表头、循环、额外导体、定义副本、段断链或二义性均不能发布。
  for (const [at,...v] of [[216,99],[376,12],[376,999],[460,81],[460,0],[536,99],[540,99],
      [448,0x01090014],[608,0x0209003a,12,13,0]]) {
    assert.deepEqual(filmLine(write=>write(at!,...v)),[]);
  }
  assert.deepEqual(filmLine(write=>{
    write(376,14);
    write(608,0x0106003a,14,11,0);
  }),[]);
  // 同一个导体有两张不同的胶片时，不能任选其中一张。
  assert.deepEqual(filmLine(write=>{
    write(608,0x06000038,30,0,31,700);
    write(688,0x39,31,30,32);
    write(768,0x0306003a,32,31,0);
  }),[]);
  // 第二张片的组头带状态位时，仍须看见这张片并停止投影。
  assert.deepEqual(filmLine(write=>{
    write(608,0x06000038,30,0,31,700);
    write(688,0x10039,31,30,32);
    write(768,0x0306003a,32,31,0);
  }),[]);
});

test("Native16 board BRANCH preserves unassigned copper, negative coordinates and path order", () => {
  const { data } = fixture();
  const segs = decode(data);
  assert.deepEqual(segs.map(s => [s.sourcePathKey, s.sourceKey, s.netName, s.layerIndex,
    s.widthMm, s.x1Mm, s.y1Mm, s.x2Mm, s.y2Mm]), [
    [102, 103, "", 2, 0.25, -3, -1, -2, 0],
    [102, 104, "", 2, 0.25, -2, 0, -1, 0],
  ]);
});

test("Native16 unreferenced, ambiguous or broken board paths publish no partial copper", () => {
  // Corrupt each reference separately. A valid prefix or a nearby stroke cannot repair it.
  for (const [at, value] of [
    [0x40, 0], [start + 12, 404], [start + 8, 101], [track + 12, 404],
    [track + 8, 102], [track, 0x02070005], [second + 12, 404],
    [second + 8, 103], [first + 8, 405],
  ] as const) {
    const { data, write } = fixture();
    write(at, value);
    assert.deepEqual(decode(data), [], String(at));
  }
  const { data } = fixture();
  data.copy(data, second + 80, second, second + 80);
  assert.deepEqual(decode(data), []);
});

test("Native16 duplicate NET keys require a real string reference, even for empty names", () => {
  const { data, write } = fixture();
  // Append a NET and a reference array after the segments.
  const net = second + 80;
  const duplicate = net + 80;
  const extended = Buffer.alloc(duplicate + 80);
  write(0x3c, 0, 0);
  write(net, 0x1b, 100, 0, 701, 0, 0, 101);
  data.copy(extended);
  extended.writeUInt32LE(0x1b, duplicate);
  extended.writeUInt32LE(100, duplicate + 4);
  const nets = [{ key: 100, name: "VCC" }];
  assert.deepEqual(decode(extended, nets).map(s => s.netName), ["VCC", "VCC"]);
  // A second valid record is ambiguous and must not be selected by scan order.
  extended.writeUInt32LE(702, duplicate + 12);
  assert.deepEqual(decode(extended, nets), []);
});

test("Native16 热桥端点在本分支和物理层内必须有唯一导体面", () => {
  // 构造两段 TRACK，第一端引用 SHAPE。第二端为未索引的焊盘。
  function bridge(records: number[][], reverse = false) {
    const { data, write } = fixture();
    write(track + 16, 0x8020);
    write(track + 28, reverse ? 222 : 220);
    write(track + 40, reverse ? 220 : 222);
    const buf = Buffer.alloc(data.length + records.length * 80);
    data.copy(buf);
    records.forEach((words, i) => words.forEach((word, k) =>
      buf.writeUInt32LE(word, data.length + i * 80 + k * 4)));
    return decode(buf).map(s => [s.sourceKey, s.layerIndex]);
  }
  const actual = [0x02060228, 220, 101, 101];
  const offLayer = [0x01060028, 220, 101, 101];
  const offBranch = [0x02060028, 220, 304, 304];
  // 假头在真记录之前或之后均不应遮蔽真记录。调换两端仍须保留段链顺序。
  for (const reverse of [true, false]) {
    assert.deepEqual(bridge([offBranch, actual, offLayer], reverse), [[103, 2], [104, 2]]);
    assert.deepEqual(bridge([offLayer, actual, offBranch], reverse), [[103, 2], [104, 2]]);
  }
  // 同分支同层重复、无有效面、两个不同面以及非 ETCH 记录均不能确定所有者。
  for (const records of [[actual, actual], [offBranch, offLayer], [offLayer], [offBranch],
    [actual, [0x02060028, 222, 101, 101]], [[0x02070028, 220, 101, 101]]]) {
    assert.deepEqual(bridge(records), []);
  }
});
