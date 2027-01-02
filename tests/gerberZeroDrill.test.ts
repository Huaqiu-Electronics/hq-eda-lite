import assert from "node:assert/strict";
import test from "node:test";
import { openFilms } from "../src/gerber/files";
import { plotGerber } from "../src/gerber/plot";

// 与 V5 的 zeroDrill 共用刀具表。零直径只影响曝光，不应丢失当前坐标。
async function mixedDrill(body: string) {
  const data = "M48\nMETRIC,TZ\nT1C0.000\nT2C0.600\n%\nT1\n" + body + "M30\n";
  const file = { name: "mixed.drl", read: async () => Buffer.from(data) };
  return (await plotGerber(await openFilms([file]))).layers[0];
}

test("混合刀具仅提示实际跳过的孔和槽，后续单轴孔沿用跳过的槽终点", async () => {
  const layer = await mixedDrill("X1.0Y2.0\nG00X3.0Y4.0\nG01X4.0Y6.0\nG05\nT2\nX9.0\n");
  assert.deepEqual(layer.notes, ["已跳过 2 条零刀径钻铣指令，请核对刀具表"]);
  assert.deepEqual([layer.x, layer.y, layer.w, layer.h].map(x => Math.round(x * 1000)), [8700, 5700, 600, 600]);
});

test("零刀径只做空移时不提示", async () => {
  const layer = await mixedDrill("G00X3.0Y4.0\nG05\nT2\nX5.0Y6.0\n");
  assert.deepEqual(layer.notes, []);
});
