import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { gunzipSync } from "node:zlib";
import { loadProject } from "../orm";
import { boardToCloud, projectToBoardItems, projectToSceneGzip } from "../src/scene/fromProject";
import { diffScene } from "../src/scene/patch";
import { projectToGerberFiles } from "../src/export/toGerbv";
import { packSingleHtml } from "../src/export/singleHtml";
import { extrudeBoard3DFrom2D } from "../pcbview/webview/board3dFrom2d.js";
import { drawLabelVector } from "../pcbview/webview/textAlign.js";
import { writeLabelMesh } from "../pcbview/webview/rnDirect.js";
import { pickAtPoint, pickInRect, BoxMode } from "../pcbview/webview/select.js";

const sample = path.resolve("samples/04_all_basics.hqpcbx");
const scene = (p: ReturnType<typeof loadProject>) => boardToCloud(projectToBoardItems(p));

// 样例使用绝对毫米、六位小数；跳过填充面与圆弧，只比较圆孔径直线。
function silkLines(plot: string) {
  const widths = new Map<string, number>();
  const lines: number[][] = [];
  let x = 0, y = 0, width = 0, region = false;
  for (const cmd of plot.split(/\r?\n/)) {
    const def = cmd.match(/^%ADD(\d+)C,([\d.]+)/);
    if (def) widths.set(def[1], Number(def[2]));
    const aperture = cmd.match(/^G54D(\d+)/);
    if (aperture) width = widths.get(aperture[1])!;
    if (cmd.startsWith("G36")) region = true;
    if (cmd.startsWith("G37")) region = false;
    const m = cmd.match(/^G01X(-?\d+)Y(-?\d+)D0([12])/);
    if (!m || region) continue;
    const nx = Number(m[1]) / 1e6, ny = Number(m[2]) / 1e6;
    if (m[3] === "1") lines.push([x, y, nx, ny, width]);
    x = nx;
    y = ny;
  }
  return lines;
}

test("样例全部文字笔画与出片坐标、线宽一致，原始文字和选择范围仍可用", () => {
  const p = loadProject(sample);
  const sc = scene(p);
  const plot = projectToGerberFiles(p).files.find(f => f.name === "SilkTop.GTO")!;
  const expected = silkLines(plot.data.toString());
  // 工程文字最后出片。忽略同层的板上图形，不忽略任何文字线段。
  const actual: number[][] = [];
  for (const t of sc.texts) {
    const a = t.vector.lines;
    for (let i = 0; i < a.length; i += 5) actual.push(a.slice(i, i + 5));
  }
  assert.equal(sc.texts.length, 7);
  assert.equal(actual.length, 213);
  assert.deepEqual(actual, expected.slice(-actual.length));
  // 点击在长字符串末端，距原锚点超过一个字号。
  const ctx = { sel: { text: true } };
  const [x0, y0, x1, y1] = sc.texts[0].vector.bounds;
  assert.equal(pickAtPoint(sc, ctx, x1, (y0 + y1) / 2, 0.01)[0]?.label, "all basics");
  assert.equal(pickInRect(sc, ctx, { x1: x0, y1: y0, x2: x1, y2: y1 }, BoxMode.Contain)[0]?.key, "text:0");
  assert.equal(pickAtPoint(sc, { ...ctx, layerOn: { 1004: false } }, x1, y1, 0.01).length, 0);
});

test("切换字库触发文字增量更新，镜像和旋转只参与一次排版", () => {
  const p = loadProject(sample);
  const row = p.rows("graphic_label")[0];
  const before = scene(p);
  // 仅换字库，位置、内容、字号和对象数量均不变。
  row.stroke_font = "serif";
  const after = scene(p);
  const patch = diffScene(before, after);
  assert.deepEqual(Object.keys(patch.changes), ["texts"]);
  assert.equal(patch.changes.texts[0].items.length, 1);
  assert.notDeepEqual(before.texts[0].vector, after.texts[0].vector);
  row.stroke_font = "allegro";
  const stick = scene(p).texts[0];
  assert.notDeepEqual(stick.vector, after.texts[0].vector);
  // KiCad 存储的隐式镜像以 180° 编码，排版后应与显式镜像等价。
  row.stroke_font = "newstroke";
  row.properties_json = JSON.stringify({ thicknessMm: 0.22, charWidthMm: 1, kicadMirror: true });
  row.rotation_deg = "270";
  const implicit = scene(p).texts[0];
  row.rotation_deg = "90";
  row.is_mirrored = "1";
  const explicit = scene(p).texts[0];
  assert.deepEqual(implicit.vector, explicit.vector);
  assert.notDeepEqual(stick.vector, explicit.vector);
});

