import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { spawnSync } from "node:child_process";
import test, { type TestContext } from "node:test";
import JSZip from "jszip";
import { PNG } from "pngjs";
import { start, stop } from "../src/app";
import { openFilms, openGerberPath } from "../src/gerber/files";
import { plotGerber } from "../src/gerber/plot";
import { packGerberHtml, previewSvg } from "../src/gerber/html";
import { exportGerberZip } from "../src/export/gerber";

// 英寸光绘与毫米钻孔的中心都是 (25.4, 12.7) mm，独立居中每层会丢失这一约束。
const top = "%FSLAX24Y24*%\n%MOIN*%\n%ADD10C,0.1*%\nD10*\nX10000Y5000D03*\nM02*";
const holes = "M48\nMETRIC,TZ\nT01C1.0\n%\nT01\nX025400Y012700\nM30\n";
const planePath = path.resolve(__dirname, "../samples/gerber/ipneg/Plane.GP1");
// 连续的 Y 和 X 操作省略 D01，区域完成后对同一层清除圆孔。
const area = [
  "%FSLAX24Y24*%", "%MOMM*%", "%ADD10C,0.5*%", "D10*", "G75*",
  "X0Y0D02*", "G03X20000Y0I10000J0D01*", "G01*", "X30000Y0*",
  "G36*", "X0Y0D02*", "X30000Y0D01*", "Y30000*", "X0*", "Y0*", "G37*",
  "%LPC*%", "X10000Y10000D03*", "%LPD*%", "M02*",
].join("\n");

function temp(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lite-gerber-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("按 V5 同目录打开，单位归一，保留圆弧、模态连线和清除曝光", async t => {
  const dir = temp(t);
  const input = path.join(dir, "正面.GTL");
  fs.writeFileSync(input, top);
  fs.writeFileSync(path.join(dir, "Drill.TXT"), holes);
  fs.writeFileSync(path.join(dir, "back.gp1"), area);
  fs.writeFileSync(path.join(dir, "readme.txt"), "not a drill");
  fs.writeFileSync(path.join(dir, "empty.gbr"), "%FSLAX24Y24*%M02*");
  const doc = await plotGerber(await openGerberPath(input));
  assert.equal(doc.layers.length, 3);
  assert.equal(doc.skipped.length, 1);
  assert.equal(doc.layers[doc.active].name, "正面.GTL");
  const front = doc.layers[doc.active], drill = doc.layers.find(l => l.drill)!;
  for (const layer of [front, drill]) {
    assert.ok(Math.abs(layer.x + layer.w / 2 - 25.4) < 1e-8);
    assert.ok(Math.abs(layer.y + layer.h / 2 - 12.7) < 1e-8);
  }
  assert.equal(front.w, 2.54);
  assert.equal(drill.w, 1);
  const plane = doc.layers.find(l => l.name === "back.gp1")!;
  assert.match(plane.svg, /A 1000 1000/);
  assert.match(plane.svg, /<mask /);
  assert.match(plane.svg, /3000 3000/);
  // 用户直接打开空层不能因为同目录还有可用层而假成功。
  await assert.rejects(packGerberHtml(path.join(dir, "empty.gbr")), /empty.gbr/);
});

test("AD 数字层、Allegro 自定义层名和合并镜像参数按内容识别", async t => {
  const dir = temp(t);
  const film = [
    "G04 Layer: ETCH/TOP*", "%FSLAX35Y35*MOIN*%",
    "%IR0*IPPOS*OFA2.00000B-0.25000*MIA1B0*SFA1.00000B1.00000*%",
    "%ADD10R,0.10X0.20*%", "D10*", "X100000Y75000D03*", "M02*",
  ].join("\n");
  const files = { "TOP.l01": film, "Board.1": top, "PTH.TXT": holes, "readme.txt": "M48 instructions" };
  const zip = new JSZip();
  for (const [name, data] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), data);
    zip.file("output/" + name, data);
  }
  const doc = await plotGerber(await openGerberPath(path.join(dir, "TOP.l01")));
  assert.equal(doc.layers[doc.active].name, "TOP.l01");
  assert.equal(doc.layers.length, 3);
  assert.deepEqual(doc.skipped, []);
  for (const layer of doc.layers) {
    assert.ok(Math.abs(layer.x + layer.w / 2 - 25.4) < 1e-8);
    assert.ok(Math.abs(layer.y + layer.h / 2 - 12.7) < 1e-8);
  }
  assert.match(doc.layers[doc.active].svg, /translate\(2000,-250\) scale\(-1,1\)/);
  const packed = await openFilms([{ name: "board.zip", read: () => zip.generateAsync({ type: "nodebuffer" }) }]);
  assert.deepEqual((await plotGerber(packed)).layers.map(l => l.name), doc.layers.map(l => "output/" + l.name));
});

test("KiCad 项目版本 D2、溢出圆心和单行 G05 钻铣切换", async () => {
  // 版本号末尾恰好与 D02 同形，读取 FS 前不能执行它。溢出弧只连接端点。
  const silk = [
    "%TF.ProjectId,Board,1234,D2*%", "%TF.FilePolarity,Negative*%", "%FSLAX46Y46*%", "%MOMM*%",
    "%ADD10C,0.2*%", "G75*D10*X0Y0D02*G03X5000000Y0I2147483647J-2147483648D01*M02*",
  ].join("\n");
  const route = [
    "M48", "; FORMAT={-:-/ absolute / metric / decimal}", "METRIC", "T1C1.0", "%", "G90", "T1",
    "G00X1.0Y2.0", "M15", "G01X4.0Y2.0", "M16", "G05", "T1", "X8.0Y2.0", "G91", "X2.0Y0.0", "M30",
  ].join("\n");
  const doc = await plotGerber(await openFilms([
    { name: "a.gbr", read: async () => Buffer.from(silk) },
    { name: "b.drl", read: async () => Buffer.from(route) },
  ]));
  const [mark, holes] = doc.layers;
  assert.equal(mark.negative, undefined);
  assert.match(mark.notes[0], /按弦/);
  assert.equal(mark.w, 5.2);
  assert.deepEqual(holes.notes, []);
  assert.equal(holes.w, 10);
  assert.equal(holes.svg.match(/<use /g)?.length, 2);
  assert.match(holes.svg, /M 1000 2000 4000 2000/);
});

test("AD 圆弧区域后省略 G01 的直线不丢失，后续 I/J 仍按原方向插补", async t => {
  const file = path.join(temp(t), "inner.G4");
  for (const [mode, flag] of [["G02", 0], ["G03", 1]] as const) {
    // G37 后直接换笔，直线分别省略圆心和显式写零。最后一段只给圆心与终点。
    fs.writeFileSync(file, "%FSLAX24Y24*%%MOMM*%%ADD10C,0.2*%G75*" +
      "G36*X20000Y10000D02*" + mode + "I-10000J0D01*D02*G37*D10*" +
      "X30000Y0D02*Y40000D01*X50000I0J0D01*X70000I10000D01*M02*");
    const { html } = await packGerberHtml(file);
    const [film] = JSON.parse(html.toString().match(/id="data">(.+?)<\/script>/)![1]).layers;
    assert.doesNotMatch(film.svg, /A 0 0 /);
    assert.ok(film.svg.includes("M 3000 0 3000 4000 5000 4000 A 1000 1000 0 0 " + flag + " 7000 4000"));
    assert.ok(Math.abs(film.h - (flag ? 4.2 : 5.2)) < 1e-8);
  }
});

