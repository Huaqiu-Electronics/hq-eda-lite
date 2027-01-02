import assert from "node:assert/strict";
import test from "node:test";
import { previewSvg } from "../src/gerber/html";
import { openFilms } from "../src/gerber/files";
import { plotGerber } from "../src/gerber/plot";

// 与 V5 的 fixedDrill 共用坐标，覆盖 KiCad 导出的分号空格和无空格两种格式。
async function drill(text: string) {
  const file = { name: "fixed.drl", read: async () => Buffer.from("M48\n" + text + "M30\n") };
  const doc = await plotGerber(await openFilms([file]));
  assert.equal(doc.layers.length, 1);
  return doc.layers[0];
}

test("KiCad keep zeros 保留完整位数，首孔以零开头或结尾均无需猜测", async () => {
  for (const gap of [" ", ""]) {
    const head = `;${gap}FORMAT={2:5/ absolute / metric / keep zeros}\nMETRIC\nT1C0.600\n%\nG90\nT1\n`;
    // 非默认 2.5 格式，G85 在同一行给出槽的两端，不能按公制默认 3.3 截断。
    const layer = await drill(head + "X0020000Y-1234560\nX0120000Y-1234560G85X0220000Y-1234560\n");
    assert.deepEqual(layer.notes, []);
    assert.deepEqual([layer.x, layer.y, layer.w, layer.h].map(v => Math.round(v * 1e5)), [-10000, -1264560, 260000, 60000]);
  }
});

test("英制 keep zeros 不误报，缺失声明的钻孔仍保留原来的推断提示", async () => {
  const body = "INCH\nT1C0.0200\n%\nT1\nX008661Y-021693\n";
  const layer = await drill("; FORMAT={2:4/ absolute / inch / keep zeros}\n" + body);
  assert.deepEqual(layer.notes, []);
  assert.ok(Math.abs(layer.x - 0.8561 * 25.4) < 1e-9);
  const ambiguous = await drill(body);
  assert.ok(ambiguous.notes.some(n => n.includes("zero suppression missing")));
});

test("精简头的小数孔槽无需推断省零方向，定点坐标仍需提示", async () => {
  const head = "; 注释中的 X123 不参与判断\nINCH\nT1C0.0200\n%\nG90\nG05\nT1\n";
  const layer = await drill(head + "X1.Y-0.5\nX1.5Y-0.5G85X2.0Y-0.5\n");
  assert.deepEqual(layer.notes, []);
  // 首孔和槽的外边各包含半个刀径，毫米范围与 V5 的 decimalDrill 一致。
  assert.deepEqual([layer.x, layer.y, layer.w, layer.h].map(v => Math.round(v * 1000)), [25146, -12954, 25908, 508]);
  const metric = await drill("METRIC\nT1C0.600\n%\nT1\nX0.1Y-2.3\nY-3.\n");
  assert.deepEqual(metric.notes, []);
  assert.ok(Math.abs(metric.h - 1.3) < 1e-9);
  // 一个未声明省零方式的定点终点就足以保留提示。
  const mixed = await drill(head + "X1.5Y-0.5G85X020000Y-0.5\n");
  assert.ok(mixed.notes.some(n => n.includes("zero suppression missing")));
});

test("纯槽预览保留实际刀径，普通轮廓仍有一像素下限", async () => {
  const nc = await drill("METRIC\nT1C0.2\n%\nT1\nX0.0Y0.0G85X100.0Y0.0\n");
  assert.equal(previewSvg(nc), nc.svg);
  // 文件名相同，只有 X2 文件属性区分钻铣与普通轮廓。
  const body = "%FSLAX46Y46*%%MOMM*%%ADD10C,0.2*%D10*X0Y0D02*X100000000Y0D01*M02*";
  for (const role of ["Plated,1,2,PTH,Rout", "NonPlated,1,2,NPTH,Rout", "Profile,NP"]) {
    const read = async () => Buffer.from("%TF.FileFunction," + role + "*%" + body);
    const [layer] = (await plotGerber(await openFilms([{ name: "route.gbr", read }]))).layers;
    assert.equal(layer.drill, false);
    assert.match(layer.svg, /stroke-width="200"/);
    assert.deepEqual([layer.w, layer.h], [nc.w, nc.h]);
    if (role.startsWith("Profile")) assert.match(previewSvg(layer), /non-scaling-stroke/);
    else assert.equal(previewSvg(layer), layer.svg);
  }
});

test("M71 和 M72 兼容刀径前后的进给与转速字段，钻身重复单位时沿用省零格式", async () => {
  // 与 V5 的 drillUnits 共享刀具和坐标，较宽的第二把刀负责 G85 槽。
  const layer = await drill("M72,TZ\nT01F10S20C0.02\nT02C0.04F30S40\n%\nT01\nX10000Y-5000\n" +
    "T02\nX20000Y-5000G85X25000Y-5000\n");
  assert.equal(layer.unit, "in");
  assert.deepEqual([layer.x, layer.y, layer.w, layer.h].map(v => Math.round(v * 1000)), [25146, -13208, 38862, 1016]);
  // 公制 LZ 的短字宽必须在右侧补零。
  const metric = await drill("M71,LZ\nT1C0.6\n%\nM71\nT1\nX0012Y-0034\n");
  assert.equal(metric.unit, "mm");
  assert.deepEqual([metric.x, metric.y, metric.w, metric.h].map(v => Math.round(v * 1000)), [900, -3700, 600, 600]);
});
