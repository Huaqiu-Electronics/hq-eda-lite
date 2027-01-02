import assert from "node:assert/strict";
import test from "node:test";
import { openFilms } from "../src/gerber/files";
import { plotGerber } from "../src/gerber/plot";

// 与 V5 的 roundedCenter 共用输入。起终点在半径 5 mm 的同一圆上，J 偏一个末位。
test("G75 长弦只校正圆心沿弦的取整误差，顺逆时针各保留原来的极值", async () => {
  const head = "%FSLAX24Y24*%%MOMM*%%ADD10C,0.1*%D10*G75*X30000Y40000D02*";
  for (const code of ["G02", "G03"]) {
    const data = head + code + "X30000Y-40000I-30000J-39999D01*M02*";
    const file = { name: "rounded.gbr", read: async () => Buffer.from(data) };
    const [arc] = (await plotGerber(await openFilms([file]))).layers;
    // 半笔宽为 0.05 mm，顺时针短弧仅扫过正 X 轴，反向大弧扫过另外三个轴向极值。
    const actual = [arc.x, arc.y, arc.w, arc.h];
    const expected = code === "G02" ? [2.95, -4.05, 2.1, 8.1] : [-5.05, -5.05, 8.1, 10.1];
    for (const [i, value] of expected.entries()) assert.ok(Math.abs(actual[i] - value) < 1e-8);
  }
});