test("AD0165 首个 D02 缺省一轴时仅按唯一可解的直角弧还原起点", async () => {
  const head = "%FSLAX25Y25*%%MOIN*%%ADD44C,0.00025*%D44*G75*";
  const draw = async (body: string) => (await plotGerber(await openFilms([
    { name: "corner.GKO", read: async () => Buffer.from(head + body + "M02*") },
  ]))).layers[0];
  // 源板左下圆角约 3 mm，若从 X=0 起笔就会横穿整板。
  const arc = "Y-83153D02*G03*X-328189Y-94964I11811J0D01*";
  const left = await draw(arc);
  assert.match(left.svg, /M -3400 -831\.53 A 118\.11 118\.11 0 0 1 -3281\.89 -949\.64/);
  assert.match(left.notes.join(""), /省略 X/);
  const bottom = await draw("X-83153D02*G02*X-94964Y-328189I0J11811D01*");
  assert.match(bottom.svg, /M -831\.53 -3400 A 118\.11 118\.11 0 0 0 -949\.64 -3281\.89/);
  assert.match(bottom.notes.join(""), /省略 Y/);
  // 继承上一次坐标、显式 X、合法的零起点及不满足直角条件的情况都不触发推断。
  for (const body of ["X-340000Y0D02*" + arc, "X-340000" + arc,
    "Y10000D02*G03X10000Y0I10000J0D01*", arc.replace("-94964", "-94963")]) {
    assert.doesNotMatch((await draw(body)).notes.join(""), /还原起点/);
  }
});

test("AD0960 接近整周的丝印弧使用原始圆心，保留非重合终点", async () => {
  for (const [mode, flag, sign, j] of [["G03", 1, "", "-8548"], ["G02", 0, "-", "8548"]] as const) {
    const data = "%FSLAX25Y25*%%MOIN*%%ADD13C,0.006*%D13*G75*" +
      "X60081Y" + sign + "210284D02*" + mode + "X60098Y" + sign + "210293I4880J" + j + "D01*M02*";
    const [film] = (await plotGerber(await openFilms([
      { name: "silk.GTO", read: async () => Buffer.from(data) },
    ]))).layers;
    // I/J 给出的圆心是 (649.61, ±2017.36)。短弦的两个末位误差不能放大成圆心偏移。
    const arc = "98.429012 98.429012 0 0 " + flag + " ";
    assert.ok(film.svg.includes("M 600.81 " + sign + "2102.84 A " + arc + "564.13 " + sign + "1968.56 " +
      arc + "698.41 " + sign + "1931.88 " + arc + "735.09 " + sign + "2066.16 " +
      arc + "600.98 " + sign + "2102.93"));
  }
});

test("AD 板框的半圆按两端点确定直径，保留整圆与普通弧", async () => {
  // 2.5 英寸格式不能精确表示半个末位，半径向上取整后 SVG 会把圆心推离弦中点。
  const input = [
    "%FSLAX25Y25*%", "%MOIN*%", "%ADD10C,0.003*%", "D10*G75*",
    "X476923Y317531D02*G03X488734Y317531I5906J0D01*",
    "G01X0Y0D02*G02X0Y0I1000J0D01*",
    "G01X0Y0D02*G03X2000Y2000I0J2000D01*M02*",
  ].join("\n");
  const [film] = (await plotGerber(await openFilms([{ name: "board.GKO", read: async () => Buffer.from(input) }]))).layers;
  assert.match(film.svg, /59\.055 59\.055 0 0 1 4887\.34 3175\.31/);
  // 即使对径点都能精确表示，缩放后也不应由两段半圆重新推算圆心。
  assert.match(film.svg, /M 0 0 A 10 10 0 0 0 10 10 10 10 0 0 0 20 0 10 10 0 0 0 10 -10 10 10 0 0 0 0 0/);
  assert.match(film.svg, /20 20 0 0 1 20 20/);
});

test("单精度弦长缩短时，半圆仍经过指定方向的弧中点", async () => {
  const head = "%FSLAX25Y25*%%MOIN*%%ADD10C,0.00050*%D10*G75*";
  // 两端写入 SVG 后相距 84.66，转为单精度会比直径小约 0.00009。
  assert.ok(Math.fround(2735.39) - Math.fround(2650.73) < 2 * Math.fround(42.33));
  for (const [mode, flag, y] of [["G03", 1, "1174.63"], ["G02", 0, "1259.29"]] as const) {
    const body = "X265073Y121696D02*" + mode + "*X273539Y121696I4233J0D01*M02*";
    const [layer] = (await plotGerber(await openFilms([
      { name: "ring.gbr", read: async () => Buffer.from(head + body) },
    ]))).layers;
    // 两段仍共用同一笔画，弧中点只有一个，终点和原始半径保持不变。
    const arc = "42.33 42.33 0 0 " + flag + " ";
    assert.ok(layer.svg.includes("A " + arc + "2693.06 " + y + " " + arc + "2735.39 1216.96"));
  }
});

test("半圆原始直径精确但单位圆弦长缩短时仍保留弧中点", async () => {
  // SVG 的两端可精确表示。按半径归一化时，两个绝对坐标发生不同方向的取整。
  const f = Math.fround, scale = f(1 / 2000);
  assert.equal(f(65500) - f(61500), 4000);
  assert.ok(f(65500 * scale) - f(61500 * scale) < 2);
  const head = "%FSLAX45Y45*%%MOMM*%%ADD10C,0.05*%D10*G75*";
  for (const [mode, flag, mid] of [["G02", 0, 3000], ["G03", 1, 7000]] as const) {
    const read = async () => Buffer.from(head + "X6550000Y500000D02*" + mode + "X6150000Y500000I-200000J0D01*M02*");
    const [film] = (await plotGerber(await openFilms([{ name: "arcs.gbr", read }]))).layers;
    const arc = "2000 2000 0 0 " + flag + " ";
    assert.ok(film.svg.includes("A " + arc + "63500 " + mid + " " + arc + "61500 5000"));
    assert.match(film.svg, /stroke-width="50"/);
  }
});

