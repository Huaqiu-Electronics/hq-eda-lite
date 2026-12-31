import assert from "node:assert/strict";
import test from "node:test";
import { NativeIndex, readObjects } from "../src/allegro/objects";
import { readTracks } from "../src/allegro/trackScan";
import type { AllegroBoard } from "../src/allegro/types";
import { AllegroUnits, kAlgUnitMm } from "../src/allegro/units";

function decode(change?: [number, number]) {
  const data = Buffer.alloc(1024);
  const write = (at: number, ...words: number[]) =>
    words.forEach((value, i) => data.writeUInt32LE(value, at + i * 4));
  // 普通记录、带状态记录和哨兵形成完整 NET 表，第三条同型记录在表外。
  write(0x64, 1000, 1001);
  write(128, 0x1b, 1001, 1002, 701);
  write(256, 0x21b, 1002, 1000, 702, 0, 0, 2001);
  write(384, 0x21b, 1003, 1000, 703);
  // 分支指向带状态网络。路径引用后续唯一的源线段。
  write(512, 4, 2001, 1002, 1002, 3001);
  write(640, 0x01060005, 3001, 2001, 2001);
  write(688, 4001);
  write(768, 0x15, 4001, 3001, 3001, 0, 200, 0, 0, 2000, 0);
  if (change) write(...change);
  // 表外候选也有合法字符串引用，不能仅按名称表发布。
  const names = new Map([[701, "CORE"], [702, "CLK"], [703, "OTHER"]]);
  const index = new NativeIndex(data, names, 128);
  const units = new AllegroUnits(kAlgUnitMm, 1000);
  const objects = readObjects(index, units);
  const board = {
    ...objects, units, segLayout16: true, copperCount: 2, segs: [], notes: [],
  } as unknown as AllegroBoard;
  readTracks(board, data, 128, names);
  return { board, branchName: index.netName(2001) };
}

test("完整 NET 链发布带状态网络和前序网络，走线与引脚分支使用同一名称", () => {
  const { board, branchName } = decode();
  assert.deepEqual(board.nets.map((n) => n.name).sort(), ["CLK", "CORE"]);
  assert.equal(branchName, "CLK");
  assert.deepEqual(board.segs.map((s) => [s.netName, s.sourcePathKey, s.sourceKey]), [["CLK", 3001, 4001]]);
});

test("链外、环、断链、歧义键及无效名称不能发布带状态的网络", () => {
  for (const change of [
    [0x68, 0], [136, 1000], [264, 1001], [264, 999], [268, 999], [388, 1002],
    [388, 1001], [256, 0x11b],
  ] as [number, number][]) {
    const { board, branchName } = decode(change);
    assert.equal(branchName, "", String(change));
    assert.deepEqual(board.segs, [], String(change));
    assert.ok(!board.nets.some((n) => n.key === 1002));
  }
});

function netPayload(change?: (write: (at: number, ...words: number[]) => void) => void) {
  const data = Buffer.alloc(1024);
  const write = (at: number, ...words: number[]) =>
    words.forEach((value, i) => data.writeUInt32LE(value, at + i * 4));
  write(0x64, 1000, 1001);
  // +20..+32 的四个字恰好也满足 BRANCH 头部扫描条件。
  write(128, 0x1b, 1001, 1000, 701, 0, 4, 2001, 0, 1002);
  write(512, 4, 2001, 1001, 1001, 3001);
  change?.(write);
  return new NativeIndex(data, new Map([[701, "CLK"]]), 128);
}

test("NET 内部的 4 与首分支键不遮蔽真实 BRANCH，普通头与状态头同样验证", () => {
  for (const tag of [0x1b, 0x21b]) {
    const index = netPayload(write => write(128, tag));
    assert.equal(index.find(4, 2001), 512);
    assert.equal(index.netName(2001), "CLK");
  }
});

test("NET 断链、环、外部重键、无分支或父键不符均不能解除歧义", () => {
  for (const values of [[136, 999], [136, 1001], [704, 4, 2001, 1001, 1001], [512, 0], [524, 1002]]) {
    const index = netPayload(write => write(values[0]!, ...values.slice(1)));
    assert.equal(index.find(4, 2001), -1);
  }
});