test("工程内嵌 TTF 在场景、离线 HTML 与 3D 中保留字腔，文件不携带字体", () => {
  const project = loadProject(sample);
  // 刻意使用本机没有的族名，确保命中工程字面而非同名字体。
  const font = fs.readFileSync("fonts/OpenSans-Regular.ttf").toString("base64");
  const face = { id: "98", family_name: "LiteTestFace", format: "ttf", weight: "400",
    italic: "0", data_blob: "\\b" + font + " " };
  const p = { ...project, rows: (name: string) => name === "project_font" ? [face] : project.rows(name) };
  const row = p.rows("graphic_label")[0];
  Object.assign(row, { text: "O8", font_family: face.family_name, font_id: face.id,
    font_type: "truetype", is_use_ttfonts: "1", properties_json: '{"source":"altium"}' });
  const gz = projectToSceneGzip(p);
  const result = packSingleHtml(sample, gz, { pcbAssetsRoot: "pcbview", schviewRoot: "schview", pluginsRoot: "plugins" });
  const str = result.html.toString();
  const cfg = JSON.parse(str.match(/<script>window\.__PCBVIEW__ = (.*);<\/script>/)![1]);
  const stream = gunzipSync(Buffer.from(cfg.sceneGzBase64, "base64")).toString();
  // 离线交付物只应包含轮廓，无需携带嵌入字体的二进制或缓存目录。
  assert.equal(stream.includes(font.slice(0, 100)), false);
  assert.doesNotMatch(stream, /hqpcb-project-fonts|\.ttf/);
  const texts = stream.trim().split("\n").map(line => JSON.parse(line)).find(c => c.part === "texts").texts;
  assert.deepEqual(texts[0].vector.faces.map((face: unknown[]) => face.length).sort(), [2, 3]);
  assert.deepEqual(texts, scene(p).texts);
  const board = extrudeBoard3DFrom2D(scene(p));
  assert.deepEqual(board.silk_labels.find(l => l.text === "O8").vector, texts[0].vector);
  // HTML 内嵌的实际脚本也必须更新，避免只替换模块版。
  const bundled = gunzipSync(Buffer.from(str.match(/const b=Uint8Array.from\(atob\("([^"]+)"\)/)![1], "base64"));
  assert.equal(bundled.toString(), fs.readFileSync("pcbview/viewer.iife.js", "utf8"));
  assert.match(bundled.toString(), /drawLabelVector/);
});

test("反白笔画只清除文字框内的笔画，WebGL 三角形和 Canvas 奇偶填充保留内孔", () => {
  const p = loadProject(sample);
  const row = p.rows("graphic_label")[0];
  Object.assign(row, { text: "O", is_inverted: "1" });
  const { vector } = scene(p).texts[0];
  assert.equal(vector.lines, undefined);
  assert.ok(vector.faces.some(f => f.length > 1));
  // 圆环在反白矩形内切出一块独立的中心岛。
  assert.ok(vector.faces.length > 1);
  const fills: string[] = [];
  const noop = () => {};
  const ctx = { save: noop, restore: noop, scale: noop, translate: noop, beginPath: noop,
    moveTo: noop, lineTo: noop, closePath: noop, fill: (mode: string) => fills.push(mode) };
  drawLabelVector(ctx, vector, 0, 0, 10, "white");
  assert.deepEqual(fills, vector.faces.map(() => "evenodd"));
  const verts: number[][] = [];
  writeLabelMesh({ writeVertex14: (...args: number[]) => verts.push(args) }, vector, 1, 0);
  let area = 0;
  for (let i = 0; i < verts.length; i += 3) {
    const [a, b, c] = verts.slice(i, i + 3);
    area += Math.abs((b[0]-a[0])*(c[1]-a[1]) - (b[1]-a[1])*(c[0]-a[0])) / 2;
  }
  const [x0, y0, x1, y1] = vector.bounds;
  assert.ok(area > 0 && area < (x1 - x0) * (y1 - y0));
});

test("缺失字面只降级对应标注，已有 KiCad 缓存不重复绘制", () => {
  const p = loadProject(sample);
  const [bad, cached] = p.rows("graphic_label");
  Object.assign(bad, { font_type: "truetype", is_use_ttfonts: "1", font_family: "NoSuchLiteFont_0348" });
  cached.properties_json = '{"kicadRenderCache":true}';
  const sc = scene(p);
  // 如果字体无法精确匹配，优先生成替代字体的矢量，制造输出不得套用此策略。
  assert.equal(sc.texts[0].fontFallback, true);
  assert.equal(sc.stats.fontFallbacks, 1);
  assert.ok(sc.texts[0].vector.faces.length);
  assert.throws(() => projectToGerberFiles(p), /needs a TTF/);
  assert.equal(sc.texts[0].text, bad.text);
  assert.equal(sc.texts[1].renderCache, true);
  assert.equal(sc.texts[1].vector, undefined);
  assert.ok(sc.texts[2].vector.lines.length);
  assert.ok(!extrudeBoard3DFrom2D(sc).silk_labels.some(l => l.text === cached.text));
});

test("指定字体缺失时自动使用默认字形，保留反白、镜像和多行排版", () => {
  const p = loadProject(sample);
  const row = p.rows("graphic_label")[0];
  Object.assign(row, { text: "B08\nR1", is_mult_line: "1", is_inverted: "1", is_mirrored: "1",
    rotation_deg: "75", is_use_ttfonts: "1", font_type: "truetype", font_family: "NoSuchLiteFont_0348" });
  const fallback = scene(p).texts[0];
  assert.equal(fallback.fontFallback, true);
  assert.ok(fallback.vector.faces.length);
  // 用同一标签显式指定默认字体，两次投影的轮廓与边界应完全相同。
  row.font_family = "Open Sans";
  const explicit = scene(p).texts[0];
  assert.equal(explicit.fontFallback, undefined);
  assert.deepEqual(fallback.vector, explicit.vector);
});