test("AD 小整圆在单精度直径缩短时保留四个极值和闭合点", async t => {
  const file = path.join(temp(t), "circle.GM6");
  const head = "%FSLAX25Y25*%%MOIN*%%ADD12C,0.00591*%%ADD13C,0.00394*%G75*";
  // 转换器原本会把同端点整圆写成一对半圆，浏览器读取后的直径小于两倍半径。
  assert.ok(Math.fround(513.66) - Math.fround(507.76) < 2 * Math.fround(2.95));
  for (const [mode, flag, first, last] of [
    ["G03", 1, "2237.83", "2231.93"], ["G02", 0, "2231.93", "2237.83"],
  ] as const) {
    const body = "X51366Y223488D02*" + mode + "I-295J0D01*M02*";
    fs.writeFileSync(file, head + "D12*" + body);
    const { html } = await packGerberHtml(file);
    const [disk] = JSON.parse(html.toString().match(/id="data">(.+?)<\/script>/)![1]).layers;
    assert.ok(Math.abs(disk.w - 0.299974) < 1e-9 && Math.abs(disk.h - disk.w) < 1e-9);
    assert.match(disk.svg, /<circle cx="510\.71" cy="2234\.88" r="5\.905"\/>/);
    // 只换成较窄的圆笔，真实内径必须保留。不能将所有同端点插补都变为实心圆。
    fs.writeFileSync(file, head + "D13*" + body);
    const [ring] = (await plotGerber(await openGerberPath(file))).layers;
    const a = "2.95 2.95 0 0 " + flag + " ";
    assert.ok(ring.svg.includes("M 513.66 2234.88 A " + a + "510.71 " + first + " " +
      a + "507.76 2234.88 " + a + "510.71 " + last + " " + a + "513.66 2234.88"));
    assert.match(ring.svg, /stroke-width="3\.94"/);
  }
});

test("宽笔整圆遵守 IPNEG 和后续局部清除曝光", async t => {
  const head = "%FSLAX24Y24*%%MOMM*%%ADD10C,2*%%ADD11C,1*%";
  const circle = "D10*G75*X10000Y0D02*G03I-10000J0D01*";
  // 笔宽恰等于中心线直径。整层负片清除整个圆盘，局部清除只去掉中心的小孔。
  for (const negative of [true, false]) {
    const data = head + (negative ? "%IPNEG*%" : "") + circle +
      (negative ? "" : "G01*%LPC*%D11*X0Y0D03*%LPD*%") + "M02*";
    const [film] = (await plotGerber(await openFilms([
      { name: "circle.gbr", read: async () => Buffer.from(data) },
    ]))).layers;
    assert.match(film.svg, negative ? /id="film-ipneg"/ : /id="film_clear-1"/);
    const raster = spawnSync("rsvg-convert", ["-w", "400"], { input: film.svg });
    if ((raster.error as NodeJS.ErrnoException)?.code === "ENOENT") return t.skip("未安装 rsvg-convert");
    assert.equal(raster.status, 0, raster.stderr.toString());
    const png = PNG.sync.read(raster.stdout);
    const alpha = (x: number, y: number) => png.data[(y * png.width + x) * 4 + 3];
    assert.deepEqual([alpha(200, 200), alpha(300, 200), alpha(20, 20)],
      negative ? [0, 0, 255] : [0, 255, 0]);
  }
});

test("AD 斜向半圆修正取整误差，超过半周的弧保留原来的圆心方向", async () => {
  const head = "%FSLAX25Y25*%%MOIN*%%ADD10C,0.00394*%D10*G75*";
  // 第一段的直径在 X 方向跨越 279 个末位，Y 方向跨越 278 个末位。
  const disk = head + "X124667Y287163D02*G03X124388Y287441I-139J139D01*" +
    "G01D02*G03X124667Y287163I139J-139D01*M02*";
  const large = head + "X105856Y135489D02*G03X70671Y135486I-17593J120D01*M02*";
  const [dot, arc] = (await plotGerber(await openFilms([
    { name: "a.GM7", read: async () => Buffer.from(disk) },
    { name: "b.GTO", read: async () => Buffer.from(large) },
  ]))).layers;
  const diameter = (Math.hypot(279, 278) + 394) * 0.000254;
  assert.ok(Math.abs(dot.w - diameter) < 1e-8 && Math.abs(dot.h - diameter) < 1e-8);
  // 由端点和 I/J 计算圆心到弦的垂距。SVG 的大弧标记与垂距必须同时保留。
  const chord = Math.hypot(35185, 3);
  const altitude = (35185 * 120 + 3 * 17593) / chord;
  const radius = Number(arc.svg.match(/A ([\d.]+) [\d.]+ 0 1 1 706\.71 1354\.86/)?.[1]);
  assert.ok(Math.abs(radius * 100 - Math.hypot(chord / 2, altitude)) < 0.00001);

  // 阻焊开窗两端的半径差略大于两个末位。用圆心到弦的有符号距离检验近半圆的弧顶。
  const mask = head + "X-6882Y59072D02*G03X6888Y59070I6886J-17D01*M02*";
  const [opening] = (await plotGerber(await openFilms([
    { name: "mask.GTS", read: async () => Buffer.from(mask) },
  ]))).layers;
  const r = Number(opening.svg.match(/A ([\d.]+) [\d.]+ 0 1 1 68\.88 590\.7/)?.[1]) * 100;
  const half = Math.hypot(6885, 1);
  assert.ok(Math.abs(Math.sqrt(r * r - half * half) - (6885 * 17 - 6886) / half) < 0.003);
});

test("离线 HTML 的斜向大弧和短弧只包含扫过的轴向极值", async t => {
  const dir = temp(t);
  const head = "%FSLAX24Y24*%%MOMM*%%ADD10C,0.1*%D10*G75*";
  // 与 V5 arcBounds 共用半径 5 mm 的弧。大弧经过左、上、下三个极值，短弧只经过右端。
  const cases = [
    ["X30000Y40000D02*G03X30000Y-40000I-30000J-40000D01*", "1 1", [-5.05, -5.05, 8.1, 10.1]],
    ["X30000Y-40000D02*G02X30000Y40000I-30000J40000D01*", "1 0", [-5.05, -5.05, 8.1, 10.1]],
    ["X30000Y40000D02*G02X30000Y-40000I-30000J-40000D01*", "0 0", [2.95, -4.05, 2.1, 8.1]],
  ] as const;
  cases.forEach(([arc], i) => fs.writeFileSync(path.join(dir, i + ".gbr"), head + arc + "M02*"));
  const { html } = await packGerberHtml(dir);
  const { layers } = JSON.parse(html.toString().match(/id="data">(.+?)<\/script>/)![1]);
  assert.equal(layers.length, cases.length);
  // 同时检查图幅中的半笔宽与 SVG 大弧、方向标志，防止反向插补落在弦的另一侧。
  for (const layer of layers) {
    const [, flags, bounds] = cases[Number(path.parse(layer.name).name)];
    assert.deepEqual([layer.x, layer.y, layer.w, layer.h], bounds);
    assert.ok(layer.svg.includes("A 5000 5000 0 " + flags + " "));
  }
});

test("远离原点的微小 G36 区域在离线 HTML 使用局部坐标，板上位置保持不变", async t => {
  const file = path.join(temp(t), "tiny.gbr");
  fs.writeFileSync(file, "%FSLAX46Y46*%%MOMM*%%ADD10C,0*%D10*G36*" +
    "X27418431Y-205444945D02*X27418350D01*X27418430Y-205444929D01*X27418431Y-205444945D01*G37*M02*");
  const { html } = await packGerberHtml(file);
  const film = JSON.parse(html.toString().match(/id="data">(.+?)<\/script>/)![1]).layers[0];
  assert.ok(Math.abs(film.x - 27.41835) < 1e-10 && Math.abs(film.y + 205.444945) < 1e-10);
  assert.deepEqual([film.w, film.h], [0.000081, 0.000016]);
  assert.match(film.svg, /viewBox="0 0 0\.081 0\.016"/);
  // 顶点不再落到同一个单精度数上，保留实际三角形方向及高度。
  assert.match(film.svg, /M 0\.081 0 0 0 0\.08 0\.016 0\.081 0/);
});

