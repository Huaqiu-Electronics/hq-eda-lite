import assert from "node:assert/strict";
import test from "node:test";
import { openFilms } from "../src/gerber/files";
import { plotGerber } from "../src/gerber/plot";

const head = "%FSLAX24Y24*%%MOMM*%%ADD10C,1*%D10*";
const clear = "%LPD*%%LPC*%X10000Y20000D03*%LPD*%";
function film(name: string, body: string) {
  return { name, read: async () => Buffer.from(head + body + "M02*") };
}

test("只有清除曝光的正片按空层处理，不能让空蒙版成为可见层", async () => {
  const blank = film("blank.gbo", clear);
  await assert.rejects(async () => plotGerber(await openFilms([blank])), /没有可显示的几何/);
  // 即使后面没有 LPD，纯清除插补也不能占用图层序号。
  const doc = await plotGerber(await openFilms([blank, film("line.gbr", "%LPC*%X0Y0D02*X10000Y0D01*"),
    film("top.gtl", "X10000Y20000D03*")]));
  assert.deepEqual(doc.layers.map(l => l.name), ["top.gtl"]);
  assert.equal(doc.skipped.length, 2);
});

test("首段清除保留模态落点，后续曝光及整层反相均生成有限坐标", async () => {
  const doc = await plotGerber(await openFilms([film("later.gbr", clear + "X30000D03*"),
    film("negative.gbr", "%IPNEG*%" + clear), film("covered.gbr", "X10000Y20000D03*" + clear)]));
  assert.equal(doc.layers.length, 3);
  for (const layer of doc.layers) assert.doesNotMatch(layer.svg, /Infinity|NaN/);
  // 横向重绘的焊盘应继承 LPC 的 Y=2 mm，整层反相仍使用公共图幅。
  assert.match(doc.layers.find(l => l.name === "later.gbr")!.svg, /x="3000" y="2000"/);
  assert.ok(doc.layers.find(l => l.name === "negative.gbr")!.negative);
});
