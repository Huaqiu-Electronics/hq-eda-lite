import assert from "node:assert/strict";
import test from "node:test";
import { processFilm16 } from "../src/allegro/silkFilm16";

const names = ["PLACEMENT_ALL", "ASSEMBLY_BOTTOM", "PLACEMENT_BOTTOM"];
const formats = ["FILM_LABEL_OUTLINE", "drawing"];
const decode = (...codes: number[]) => processFilm16(new Set(codes), names, formats, 4);

test("制片用途由原板成员决定，图签序号和层名均来自本板", () => {
  assert.deepEqual(decode(0x04,0x104,0xfd01,0xfc0d,0xfc09,0x101), { use:"assembly", onBottom:true });
  assert.deepEqual(decode(0x04,0xfd01,0xec09,0xfa0c), { use:"pastemask", onBottom:true });
  assert.deepEqual(decode(0x04,0xfd01,0xee01,0xfd12,0xfd0c,0xf409), { use:"soldermask", onBottom:false });
  // 未知图层、缺少成员以及没有图签声明的片不能归为相近用途。
  assert.equal(decode(0x04,0xfd01,0xed09,0xfb0c,0x1234), undefined);
  assert.equal(decode(0x04,0xfd01,0xed09), undefined);
  assert.equal(decode(0x104,0xfd01,0xed09,0xfb0c), undefined);
});

test("底面 PIN 从叠层推导，双面贴装有独立的完整成员集合", () => {
  const shared = [0xfd01,0x04,0xfd0a,0xfa09,0xf609];
  assert.deepEqual(decode(...shared,0x201,0x030c), { use:"placement", onBottom:true });
  assert.equal(decode(...shared,0x201,0x050c), undefined);
  assert.deepEqual(decode(...shared,1,0x030c,0x000c,0xfb09,0xf709),
    { use:"placement", onBottom:false, placementAll:true });
});