test("KiCad 两个半圆拼接的小圆环在离线 HTML 中保留中心孔与笔宽", async t => {
  const input = path.join(temp(t), "ring.gbr");
  // 与 V5 splitCircle 共用负坐标和两次独立起笔。中心线半径 0.381 mm，线宽 0.508 mm。
  fs.writeFileSync(input, [
    "%FSLAX46Y46*%%MOMM*%%ADD10C,0.508*%D10*G75*",
    "X-21245600Y-24500000D02*G02X-22007600I-381000J0D01*",
    "G01X-22007600Y-24500000D02*G02X-21245600I381000J0D01*M02*",
  ].join(""));
  const result = await packGerberHtml(input);
  const doc = JSON.parse(result.html.toString().match(/id="data">(.+?)<\/script>/)![1]);
  const ring = doc.layers[doc.active];
  assert.deepEqual([ring.w, ring.h], [1.27, 1.27]);
  assert.match(ring.svg, /stroke-width="508"/);
  assert.equal(ring.svg.match(/381 381 0 0 0/g)?.length, 2);
  // 按内外径的解析值检查整圈，边缘一像素留给抗锯齿。
  const raster = spawnSync("rsvg-convert", ["-w", "1000"], { input: ring.svg });
  if ((raster.error as NodeJS.ErrnoException)?.code === "ENOENT") return t.skip("未安装 rsvg-convert");
  assert.equal(raster.status, 0, raster.stderr.toString());
  const png = PNG.sync.read(raster.stdout);
  let errors = 0;
  for (let y = 0; y < 1000; y++) for (let x = 0; x < 1000; x++) {
    const r2 = (x - 499.5) ** 2 + (y - 499.5) ** 2;
    const ink = png.data[(y * png.width + x) * 4 + 3] >= 128;
    if (ink ? r2 < 99 ** 2 || r2 > 501 ** 2 : r2 > 101 ** 2 && r2 < 499 ** 2) errors++;
  }
  assert.equal(errors, 0);
});

test("离线 HTML 保留 Allegro 同点连画的圆点与往返线，以及 AD 独立小整圆的直径", async t => {
  const dir = temp(t);
  const input = path.join(dir, "silk_top.art");
  // 与 GerberViewTest 使用同一组坐标，首尾重合的往返线仍有非零长度。
  fs.writeFileSync(input, [
    "%FSLAX24Y24*%%MOMM*%%ADD10C,1*%D10*X0Y0D02*Y0D01*D01*X0Y0D01*",
    "X20000Y0D02*X20000D01*Y0D01*X40000Y0D02*X60000D01*X40000D01*M02*",
  ].join(""));
  fs.writeFileSync(path.join(dir, "marker.GM6"),
    "%FSLAX46Y46*%%MOMM*%%ADD10C,0.06*%G75*D10*X30000Y0D02*G03I-30000J0D01*M02*");
  const result = await packGerberHtml(input);
  const doc = JSON.parse(result.html.toString().match(/id="data">(.+?)<\/script>/)![1]);
  assert.equal(doc.layers.length, 2);
  const silk = doc.layers[doc.active], marker = doc.layers[1 - doc.active];
  assert.deepEqual([silk.name, silk.w, silk.h], ["silk_top.art", 7, 1]);
  assert.deepEqual([marker.name, marker.w, marker.h], ["marker.GM6", 0.12, 0.12]);
  // 每毫米 100 像素，分别检查两圆点、间隙和往返线中段。
  const raster = spawnSync("rsvg-convert", ["-w", "700"], { input: silk.svg });
  if ((raster.error as NodeJS.ErrnoException)?.code === "ENOENT") return t.skip("未安装 rsvg-convert");
  assert.equal(raster.status, 0, raster.stderr.toString());
  const png = PNG.sync.read(raster.stdout);
  assert.deepEqual([50, 150, 250, 550].map(x => png.data[(50 * png.width + x) * 4 + 3]), [255, 0, 255, 255]);
});

test("Allegro 丝印用单独 D01 原地落笔，D02 换点不连线", async t => {
  const file = path.join(temp(t), "assy.art");
  fs.writeFileSync(file, "%FSLAX24Y24*%%MOMM*%%ADD10C,1*%D10*G01X0Y0D02*D01*D01*" +
    "G01D02*D01*X20000D02*D01*M02*");
  const { html } = await packGerberHtml(file);
  const [dots] = JSON.parse(html.toString().match(/id="data">(.+?)<\/script>/)![1]).layers;
  assert.deepEqual([dots.w, dots.h], [3, 1]);
  // 与 GerberViewTest::repeatedPoint 使用相同的两处圆心和中间空白点。
  const raster = spawnSync("rsvg-convert", ["-w", "300"], { input: dots.svg });
  if ((raster.error as NodeJS.ErrnoException)?.code === "ENOENT") return t.skip("未安装 rsvg-convert");
  assert.equal(raster.status, 0, raster.stderr.toString());
  const png = PNG.sync.read(raster.stdout);
  assert.deepEqual([50, 150, 250].map(x => png.data[(50 * png.width + x) * 4 + 3]), [255, 0, 255]);
});

test("离线 HTML 对回绕区域逐轮廓填充，独立曝光重叠后仍有铜", async t => {
  const input = path.join(temp(t), "plane.art");
  const start = "%FSLAX24Y24*%%MOMM*%%ADD10C,0.4*%D10*";
  // 与 V5 regions 共用坐标。两个同向矩形在中间 2 mm 内回绕两次。
  const twice = "G36*X0Y0D02*X40000D01*Y40000D01*X0D01*Y0D01*" +
    "X20000D01*X60000D01*Y40000D01*X20000D01*Y0D01*X0D01*G37*";
  const rect = "G36*X0Y0D02*X60000D01*Y40000D01*X0D01*Y0D01*G37*";
  const reversed = "G36*X40000Y0D02*X60000Y0D01*X60000Y40000D01*X40000D01*" +
    "Y0D01*X0D01*Y40000D01*X40000D01*Y0D01*G37*";
  const clear = "%LPC*%X10000Y10000D03*";
  for (const [body, expected] of [
    [twice + clear, [255, 0, 255, 0]],
    [rect + "%LPC*%" + twice, [0, 255, 0, 0]],
    [reversed + rect + clear, [255, 255, 255, 0]],
  ] as const) {
    fs.writeFileSync(input, start + body + "M02*");
    const result = await packGerberHtml(input);
    const doc = JSON.parse(result.html.toString().match(/id="data">(.+?)<\/script>/)![1]);
    const film = doc.layers[doc.active];
    assert.deepEqual([film.w, film.h], [6, 4]);
    assert.equal(previewSvg(film), film.svg);
    const raster = spawnSync("rsvg-convert", ["-w", "600"], { input: film.svg });
    if ((raster.error as NodeJS.ErrnoException)?.code === "ENOENT") return t.skip("未安装 rsvg-convert");
    assert.equal(raster.status, 0, raster.stderr.toString());
    const png = PNG.sync.read(raster.stdout);
    // 横向检查左右单绕区和中心重叠区，最后检查局部清除孔中心。
    const alpha = (x: number, y: number) => png.data[(y * png.width + x) * 4 + 3];
    assert.deepEqual([alpha(100, 200), alpha(300, 200), alpha(500, 200), alpha(100, 300)], expected);
  }
});

