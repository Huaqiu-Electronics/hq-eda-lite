import test from "node:test";
import assert from "node:assert/strict";
import { readFigures } from "../src/allegro/padFigures16";
import { AllegroUnits } from "../src/allegro/units";

test("FIG 首段必须回指父形，段键低字不能制造第二个合法图形头", () => {
  const data = Buffer.alloc(512);
  const write = (at: number, ...words: number[]) =>
    words.forEach((v,i) => data.writeUInt32LE(v,at+4*i));
  const shape = 0x1234;
  write(0,0x60028,shape);
  write(32,101);
  // 第一条线的 next 和 parent 与一个候选的头和键完全相同。
  write(100,0x15,101,0x25000228,shape,0,0,0,0,500,0);
  write(140,0x17,0x25000228,103,shape,0,0,500,0,500,500);
  write(180,0x16,103,shape,shape,0,0,500,500,0,0);
  const read = () => readFigures(data,new Set([shape]),new AllegroUnits(1,1000));
  assert.equal(read().get(shape)?.length,4);
  // 两个真实候选都能回到同一父键时仍必须拒绝。
  write(300,0x60028,shape);
  write(332,101);
  assert.equal(read().size,0);
  write(152,99);
  write(112,99);
  assert.equal(read().size,0);
});
