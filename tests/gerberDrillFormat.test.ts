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

test("带 N 行号的换刀、运动、消息与停机和原始钻铣程序等效", async () => {
  const head = "METRIC\nT1C0.6\nT2C0.9\n%\n";
  // 槽后换刀，继承 X，再按孔距重复一次。消息续行和停车后的坐标不能产生孔。
  const numbered = await drill(head + "N001T1\n N002\tX1.0Y2.0\nN003M47,CHECK X9Y9\n"
    + "N004 M45,NOTE\\\nN005M30\nN006G00X3.0Y2.0\nN007G01X5.0\nN008G05\n"
    + "N009T2\nN010Y4.0\nN011R1X1.0\nN012 M30X0Y0\nX99Y99\n");
  const plain = await drill(head + "T1\nX1.0Y2.0\nG00X3.0Y2.0\nG01X5.0\nG05\nT2\nX5.0Y4.0\nX6.0Y4.0\n");
  assert.equal(numbered.svg, plain.svg);
  assert.deepEqual(numbered.notes, plain.notes);
});

test("带 BOM 的自定义钻孔文件支持 CR 和混合换行，保留所有孔槽", async () => {
  const plain = await drill("METRIC\nT1C0.6\n%\nT1\nX1.0Y2.0\nX3.0Y2.0G85X5.0Y2.0\nG05\nY3.0\nY4.0\n");
  // 旧文件用空格或制表符对齐字段。单行消息与注释中的示例坐标不参与钻孔。
  const raw = "\uFEFFM48\rMETRIC , LZ , 00.0000\rT1 C0.6\r%\rT1\rX01 Y02\rM47,CHECK X9 Y9\r"
    + " X03 Y02 G87 X05 Y02 Z-0.5 U1.0 ; X99 Y88\rG05\rR2\tY01\rM30\r";
  for (const source of [raw, raw.replace("T1\rX", "T1\r\nX").replace("G05\r", "G05\n")]) {
    const doc = await plotGerber(await openFilms([{ name: "legacy.film", read: async () => Buffer.from(source) }]));
    assert.equal(doc.layers.length, 1);
    assert.equal(doc.layers[0].svg, plain.svg);
    assert.deepEqual(doc.layers[0].notes, []);
  }
});

test("带注释的钻孔文件头、刀号及模式保持原义，保留独立的位数声明", async () => {
  const source = "M48 ; drill\r\nMETRIC ;FILE_FORMAT=3:3\r\n;FILE_FORMAT=2:4\r\nT1C0.6\r\n"
    + "M95 ; body\r\nG90 ; X5Y9\r\nT1 ; X99Y999\r\nX010000Y020000\r\n"
    + "G00X030000Y020000\r\nM15\r\nG01X050000Y020000\r\nM16\r\nG05 ; drill\r\nY040000\r\nM30\r\n";
  const doc = await plotGerber(await openFilms([{ name: "custom.layer", read: async () => Buffer.from(source) }]));
  assert.equal(doc.layers.length, 1);
  const plain = await drill("METRIC\nT1C0.6\n%\nG90\nT1\nX1.0Y2.0\nX3.0Y2.0G85X5.0Y2.0\nY4.0\n");
  assert.equal(doc.layers[0].svg, plain.svg);
  // FILE_FORMAT 只指定位数，未声明省零方式时仍需提示。明确 TZ 后几何相同且无需猜测。
  assert.ok(doc.layers[0].notes.some(note => note.includes("zero suppression missing")));
  const explicit = await drill(source.slice(source.indexOf("METRIC")).replace("METRIC ", "METRIC,TZ "));
  assert.equal(explicit.svg, plain.svg);
  assert.deepEqual(explicit.notes, []);
});

test("G87 分步铣槽与同一中心线的 G85 俯视轮廓一致", async () => {
  // 槽后省略 X 的孔应沿用槽终点，Z 和 U 不影响平面范围。
  const head = "METRIC\nT1C0.6\n%\nG90\nT1Z-0.1\n";
  const slot = await drill(head + "X1.0Y2.0G87X5.0Y3.0Z-0.5U1.0 ; slot\nG05\nY4.0\n");
  const plain = await drill(head + "X1.0Y2.0G85X5.0Y3.0\nX5.0Y4.0\n");
  assert.equal(slot.svg, plain.svg);
  const inch = "INCH,LZ\nT1C0.02\n%\nG91\nT1\n";
  const step = await drill(inch + "X01Y02G87X005Y-01Z-.05U.1\n");
  assert.equal(step.svg, (await drill(inch + "X01Y02G85X005Y-01\n")).svg);
});