test("G36 真自交在预览和 HTML 中提示毫米交点，独立区域交叠不误报", async t => {
  const dir = temp(t);
  const selected = path.join(dir, "cross.art");
  const start = "%FSLAX24Y24*%%MOMM*%%MIA1B0*OFA5B1*%";
  // 与 V5 一致，源坐标 (2, 2) 经 X 镜像和偏移后在显示坐标 (3, 3)。
  fs.writeFileSync(selected, start + "G36*X0Y0D02*X40000Y40000D01*X0D01*X40000Y0D01*X0D01*G37*M02*");
  fs.writeFileSync(path.join(dir, "overlap.art"), start +
    "G36*X0Y0D02*X40000D01*Y30000D01*X0D01*Y0D01*G37*" +
    "G36*X10000Y10000D02*X50000D01*Y40000D01*X10000D01*Y10000D01*G37*M02*");
  const preview = await plotGerber(await openGerberPath(selected));
  const result = await packGerberHtml(selected);
  const offline = JSON.parse(result.html.toString().match(/id="data">(.+?)<\/script>/)![1]);
  for (const doc of [preview, offline]) {
    assert.match(doc.layers[doc.active].notes[0], /G36 轮廓自交.*\(3\.0000, 3\.0000\) mm/);
    assert.deepEqual(doc.layers[1 - doc.active].notes, []);
    // 只作诊断，不在预览中拆掉或替换原始路径。
    assert.match(doc.layers[doc.active].svg, /M 0 0 4000 4000 0 4000 4000 0 0 0/);
  }
});

test("KiCad 铜层尖点不会把真实的交点提示挤掉", async () => {
  const tip = "%FSLAX46Y46*%%MOMM*%G36*X115988546Y-95490589D02*G01*X116036775Y-95541144D01*" +
    "X116523418Y-95821936D01*X116024270Y-95533929D01*X115983317Y-95488470D01*" +
    "X115974747Y-95448179D01*X115974747Y-95433740D01*X115988546Y-95490589D01*G37*";
  // 两条相邻斜边几乎完全折返，后面的独立区域才有内部交点。
  const cross = "G36*X0Y0D02*X4000000Y4000000D01*X0D01*X4000000Y0D01*X0D01*G37*";
  const [a, b] = (await plotGerber(await openFilms([
    { name: "a.gbr", read: async () => Buffer.from(tip + "M02*") },
    { name: "b.gbr", read: async () => Buffer.from(tip + cross + "M02*") },
  ]))).layers;
  assert.deepEqual(a.notes, []);
  assert.match(b.notes[0], /自交.*\(2\.0000, 2\.0000\)/);
});

