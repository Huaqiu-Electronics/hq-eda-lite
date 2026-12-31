import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
  assert.match(film.svg, /10 10 0 0 0 20 0 10 10 0 0 0 0 0/);
  assert.match(film.svg, /20 20 0 0 1 20 20/);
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
