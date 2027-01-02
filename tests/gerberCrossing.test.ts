import assert from "node:assert/strict";
import test from "node:test";
import { openFilms } from "../src/gerber/files";
import { plotGerber } from "../src/gerber/plot";

// 回边上各点 X+Y 都为 6433585 个坐标单位。相差一个末位的折点位于回边一侧。
async function region(y: number) {
  const data = "%FSLAX45Y45*%%MOMM*%G36*X1299451Y5134134D02*X1299440Y5134145D01*" +
    "X1299419Y5134167D01*X1299397Y" + y + "D01*X1299376Y5134209D01*" +
    "X1299365Y5134220D01*X1299451Y5134134D01*G37*M02*";
  const file = { name: "contact.gbr", read: async () => Buffer.from(data) };
  return (await plotGerber(await openFilms([file]))).layers[0].notes;
}

test("G36 极短斜边与回边接触不告警，越过一个坐标单位仍提示自交", async () => {
  assert.deepEqual(await region(5134188), []);
  // 只向下移动一个坐标单位，前一条边从接触变为穿过回边。
  assert.match((await region(5134187))[0], /自交.*\(12\.9941, 51\.3418\)/);
});
