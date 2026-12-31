import assert from "node:assert/strict";
import test from "node:test";
import { readFiguresForPad } from "../src/allegro/padFig17.js";
import { AllegroUnits } from "../src/allegro/units.js";

// 17.2 FIG22，形状键与首段键独立。圆心非零，用来验证局部坐标未被重置。
function fixture(clockwise = false) {
  const data = Buffer.alloc(512);
  const word = (at: number, v: number) => data.writeUInt32LE(v >>> 0, at);
  word(0, 0x140400);
  word(96, 0x60028); word(100, 8001); word(136, 9001);
  word(256, clockwise ? 0x40000001 : 1); word(260, 9001);
  word(264, 8001); word(268, 8001);
  for (const at of [284, 292]) {
    word(at, 1100); word(at + 4, -200);
  }
  // 原生 double 按高字在前、各字小端存储。
  for (const [i, v] of [100, -200, 1000].entries()) {
    const buf = Buffer.alloc(8);
    buf.writeDoubleLE(v);
    word(300 + i*8, buf.readUInt32LE(4)); word(304 + i*8, buf.readUInt32LE(0));
  }
  return data;
}

const decode = (data: Buffer) => readFiguresForPad(data, new Set([8001]), new AllegroUnits(3, 1000), false).get(8001);

test("FIG22 保留闭合单弧的局部坐标、四个有向四分弧和完整尾点", () => {
  for (const clockwise of [false, true]) {
    const pts = decode(fixture(clockwise))!;
    assert.equal(pts.length, 5);
    assert.deepEqual(pts.map(p => [p.xMm, p.yMm]), [[1.1,-0.2],[0.1,clockwise ? -1.2 : 0.8],
      [-0.9,-0.2],[0.1,clockwise ? 0.8 : -1.2],[1.1,-0.2]]);
    assert.ok(pts.slice(1).every(p => p.isArc && p.clockwise === clockwise && p.radiusMm === 1));
  }
});

test("FIG22 缺尾、错误父键、内孔、退化半径、截断和歧义定义不生成整圆", () => {
  for (const [at,v] of [[264,0],[268,11],[132,9],[316,0],[292,1090]] as const) {
    const data = fixture();
    data.writeUInt32LE(v, at);
    assert.equal(decode(data), undefined);
  }
  assert.equal(decode(fixture().subarray(0,339)), undefined);
  const data = fixture();
  data.copy(data, 384, 96, 172);
  assert.equal(decode(data), undefined);
  // 同键伪头没有回指首段时，对真正的定义不构成歧义。
  data.writeUInt32LE(0, 424);
  assert.equal(decode(data)?.length, 5);
});