test("KiCad 单孔钻孔层按实际孔径输出整圆", async () => {
  for (const diameter of [1.1, 2.083]) {
    const data = "M48\nMETRIC\nT1C" + diameter + "\n%\nT1\nX203.43Y-78.48\nM30\n";
    const [film] = (await plotGerber(await openFilms([{ name: "npth.drl", read: async () => Buffer.from(data) }]))).layers;
    assert.ok(film.drill && Math.abs(film.w - diameter) < 1e-9 && Math.abs(film.h - diameter) < 1e-9);
    // 钻孔使用 SVG 圆，放大后不能退化为固定边数的多边形。
    assert.equal(Number(film.svg.match(/<circle [^>]*r="([^"]+)"/)![1]), diameter * 500);
  }
});

test("同极性的连续重复区域只着色一次，保留相邻尖角和清除后的再次曝光", async () => {
  const head = "%FSLAX24Y24*%%MOMM*%%ADD10C,0.4*%D10*";
  const tip = "G36*X0Y0D02*X60000D01*X30000Y40000D01*X0Y0D01*G37*";
  const draw = async (body: string, ip = "") => {
    const [film] = (await plotGerber(await openFilms([
      { name: "tip.art", read: async () => Buffer.from(ip + head + body + "M02*") },
    ]))).layers;
    return film.svg.match(/<path d="[^"]+"\/>/g) ?? [];
  };
  // 只移动一个文件末位的顶点仍是另一条边。独立曝光不能合并为一条奇偶填充路径。
  const single = await draw(tip);
  assert.equal(single.length, 1);
  assert.deepEqual(await draw(tip.repeat(3)), single);
  assert.deepEqual(await draw(tip.repeat(2), "%IPNEG*%"), single);
  assert.equal((await draw(tip + tip.replace("Y40000", "Y40001"))).length, 2);
  // 同一蒙版内的重复清除也只绘制一次。穿过蒙版后，原来的暗区需要重新曝光。
  assert.deepEqual(await draw(tip + "%LPC*%" + tip.repeat(2)), [...single, ...single]);
  assert.deepEqual(await draw(tip + "%LPC*%X30000Y10000D03*%LPD*%" + tip), [...single, ...single]);
});

test("Allegro 清除后再画整圆，环与铜面之间保留 26.5 µm 间隙", async t => {
  // 与 V5 seam 共用 AL0322 的尺寸。清除半径 1.6281 mm，圆环外半径 1.5 + 0.2032 / 2 mm。
  const input = path.join(temp(t), "ring.art");
  fs.writeFileSync(input, "%FSLAX45Y45*MOMM*%%ADD10R,4X4*%%ADD11C,.2032*%G75*D10*X0Y0D03*" +
    "%LPC*%G36*X162810Y0D02*G03I-162810J0D01*G37*%LPD*%D11*X150000Y0D02*G03I-150000J0D01*M02*");
  const { html } = await packGerberHtml(input);
  const { layers } = JSON.parse(html.toString().match(/id="data">(.+?)<\/script>/)![1]);
  const svg = previewSvg(layers[0]);
  assert.match(svg, /<mask /);
  const raster = spawnSync("rsvg-convert", ["-w", "1600"], { input: svg });
  if ((raster.error as NodeJS.ErrnoException)?.code === "ENOENT") return t.skip("未安装 rsvg-convert");
  assert.equal(raster.status, 0, raster.stderr.toString());
  const png = PNG.sync.read(raster.stdout);
  // 400 px/mm，沿四个半径依次检查孔内、圆环、窄缝和外侧铜面。
  for (const [dx, dy] of [[1, 0], [0, 1], [-1, 0], [0, -1]]) {
    const alpha = (r: number) => png.data[((800 + dy * r) * png.width + 800 + dx * r) * 4 + 3];
    assert.deepEqual([540, 600, 646, 680].map(alpha), [0, 255, 0, 255]);
  }
});

test("光圈宏只在自身范围内清除，重复闪光保留已有焊盘和再次曝光", async t => {
  // 与 V5 macroMask 使用同一组指令，第二次闪光的透明开窗覆盖一个已有圆焊盘。
  const input = path.join(temp(t), "oval.gp1");
  fs.writeFileSync(input, [
    "%FSLAX24Y24*%%MOMM*%%AMRING*21,1,6,4,0,0,0*1,0,3,0,0*1,1,1,0,0*%",
    "%ADD10C,0.6*%%ADD11RING*%D10*X70000Y0D03*D11*X0Y0D03*X80000Y0D03*M02*",
  ].join(""));
  const result = await packGerberHtml(input);
  const doc = JSON.parse(result.html.toString().match(/id="data">(.+?)<\/script>/)![1]);
  const film = doc.layers[doc.active];
  assert.deepEqual([film.x, film.y, film.w, film.h], [-3, -2, 14, 4]);
  assert.equal(previewSvg(film), film.svg);
  const raster = spawnSync("rsvg-convert", ["-w", "1400"], { input: film.svg });
  if ((raster.error as NodeJS.ErrnoException)?.code === "ENOENT") return t.skip("未安装 rsvg-convert");
  assert.equal(raster.status, 0, raster.stderr.toString());
  const png = PNG.sync.read(raster.stdout);
  // 距离边缘至少 0.25 mm，取两个中心、两个开窗、外环和既有焊盘的实际覆盖率。
  const alpha = (x: number) => png.data[(200 * png.width + x) * 4 + 3];
  assert.deepEqual([300, 400, 550, 1000, 1100, 1200].map(alpha), [255, 0, 255, 255, 255, 0]);
});

test("Allegro 轮廓宏的顶点数包含闭合点时，仍按末尾角度旋转", async () => {
  const data = [
    "%FSLAX24Y24*%%MOMM*%%AMA*4,1,4,0,0,2,0,2,1,0,1,0,0,90*%",
    "%AMB*4,1,5,0,0,2,0,2,1,0,1,0,0,90*%%ADD10A*%%ADD11B*%",
    "D10*X0Y0D03*D11*X40000Y0D03*M02*",
  ].join("");
  const [film] = (await plotGerber(await openFilms([{ name: "pad.art", read: async () => Buffer.from(data) }]))).layers;
  // 若漏掉其中一种写法，包围盒只剩单个焊盘的宽度。
  assert.deepEqual([film.x, film.y, film.w, film.h], [-1, 0, 5, 2]);
  assert.equal(film.svg.match(/<polygon /g)?.length, 2);
});

test("纯线板框缩小时保留一像素，毫米、英寸和曝光遮罩的源几何不变", async () => {
  const outline = "%FSLAX46Y46*%%MOMM*%%ADD10C,0.002*%D10*X0Y0D02*X100000000D01*M02*";
  const load = async (data: string) => (await plotGerber(await openFilms([
    { name: "edge.gbr", read: async () => Buffer.from(data) },
  ]))).layers[0];
  for (const data of [outline, outline.replace("MOMM", "MOIN")]) {
    const film = await load(data);
    // 100.002 个文件单位的图幅，显示宽度达到 50001 像素时，2 个 SVG 单位正好对应 1 px。
    const view = previewSvg(film);
    const threshold = Number(view.match(/max-width:([\d.]+)px/)?.[1]);
    assert.ok(Math.abs(threshold - 50001) < 1e-6);
    assert.match(view, /path\[stroke-width="2"\]\{vector-effect:non-scaling-stroke;stroke-width:1px\}/);
    assert.doesNotMatch(film.svg, /non-scaling-stroke/);
    assert.match(film.svg, /stroke-width="2"/);
  }
  const cleared = await load(area);
  assert.equal(previewSvg(cleared), cleared.svg);
});

test("极窄机械层适应窗口时图像短边至少一像素，横竖线的毫米中心重合", async t => {
  const dir = temp(t);
  const start = "%FSLAX25Y25*%%MOIN*%%ADD14C,0.00394*%D14*";
  // 两条线长 4.83001 英寸。在 580 px 的可绘区内，笔宽只占 0.416 px。
  fs.writeFileSync(path.join(dir, "v.gbr"), start + "X0Y-241500D02*Y241501D01*M02*");
  fs.writeFileSync(path.join(dir, "h.gbr"), start + "X-241500Y0D02*X241501D01*M02*");
  const { html } = await packGerberHtml(dir);
  const page = html.toString();
  // 执行实际离线脚本。仅模拟页面节点，布局、图层选择和缩放由查看器自行计算。
  const node = () => ({
    style: {}, classList: { toggle() {} }, setAttribute() {}, append() {}, scrollIntoView() {},
    addEventListener() {}, querySelector: () => ({}), replaceChildren() {},
  });
  const elements = new Map<string, ReturnType<typeof node>>();
  function get(id: string) {
    if (!elements.has(id)) elements.set(id, node());
    return elements.get(id)!;
  }
  Object.assign(get("data"), { textContent: page.match(/id="data">(.+?)<\/script>/)![1] });
  Object.assign(get("stage"), { clientWidth: 580, clientHeight: 635 });
  Object.assign(get("zoom"), { offsetTop: 580 });
  const images: Record<string, string>[] = [];
  vm.runInNewContext(page.match(/<script>([\s\S]+?)<\/script>/)![1], {
    document: { documentElement: { lang: "zh" }, getElementById: (id: string) => id === "online" ? null : get(id),
      createElement: node }, window: { addEventListener() {} }, Blob, URL: { createObjectURL: () => "blob:film" },
    Image: class { style = {}; constructor() { images.push(this.style); } },
  });
  assert.equal(images.length, 2);
  for (const style of images) {
    const w = parseFloat(style.width), h = parseFloat(style.height);
    assert.equal(Math.min(w, h), 1);
    assert.ok(Math.abs(Math.max(w, h) - 510.4) < 0.01);
    // 奇数末位的端点令线中心偏离原点不到千分之一像素。
    assert.ok(Math.abs(parseFloat(style.left) + w / 2 - 290) < 0.001);
    assert.ok(Math.abs(parseFloat(style.top) + h / 2 - 290) < 0.001);
  }
});

test("G36 原地直线不扩大图幅或关闭细线显示，保留模态 D01 和同端点圆弧", async t => {
  const file = path.join(temp(t), "thin.gbr");
  const embedded = (html: Buffer) => JSON.parse(html.toString().match(/id="data">(.+?)<\/script>/)![1]);
  const start = "%FSLAX46Y46*%%MOMM*%%ADD10C,0.002*%D10*G75*G01*";
  // 机械层可能用连续 D01 重复同一点。显式重复单轴或双轴也没有填充面积。
  const empty = "G36*X200000000Y50000000D02*D01*D01*X200000000D01*Y50000000D01*D02*G37*";
  fs.writeFileSync(file, start + empty + "X0Y0D02*X100000000D01*M02*");
  const [line] = embedded((await packGerberHtml(file)).html).layers;
  assert.ok(Math.abs(line.w - 100.002) < 1e-7 && Math.abs(line.h - 0.002) < 1e-7);
  assert.match(previewSvg(line), /non-scaling-stroke/);
  assert.equal(line.svg.match(/<path /g)?.length, 1);
  // 原地切换成 D01 后省略操作码的移动仍是填充边。只有 I/J 的圆弧也必须保留。
  fs.writeFileSync(file, start + "G36*X0Y0D02*D01*X2000000*Y2000000*X0Y0*G37*" +
    "G36*X4000000Y0D02*G03I1000000J0D01*G37*M02*");
  const [filled] = embedded((await packGerberHtml(file)).html).layers;
  assert.equal(filled.svg.match(/<path /g)?.length, 2);
  assert.match(filled.svg, / A /);
  assert.equal(previewSvg(filled), filled.svg);
});

test("V5 默认 3.5 钻孔格式保留完整精度并按 G91 累加", async () => {
  const src = [
    "G92", "M48", "METRIC", "FMAT,2", "T01C0.80000", "DETECT,ON", "ATC,ON", "%", "G91", "T01",
    "X+01234567Y+00600000", "X+00800000Y+00400000", "X+00500000", "M30",
  ].join("\r\n");
  const [film] = (await plotGerber(await openFilms([{ name: "Drill.TXT", read: async () => Buffer.from(src) }]))).layers;
  assert.equal(film.format, "3.5");
  assert.deepEqual(film.notes, []);
  assert.match(film.svg, /x="25345.67" y="10000"/);
});

test("零宽辅助图元不扩张图幅，增量直线的 LPC 遮罩具有二维范围", async () => {
  const src = [
    "%FSLIX24Y24*%", "%MOMM*%", "%ADD10C,1.0*%", "%ADD11C,2.0*%", "%ADD12C,0.0*%",
    "%AMGuide*1,1,0.0,1.,2.*20,1,0.0,0,0,1,2,0*%", "%ADD13Guide*%",
    "D12*X800000Y0D02*X-800000D01*D13*X500000Y0D03*",
    "D10*G01X-480000Y0D02*X100000Y0D01*%LPC*%D11*X-50000Y0D03*%LPD*%M02*",
  ].join("\n");
  const [film] = (await plotGerber(await openFilms([{ name: "a.gtl", read: async () => Buffer.from(src) }]))).layers;
  assert.deepEqual([film.x, film.y, film.w, film.h], [1.5, -1, 11, 2]);
  // LPC 只作用于此前的 1 mm 走线，即使清除圆直径为 2 mm。
  assert.match(film.svg, /<mask id="film_clear-1"[^>]*maskUnits="userSpaceOnUse"[^>]+height="1000"/);
});

test("多次 LPC 不应反复削弱未被清除的外边缘", async t => {
  const pad = "%FSLAX46Y46*%%MOMM*%%ADD10R,2X2*%%ADD11C,0.25*%D10*X1000000Y1000000D03*";
  // 交替挖孔和闪光，边缘始终不接触清除区域。图幅和定位不随蒙版白底扩展。
  const pass = "%LPC*%D11*X1000000Y1000000D03*%LPD*%X1500000Y1000000D03*";
  const [film] = (await plotGerber(await openFilms([
    { name: "edge.gto", read: async () => Buffer.from(pad + pass.repeat(12) + "M02*") },
  ]))).layers;
  assert.deepEqual([film.x, film.y, film.w, film.h], [0, 0, 2, 2]);
  const masks = [...film.svg.matchAll(/<mask [^>]*x="([^"]+)" y="([^"]+)" width="([^"]+)" height="([^"]+)"><g><rect ([^>]+)>/g)];
  assert.equal(masks.length, 12);
  for (const [, x, y, w, h, rect] of masks) {
    assert.ok(+x < 0 && +y < 0 && +x + +w > 2000 && +y + +h > 2000);
    assert.ok(rect.startsWith('x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '"'));
  }
  // 左边缘落在像素内部 1/4 处，透明度应保留约 75%，中心仍需镂空。
  const svg = film.svg.replace('viewBox="0 0 2000 2000"', 'viewBox="-2.5 0 2000 2000"');
  const raster = spawnSync("rsvg-convert", ["-w", "200"], { input: svg });
  if ((raster.error as NodeJS.ErrnoException)?.code === "ENOENT") return t.skip("未安装 rsvg-convert");
  assert.equal(raster.status, 0, raster.stderr.toString());
  const png = PNG.sync.read(raster.stdout);
  const alpha = (x: number) => png.data[(100 * png.width + x) * 4 + 3];
  assert.ok(alpha(0) > 170 && alpha(0) < 210);
  assert.equal(alpha(100), 0);
});

test("Gerber ZIP 按相对路径分层，离线 HTML 安全嵌入标题和图层", async t => {
  const dir = temp(t);
  const zip = new JSZip();
  zip.file("front/film.gbr", top);
  zip.file("back/film.gbr", area);
  zip.file("README.txt", "excluded-text");
  // macOS 压缩包的资源分支不能被当成额外的光绘层。
  zip.file("__MACOSX/._bad.gbr", top);
  const input = path.join(dir, "多层.zip");
  fs.writeFileSync(input, await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }));
  const title = "</script><script>alert(1)</script>";
  const result = await packGerberHtml(input, { title });
  assert.equal(result.layerCount, 2);
  // 页面标题按 HTML 转义，内嵌图层按 JSON 转义，解析后还原同一原文。
  const html = result.html.toString();
  assert.ok(!html.includes(title) && !html.includes("excluded-text") && !html.includes(dir));
  assert.doesNotMatch(html, /<script src=|<link rel="stylesheet"|id="online"/);
  const payload = JSON.parse(html.match(/id="data">(.+?)<\/script>/)![1]);
  assert.equal(payload.title, title);
  assert.deepEqual(payload.layers.map(l => l.name), ["back/film.gbr", "front/film.gbr"]);
  assert.ok(payload.layers.every(layer => layer.svg.startsWith("<svg ")));
});

test("IPNEG 按共同范围合成，局部清除、再次曝光和板框保留在离线 HTML", async () => {
  const result = await packGerberHtml(planePath);
  const doc = JSON.parse(result.html.toString().match(/id="data">(.+?)<\/script>/)![1]);
  const film = doc.layers[doc.active];
  assert.equal(film.name, "Plane.GP1");
  assert.equal(film.negative, true);
  assert.deepEqual(doc.skipped, []);
  assert.deepEqual(film.notes, []);
  assert.deepEqual([film.x, film.y, film.w, film.h], [-0.05, -0.05, 40.1, 24.1]);
  // 原有的 LPC 蒙版只影响前面的曝光，后一次闪光和这组图形一起参与整层反转。
  assert.match(film.svg, /<mask id="film-ipneg"[^>]*maskUnits="userSpaceOnUse"/);
  assert.match(film.svg, /fill="#fff"\/><g fill="#000" stroke="#000"><g mask="url\(#film_clear-1\)">.*<\/g><use /);
  assert.match(film.svg, /<rect [^>]*mask="url\(#film-ipneg\)"/);
  assert.doesNotMatch(doc.layers[0].svg, /film-ipneg/);
  assert.ok(!("artwork" in film) && !("defs" in film));
});

test("IPNEG 负片像素验证，开窗透底、热焊盘回填、再次开孔和分割槽", async t => {
  // 可选的 SVG 光栅器只用于测试，运行时仍由浏览器直接显示矢量图。
  const raster = spawnSync("rsvg-convert", ["-w", "802", "-h", "482"], {
    input: (await plotGerber(await openGerberPath(planePath))).layers.find(f => f.negative)!.svg,
  });
  if ((raster.error as NodeJS.ErrnoException)?.code === "ENOENT") return t.skip("未安装 rsvg-convert");
  assert.equal(raster.status, 0, raster.stderr.toString());
  const png = PNG.sync.read(raster.stdout);
  // 每毫米 20 个像素，板框笔宽令原点距左边和下边各一个像素。
  function alpha(x: number, y: number) {
    return png.data[((481 - y * 20) * png.width + 1 + x * 20) * 4 + 3];
  }
  assert.equal(alpha(2, 2), 255);
  assert.equal(alpha(6, 18), 0);
  assert.equal(alpha(6, 6), 0);
  assert.equal(alpha(7, 6), 255);
  assert.equal(alpha(8, 6), 255);
  assert.equal(alpha(16, 6), 0);
  assert.equal(alpha(18, 6), 0);
  assert.equal(alpha(18, 18), 255);
});

test("IPNEG 识别独立参数块，跨单位对齐，单独的矩形负片保留底色", async () => {
  const source = (name: string, data: string) => ({ name, read: async () => Buffer.from(data) });
  const negative = source("a.gp1", top.replace("%ADD10C,0.1*%", "%IPNEG*%%ADD10R,0.1X0.2*%"));
  const single = await plotGerber(await openFilms([negative]));
  assert.ok(single.layers[0].w > 2.54 && single.layers[0].h > 5.08);
  // 后读入的毫米参考层跨越负坐标，英寸负片必须沿用相同原点，不能按自身中心缩放。
  const ref = "%FSLAX24Y24*%%MOMM*%%IPPOS*%%ADD10R,50.8X50.8*%D10*X127000Y0D03*M02*";
  const doc = await plotGerber(await openFilms([
    negative, source("b.gko", ref), source("c.gbr", "G04 Ignore %IPNEG*%\n%TF.FilePolarity,Negative*%\n" + top),
    source("d.drl", holes), source("bad.gbr", "%IPPOS*%%IPNEG*%" + top),
  ]));
  assert.deepEqual(doc.layers.filter(l => l.negative).map(l => l.name), ["a.gp1"]);
  assert.equal(doc.skipped.length, 1);
  assert.match(doc.skipped[0], /bad.gbr.*IP/);
  const film = doc.layers[0];
  assert.equal(film.unit, "in");
  const bounds = film.svg.match(/viewBox="([^"]+)"/)![1].split(" ").map(Number);
  // 跨单位来回换算允许浮点尾差，比较千分之一英寸坐标，而非数字的字符串格式。
  [-500, -1000, 2000, 2000].forEach((v, i) => assert.ok(Math.abs(bounds[i] - v) < 1e-8));
  assert.match(film.svg, /x="1000" y="500"/);
});

