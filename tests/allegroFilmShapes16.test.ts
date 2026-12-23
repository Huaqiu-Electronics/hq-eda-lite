import assert from "node:assert/strict";
import test from "node:test";
import { placedBoardRects16, readFilmShapes16 } from "../src/allegro/filmShapes16";
import { AllegroUnits } from "../src/allegro/units";

const units = new AllegroUnits(3, 1000);
const read = (b: Buffer) => readFilmShapes16(b, 128, units);

/** 链序与物理顺序相反。一个封装同类矩形和跨类的填充对象不应进入胶片描边。 */
function source() {
  const b = Buffer.alloc(640);
  const put = (at: number, ...values: number[]) =>
    values.forEach((v,i) => b.writeUInt32LE(v >>> 0, at + 4*i));
  put(0, 0x130c03);
  put(0x74, 90, 91);
  put(128, 0xfd010024, 92, 90, 90, 0, -2000, 0, 1000, 3000);
  put(180, 0xfd010024, 95, 94, 94, 0, 0, 0, 1000, 3000);
  put(232, 0xfd010028, 91, 93, 90, 0, 0, 0, 0, 200);
  put(312, 0x060e, 93, 92, 90);
  // 三条直线按 next 闭合，尾段必须回到 SHAPE 键。
  put(360, 21, 200, 201, 91, 0, 0, 0, 0, 3000, 0);
  put(400, 23, 201, 202, 91, 0, 0, 3000, 0, 3000, 4000);
  put(440, 22, 202, 91, 91, 0, 0, 3000, 4000, 0, 0);
  return b;
}

test("独立 SHAPE 和 RECT 按板级归属发布，保留负坐标和闭合边", () => {
  const shapes = read(source());
  assert.deepEqual(shapes.map(s=>s.pts.map(p=>[p.xMm,p.yMm])), [
    [[0,0],[3,0],[3,4],[0,0]],
    [[-2,0],[-2,3],[1,3],[1,0],[-2,0]],
  ]);
});

test("错误父键、断链、循环、碰撞、几何不连续和截断均不得发布部分板框", () => {
  for (const [offset,value] of [[140,91],[136,91],[320,0],[316,92],[412,93],
    [444,201],[448,200],[464,2999],[472,1],[380,5],[0,0x140403]] as const) {
    const b = source();
    b.writeUInt32LE(value,offset);
    assert.deepEqual(read(b),[],String(offset));
  }
  // 尾边字节不足时，已经解析的对象不能单独出片。
  assert.deepEqual(read(source().subarray(0,479)),[]);
});

test("板框使用板级符号实例的对角点，不使用定义副本或内缩的禁布框", () => {
  const b = Buffer.alloc(400);
  const put = (at: number, ...values: number[]) => values.forEach((v, i) => b.writeUInt32LE(v >>> 0, at + 4*i));
  put(0, 0x131503);
  // 仅用符号的放置键和实例的反向定义键建立归属。
  put(160, 0x2002b, 70);
  put(196, 71);
  put(208, 0x2d, 71, 70);
  // 定义与放置各有一个矩形，实例的实际坐标才是输出。
  put(272, 0xfd010024, 72, 70, 70, 0, 0, 0, 500, 500);
  put(324, 0xfd010024, 73, 71, 71, 0, -100, -200, 300, 400);
  const read = () => placedBoardRects16(b, units);
  assert.deepEqual(read().map(pts => pts.map(p => [p.xMm, p.yMm])),
    [[[-100,-200],[-100,400],[300,400],[300,-200]].map(pt => pt.map(x => units.rawToMm(x)))]);
  // 先破坏回指，再单独破坏末项，两个反例都必须拒绝该轮廓。
  put(216, 999);
  assert.deepEqual(read(), []);
  put(216, 70);
  put(332, 70);
  assert.deepEqual(read(), []);
});
