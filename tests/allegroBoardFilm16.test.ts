import assert from "node:assert/strict";
import test from "node:test";
import { boardFilm16, usesBoardOutline } from "../src/allegro/boardFilm16";
import { AllegroUnits, kAlgUnitMm } from "../src/allegro/units";
import { type AllegroComp, emptyPt } from "../src/allegro/types";

const warning = "No Photoplot Outline was found,\r\nnegative shape outline will be determined by Board Outline";
const film = "PROCESSING FILM < inner >\nPlot negative   YES\n";
test("只接受每张负片均明确声明的板框来源", () => {
  assert.equal(usesBoardOutline(film + warning + "\n" + film + warning), true);
  assert.equal(usesBoardOutline(warning + "\n" + film), false);
  assert.equal(usesBoardOutline(film + warning + "\n" + film), false);
  assert.equal(usesBoardOutline(film.replace("YES", "NO") + warning), false);
});

const start = 128;
const board = {
  units: new AllegroUnits(kAlgUnitMm, 1),
  plotNegByLayer: [false, true],
  fpDefKeys: new Set([0x900]),
  comps: [{ key: 0x200 } as AllegroComp],
};

// 板级与放置侧各自为开折线。FDEF 的局部线没有发布到板上。
function source(): Buffer {
  const b = Buffer.alloc(640);
  const write = (at: number, ...words: number[]) =>
    words.forEach((v, i) => b.writeUInt32LE(v >>> 0, at + 4 * i));
  // 板级 LINE 表在头部存放哨兵和首键。
  write(0x5c, 0x100, 0x101);
  write(128, 0xfd010014, 0x101, 0x100, 0x100, 0, 0x110);
  write(192, 0x15, 0x110, 0x111, 0x101, 0, 3, -10, 0, 10, 0);
  write(256, 0x16, 0x111, 0x101, 0x101, 0, 0, 10, 0, 10, 7);
  // 放置侧 +36 指向另一条独立开链，其宽度决定右边界。
  write(320, 0x2d, 0x200);
  write(356, 0x201);
  write(384, 0xfd010014, 0x201, 0x200, 0x200, 0, 0x210);
  write(448, 0x17, 0x210, 0x201, 0x201, 0, 6, 13, 3, 13, 12);
  write(512, 0xfd010014, 0x901, 0x900, 0x900, 0, 0x910);
  write(576, 0x15, 0x910, 0x901, 0x901, 0, 800, -999, 0, 0, 0);
  return b;
}

test("投影只采用板级和放置实例的实际描边，保留半格", () => {
  const points = boardFilm16(source(), start, board);
  assert.deepEqual(points?.map((p) => [p.xMm, p.yMm]), [
    [-11.5, -1.5], [16, -1.5], [16, 15], [-11.5, 15], [-11.5, -1.5],
  ]);
});

test("缺少负片铜层或已有独立胶片时不生成板框暗底", () => {
  assert.equal(boardFilm16(source(), start, { ...board, plotNegByLayer: [false] }), undefined);
  assert.equal(boardFilm16(source(), start, { ...board, photoplotOutline: [emptyPt()] }), undefined);
  assert.equal(boardFilm16(Buffer.alloc(0), start, board), undefined);
});

test("拒绝断链、环、错误父键、未支持的弧、冲突定义和不确定范围", () => {
  // 逐一破坏有效的单个源字段，任何一种失败都不能发布部分暗底。
  for (const [at, value] of [
    [356, 0], [392, 0x201], [396, 0x999], [448, 1], [460, 0x101],
    [200, 0x110], [260, 0x110], [280, 11], [288, 90], [512, 0xfd070028], [512, 0xfd070024],
    [212, -1], [468, 0],
  ]) {
    const data = source();
    data.writeUInt32LE(value >>> 0, at);
    assert.equal(boardFilm16(data, start, board), undefined, String(at));
  }
});
