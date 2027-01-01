import assert from "node:assert/strict";
import test from "node:test";
import { openFilms } from "../src/gerber/files";
import { previewSvg } from "../src/gerber/html";
import { plotGerber } from "../src/gerber/plot";

// 与 V5 thinOutline 使用相同的孔位符号和 0.0323 mm 表格线。文件名不能决定是否加粗。
const header = "G04 Layer: MANUFACTURING/NCLEGEND-1-4*\nG04 Layer: BOARD GEOMETRY/OUTLINE*\n";
const body = "%FSLAX45Y45*MOMM*%%AMMARK*1,1,.2,0,0*%%ADD10MARK*%%ADD11C,.0323*%" +
  "D10*X100000Y0D03*D11*X0Y0D02*X20000000D01*";

async function load(head: string, drawing = body) {
  const file = { name: "diagram.art", read: async () => Buffer.from(head + drawing + "M02*") };
  return (await plotGerber(await openFilms([file]))).layers[0];
}

test("钻孔图例只增强缩小后的描边，宏符号和原始笔宽不变", async () => {
  const ordinary = await load("");
  assert.equal(previewSvg(ordinary), ordinary.svg);
  for (const head of [header, "G04 Layer: MANUFACTURING/NCDRILL_LEGEND*\r\n"]) {
    const layer = await load(head);
    const view = previewSvg(layer);
    assert.match(view, /path\[stroke-width="32.3"\]\[fill="none"\]\{vector-effect:non-scaling-stroke;stroke-width:1px\}/);
    // 宽度超过阈值后应恢复真实笔宽。查看器以千分之一文件单位存放 SVG。
    const limit = Number(view.match(/max-width:([\d.]+)px/)?.[1]);
    assert.ok(Math.abs(limit * 0.0323 - layer.w) < 1e-8);
    assert.equal(view.replace(/<style>.*?<\/style>/, ""), ordinary.svg);
    assert.equal(layer.svg, ordinary.svg);
  }
});

test("混入铜层、清除曝光或整层负片时，不套用钻孔图例的显示规则", async () => {
  for (const layer of [
    await load(header + "G04 Layer: ETCH/TOP*\n"),
    await load("G04 Layer: PIN/TOP*\n" + header),
    await load(header, body + "%LPC*%D10*X1000000Y0D03*"),
    await load(header, body.replace("%ADD10", "%IPNEG*%%ADD10")),
  ]) {
    assert.equal(previewSvg(layer), layer.svg);
  }
});