test("G93 工作零点只平移绝对孔槽，R 孔距和省略轴保留实际落点", async () => {
  const head = "METRIC\nT1C0.6\n%\nG90\nT1\n";
  const shifted = await drill(head + "G93X10.0Y-4.0\nX1.0Y2.0\nR2X1.0\nY5.0\n"
    + "G93X-2.0Y1.0\nX8.0\nX4.0Y1.0G85X6.0Y1.0\n");
  const plain = await drill(head + "X11.0Y-2.0\nX12.0Y-2.0\nX13.0Y-2.0\nX13.0Y1.0\n"
    + "X6.0Y1.0\nX2.0Y2.0G85X4.0Y2.0\n");
  assert.equal(shifted.svg, plain.svg);
  assert.deepEqual(shifted.notes, []);
});

test("英制 LZ 的 G93 是增量起点，M47 和跨行 M45 的内容不能参与加工", async () => {
  const head = "INCH,LZ\r\nT1C0.02\r\n%\r\nG91\r\nT1\r\n";
  const actual = await drill(head + "G93X01Y-02\r\nX005Y005\r\nM47,X99999999\r\n"
    + "M45,SET\\\r\n;FILE_FORMAT=1:5\\\r\nM30\r\nX005\r\n");
  const plain = await drill(head + "X015Y-015\r\nX005\r\n");
  assert.equal(actual.svg, plain.svg);
  assert.deepEqual(actual.notes, []);
});

test("停车坐标和后续程序不参与宽度检测、重复孔展开或绘制", async () => {
  const start = "METRIC,LZ\nT1C0.6\n%\nT1\nX010Y005\n";
  const one = await drill(start);
  for (const end of ["M30X0Y0", "  M00 Y-12345678 ; park", "M30 ; end"]) {
    const layer = await drill(start + end + "\r\n;FILE_FORMAT=2:4\nR10000X1.0\n");
    assert.equal(layer.svg, one.svg);
    assert.deepEqual(layer.notes, one.notes);
  }
  // 默认格式的图案指令 M02 与相似前缀均不能提前截断。
  const two = await drill(start + ";M30\nM300\nM02\nM09X0Y0\nM06Y12345678\nX015\n");
  assert.equal(two.svg, (await drill(start + "X015\n")).svg);
});

test("FMAT,1 在槽后用 G81 回钻，M00 暂停后从原坐标继续，M02 结束", async () => {
  const start = "METRIC\nT1C0.6\nM95\nT1\nG00X1.0Y2.0\nM15\nG01X5.0Y2.0\nM16\n";
  const hits = "G91\nX5.0Y3.0\nX5.0\n";
  const old = await drill("FMAT,1\n" + start + "M00X0Y0\nM01Y4.0\nG81\n" + hits + "M02X0Y0\nX1.0\n");
  const current = await drill("FMAT,2\n" + start + "G05\n" + hits);
  assert.equal(old.svg, current.svg);
  assert.deepEqual([old.x, old.y, old.w, old.h].map(v => Math.round(v * 10)), [7, 17, 146, 36]);
});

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

test("同行换刀后保留首孔和槽，G00 空移不会多钻一孔", async () => {
  const header = "M72,TZ\nT01F10S20C0.02\nT02C0.04F30S40\n%\n";
  // 对照 V5 的 drillUnits，第二个槽仅指定终点 X，沿用同一行空移的 Y。
  const separate = await drill(header + "T01\nX10000Y-5000\nT02\nX20000Y-5000G85X25000Y-5000\n" +
    "T01\nG00X15000Y-5000\nG01X17000\n");
  const combined = await drill(header + "T01X10000Y-5000\nT02X20000Y-5000G85X25000Y-5000\n" +
    "T01G00X15000Y-5000\nG01X17000\n");
  assert.equal(combined.svg, separate.svg);
  assert.deepEqual(combined.notes, separate.notes);
});