test("CLI gerber-html 位置参数、覆盖保护、错误输入不破坏已有输出", t => {
  const dir = temp(t);
  const file = path.join(dir, "top.pho"), output = path.join(dir, "预览.html");
  fs.writeFileSync(file, top);
  const cli = (...args: string[]) => spawnSync(process.execPath, [
    "--import", "tsx", path.resolve(__dirname, "../bin/hqpcb-lite-cli.ts"), "gerber-html", ...args, "--json",
  ], { encoding: "utf8" });
  const run = cli(dir, output, "--lang", "en", "--theme", "dark");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).layerCount, 1);
  const html = fs.readFileSync(output, "utf8");
  assert.match(html, /lang="en" data-theme="dark"/);
  assert.notEqual(cli("--in", file, "--out", output).status, 0);
  fs.writeFileSync(file, "not a Gerber");
  assert.notEqual(cli(file, output, "-f").status, 0);
  assert.equal(fs.readFileSync(output, "utf8"), html);
});

test("lite 出片 ZIP 作为只读会话打开，预览、上传、会话 HTML 和通用导出使用同一批层", async t => {
  const dir = temp(t);
  const source = path.resolve(__dirname, "../samples/04_all_basics.hqpcbx");
  const zip = await exportGerberZip(source);
  const board = path.join(dir, "中文.zip");
  fs.writeFileSync(board, zip.zip);
  const server = await start({ listen: "127.0.0.1:0", board, portFile: path.join(dir, "port.json") });
  t.after(stop);
  const base = String(server.url);
  const session = server.session as { id: string; kind: string; readonly: boolean };
  // 即使未传 --readonly，制造会话也不能申请工程写权限。
  assert.equal(session.kind, "gerber");
  assert.equal(session.readonly, true);
  const view = new URL(String(server.viewUrl));
  assert.equal(view.pathname, "/gerberview");
  assert.match(await (await fetch(view)).text(), /id="online"/);
  const preview = await (await fetch(base + "/api/gerber/preview" + view.search)).json();
  assert.ok(preview.layers.some(l => l.drill));
  assert.equal(preview.layers.length, zip.fileCount);
  // 浏览器传文件内容，不能由名称猜测路径或读入服务器上的同名文件。
  const form = new FormData();
  form.append("files", new Blob([holes]), "钻孔.drl");
  form.append("files", new Blob([top]), "顶层.gbr");
  form.append("files", new Blob([fs.readFileSync(planePath)]), "负片.gp1");
  const uploaded = await fetch(base + "/api/gerber/preview", { method: "POST", body: form });
  const layers = (await uploaded.json()).layers;
  assert.equal(layers.length, 3);
  assert.match(layers.find(l => l.negative).svg, /mask="url\(#film-ipneg\)"/);
  // 浏览器的 File.name 只有末段；目录内同名图层和自定义后缀由相对路径区分。
  const folder = new FormData();
  for (const label of ["a/film.1", "b/film.1", "../film.1"]) {
    folder.append("files", new Blob([top]), "film.1");
    folder.append("paths", label);
  }
  const batch = await fetch(base + "/api/gerber/preview", { method: "POST", body: folder });
  assert.deepEqual((await batch.json()).layers.map(l => l.name), ["a/film.1", "b/film.1", "film.1"]);
  const api = await (await fetch(base + "/openapi.json")).json();
  assert.ok(api.paths["/api/gerber/preview"].get);
  assert.ok(api.paths["/api/gerber/html"].post);
  const res = await fetch(base + "/api/session/" + session.id + "/export/html", { method: "POST" });
  assert.equal(res.headers.get("x-html-kind"), "gerber");
  assert.match(await res.text(), /CopperTop.GTL/);
  const out = path.join(dir, "out.html");
  const post = (route: string, body: object) => fetch(base + route, { method: "POST", body: JSON.stringify(body) });
  const meta = await (await post("/api/export/html", { path: board, out })).json();
  assert.equal(meta.bytes, fs.statSync(out).size);
  // 单独检查输出扩展名和会话写保护，失败时源 ZIP 的全部字节都应保持不变。
  assert.equal((await post("/api/gerber/html", { session: session.id, out: board })).status, 400);
  assert.equal((await post("/api/session/" + session.id + "/save", {})).status, 403);
  assert.deepEqual(fs.readFileSync(board), zip.zip);
  // PCB 导出也会经过文档分发，确保 POST 请求体可完整交给原处理器。
  const pcb = await post("/api/export/html", { path: source });
  assert.equal(pcb.headers.get("x-html-kind"), "pcb");
  await pcb.arrayBuffer();
  const created = await (await post("/api/session", { board, readonly: false })).json();
  assert.equal(created.session.readonly, true);
  assert.equal((await fetch(base + "/api/session/" + created.session.id, { method: "DELETE" })).status, 200);
});