test("头部 ICI 控制初始增量模式，G90 和 G91 可以在铣槽之后切换", async () => {
  const header = "METRIC\nT1C1.0\n";
  // 与 V5 routing 共用坐标。增量槽终点是 (4, 2)，其后两个钻孔位于 (8, 2)、(10, 2)。
  const body = "T1\nG00X1.0Y2.0\nM15\nG01X3.0Y0.0\nM16\nG05\nG90\nX8.0Y2.0\nG91\nX2.0Y0.0\n";
  const abs = await drill(header + "%\n" + body.replace("G01X3.0Y0.0", "G01X4.0Y2.0"));
  const inc = await drill(header + "ICI,ON\n%\n" + body);
  assert.equal(inc.svg, abs.svg);
  // M95 同样结束头部，注释不改变最后一个有效的 ICI 设置。
  const off = await drill(header + "ICI,ON\r\nICI,OFF\r\n;ICI,ON\r\nM95\r\n" + body);
  assert.equal(off.svg, (await drill(header + "%\n" + body)).svg);
  assert.notEqual(off.svg, inc.svg);
});

test("LZ 超宽时整层报错，声明更宽格式和显式小数仍可预览", async () => {
  const head = "METRIC,LZ\nT1C0.4\n%\nT1\n";
  // 省略尾零后 10463 既可能是 104.63 也可能是 1046.3，不能凭最长坐标猜测。
  await assert.rejects(drill(head + "X001Y001\nX-1003808Y10463\n"), /超出定点位数/);
  await assert.rejects(drill(head + "X001Y001G85Y+1045845\n"), /超出定点位数/);
  const explicit = await drill(head + "; X12345678\nX-1003.808Y1046.3\n");
  for (const format of [";FILE_FORMAT=4:3\n" + head, head.replace(",LZ", ",LZ,0000.000")]) {
    const fixed = await drill(format + "X-1003808Y10463\n");
    assert.equal(fixed.svg, explicit.svg);
  }
});

test("重复孔使用相对孔距，末孔位置供后续省略轴继续使用", async () => {
  const header = "METRIC\nT1C0.6\n%\nG90\nT1\nX10.0Y5.0\n";
  const repeat = await drill(header + "R3X2.5\nR2Y-1.25\nX20.0\n");
  const list = await drill(header + "X12.5Y5.0\nX15.0Y5.0\nX17.5Y5.0\nX17.5Y3.75\nX17.5Y2.5\nX20.0Y2.5\n");
  assert.equal(repeat.svg, list.svg);
  // 英制 LZ 的双轴步距应按原位宽读取，两种增量声明在 R 后仍有效。
  for (const mode of ["%\nG91\n", "ICI,ON\nM95\n"]) {
    const head = "INCH,LZ\nT1C0.02\n" + mode + "T1\nX01Y02\n";
    const inc = await drill(head + "R02X001Y-002\nX001\n");
    assert.equal(inc.svg, (await drill(head + "X001Y-002\nX001Y-002\nX001\n")).svg);
  }
});

test("无效的重复孔指令不会留下部分钻孔或把图案偏移当成孔距", async () => {
  const head = "METRIC\nT1C0.6\n%\nT1\nX10.0Y5.0\n";
  for (const line of ["R10000X1.0", "R2", "R2M02X2.5", "R9999X1.0\n".repeat(11)]) {
    await assert.rejects(drill(head + line + "\n"), /重复孔指令无效/);
  }
  // 注释里的 R 不参与计数，零次重复也不改变落点。
  const same = await drill(head + ";R9X0.5\nR0Y2.0\nX20.0\n");
  assert.equal(same.svg, (await drill(head + "X20.0\n")).svg);
});

test("零刀径重复孔只推进落点，换刀后继承末孔的横坐标", async () => {
  const layer = await drill("METRIC\nT1C0.0\nT2C0.6\n%\nT1\nX1.0Y2.0\nR3X2.0\nT2\nY4.0\n");
  assert.deepEqual(layer.notes, ["已跳过 4 条零刀径钻铣指令，请核对刀具表"]);
  assert.deepEqual([layer.x, layer.y, layer.w, layer.h].map(v => Math.round(v * 1000)), [6700, 3700, 600, 600]);
});
