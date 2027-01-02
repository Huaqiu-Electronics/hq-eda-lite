import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { buildSync } from "esbuild";
import { convertKicadPcbToHqpcbx } from "../src/kicad";
import { loadProject } from "../orm";
import { projectToSceneGzip } from "../src/scene/fromProject";
import { sceneComponents, BodyContours } from "../src/scene/sceneComponents";
import { LiteServer } from "../src/http/server";

// 直接加载查看器入口，与实际 WebView 共用 Three.js 和模型变换实现。
const view = path.resolve(__dirname, "../pcbview/webview");
function viewer(dir: string) {
  const outfile = path.join(dir, "view.cjs");
  buildSync({ stdin: { resolveDir: view, contents: "export * from './board3dStep.js';" +
    "export * from './stepAssembly.js'; export * from './board3dFrom2d.js';" },
    alias: { three: path.join(view, "vendor/three/three.module.js") },
    bundle: true, platform: "node", format: "cjs", outfile, logOverride: { "empty-import-meta": "silent" } });
  return require(outfile);
}

function near(actual: number, expected: number) {
  assert.ok(Math.abs(actual - expected) < 1e-5, actual + " != " + expected);
}

test("KiCad 同库多个实例分别挂接，隐藏、缺库与未放置互不影响", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lite-3d-kc-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const kicadPath = path.join(dir, "test.kicad_pcb"), hqpcbxPath = path.join(dir, "test.hqpcbx");
  const step = "ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;";
  fs.writeFileSync(path.join(dir, "test.step"), step);
  const fp = (ref: string, model: string, layer = "F.Cu") =>
    '(footprint "Lib:Same" (layer "' + layer + '") (at 10 20 90) (property "Reference" "' +
    ref + '") (pad "1" smd rect (at 0 0 90) (size 1 1) (layers "' + layer + '")) ' + model + ')';
  const model = '(model "test.step" (offset (xyz 1 2 3)))';
  fs.writeFileSync(kicadPath, '(kicad_pcb (version 20240108) (generator pcbnew)' +
    '(layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup) (net 0 "")' +
    fp("X1", model + '(model "test.step" (offset (xyz 0 0 4)))') +
    fp("X2", '(model "test.step" (scale (xyz 2 3 0.4)) (offset (xyz 1 2 3)))', "B.Cu") + fp("X3", '(model "test.step" hide)') +
    fp("X4", '(model "unavailable.step")') + fp("X5", '(model "test.step" (at (xyz 1 0 0)))') + ')');
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  // 验证实际发送给前端的 NDJSON，不只检查内存 DTO。
  const chunks = gunzipSync(projectToSceneGzip(loadProject(hqpcbxPath))).toString().trim().split("\n").map(s => JSON.parse(s));
  const components = chunks.find(chunk => chunk.part === "components").components;
  assert.deepEqual(components.map((c: any) => !!c.has_step), [true, true, false, false, true]);
  near(components[4].dx, -25.4);
  const api = viewer(dir);
  const scene = api.extrudeBoard3DFrom2D({ components: [...components, { ...components[0], id: "x", placed: false }] });
  assert.equal(scene.parts.filter((p: any) => p.kind === "body").length, 5);
  // 没有焊盘与模型的图形标记不应盖住丝印。
  const withLogo = api.extrudeBoard3DFrom2D({
    components: [components[0], { refdes: "Graphic", id: "g", x: 2, y: 2, pin_bounds: null },
      { refdes: "Poly", id: "p", x: 3, y: 4, angle: 90, pin_bounds: [2, 4, 4, 4] }],
    pads: [{ x: 10, y: -20, w: 1, h: 1, root_id: components[0].id }],
  });
  // 铜区型焊盘没有普通 pad 条目，仍应覆盖真实引脚且不能旋转两次。
  const bodies = withLogo.parts.filter((p: any) => p.kind === "body");
  assert.equal(bodies.length, 2);
  const poly = bodies.find((p: any) => p.pick_id === "p");
  near(Math.min(...poly.verts.filter((_: number, i: number) => i % 6 === 0)), 1.8);
  const loaded = scene.steps.filter((s: any) => s.has_step);
  assert.equal(loaded.length, 4);
  assert.equal(loaded[0].pick_id, loaded[1].pick_id);
  assert.notEqual(loaded[0].com_def_id, loaded[1].com_def_id);
  near(loaded[1].dz, 4);
  // 已有装配外形位于板坐标，底面只翻转挤出方向。
  const outlines = new BodyContours();
  outlines.add("p", 3000000, [1e6, 5e6, 5e6, 1e6], [1e6, 1e6, 4e6, 1e6]);
  const motor = api.extrudeBoard3DFrom2D({ components: [{ id: "p", angle: 90, x: 7, y: 8,
    body_contours: outlines.byOwner.get("p"), mirrored: true, pin_bounds: null }] });
  const mesh = motor.parts.find((p: any) => p.kind === "body");
  near(Math.min(...mesh.verts.filter((_: number, i: number) => i % 6 === 0)), 1);
  near(Math.min(...mesh.verts.filter((_: number, i: number) => i % 6 === 2)), -3.03);
  // 反向投影以另一板面为原点，不能把默认板厚写死在模型定义中。
  const reversed = api.extrudeBoard3DFrom2D({ components: [
    { ...components[0], model_opposite: true, dz: -2.4, z_shift: -2.4 },
    { refdes: "FID1", package: "Fiducial", id: "fid", x: 0, y: 0 },
  ] });
  near(reversed.steps[0].z_shift, 2.4 - reversed.thickness);
  assert.equal(reversed.parts.filter((p: any) => p.kind === "body").length, 1);
  // (1,2) 先绕 X 翻底面，再按源角度 +90° 绕 Z，板原点 (10,-20)。
  for (const s of [loaded[0], loaded[2]]) {
    const obj = api.buildStepGroup({ meshes: [{ attributes: { position: { array: [0,0,0, 1,0,0, 0,1,0] } } }] });
    api.orientLocal(obj, s);
    // 验证在底面翻转、90° 旋转前应用局部比例，毫米偏移保持不变。
    near(obj.scale.x, s.mirrored ? 2 : 1);
    near(obj.scale.y, s.mirrored ? 3 : 1);
    near(obj.scale.z, s.mirrored ? 0.4 : 1);
    api.placeOnBoard(obj, s, 1.6);
    const xyz = obj.matrixWorld.elements.slice(12, 15);
    near(xyz[0], s.mirrored ? 12 : 8);
    near(xyz[1], -19);
    near(xyz[2], s.mirrored ? -3.02 : 4.62);
  }
});

test("共用几何的实例比例独立，旧属性和退化比例保持原尺寸", () => {
  const rows = (name: string) => name === "component_def" ? [{ id: "1" }] :
    ['{"locked":true,"model_scale":[0.9,1.1,0.4]}', "locked", '{"model_scale":[0,1,1]}', ""]
      .map((custom_attr_raw, i) => ({ id: String(i), com_def_id: "1", custom_attr_raw }));
  const parts = sceneComponents({ rows, stepBlob: () => Buffer.from("step") } as any);
  assert.ok(parts[0].locked);
  assert.deepEqual(parts.map(c => "model_scale" in c ? c.model_scale : undefined),
    [[0.9,1.1,0.4], undefined, undefined, undefined]);
});

test("AD 显式 DZ 保留穿板模型原点补偿和字符串主键", () => {
  const id = "9007199254740993";
  const rows = (name: string) => name === "component_def"
    ? [{ id, dz: "-38.9899", has_standoff: "1", standoff: "-3.4873" }]
    : [{ id: "1", com_def_id: id, placed_flag: "1" }];
  const [c] = sceneComponents({ rows, stepBlob: () => Buffer.from("step") } as any);
  assert.equal(c.com_def_id, id);
  assert.ok("z_shift" in c);
  near(c.z_shift, -38.9899);
});

test("Allegro 英寸根装配复用毫米壳体，无需 OCCT 即可渐进加载", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lite-3d-al-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const api = viewer(dir);
  // 开壳连接器的局部空面只触发一次精细重读，失败时保留原结果。
  const filled = { index: { array: [0, 1, 2] } };
  const coarse = { success: true, meshes: [filled, { index: { array: [] } }] };
  const fine = { success: true, meshes: [filled, filled] };
  const reader = (retry: () => unknown) => ({
    ReadStepFile: (_: unknown, options: any) => options ? retry() : coarse,
  });
  assert.equal(api.readOcctMesh(reader(() => fine), new Uint8Array()), fine);
  assert.equal(api.readOcctMesh(reader(() => { throw Error("bad"); }), new Uint8Array()), coarse);
  const child = (x: number) => '<child ref="b" xform="0.03937007874 0 0 0 0 0.03937007874 0 0 0 0 0.03937007874 0 ' + x + ' 0 0 1"/>';
  const xml = '<step-assembly root="p"><product id="p" shape="a"/><shape id="a" unit="in 0.0254">' +
    child(0) + child(1) + '</shape><shape id="b" unit="mm 0.001" shell="s"/><shell id="s">' +
    '<v p="1 0 0"/><v p="0 1 0"/><v p="0 0 1"/><f v="0 1 2"/></shell></step-assembly>';
  const data = Buffer.from(xml);
  const m = api.assemblyMesh(data).meshes;
  assert.equal(m.length, 2);
  // 局部面色、壳体默认色都要保留，结束标签恢复壳体色。
  const twoColors = xml.replace('<shell id="s">', '<shell id="s" color="ff0000">')
    .replace('<f v="0 1 2"/>', '<facets color="0000ff"><f v="0 1 2"/></facets><f v="2 1 0"/>');
  const faces = api.assemblyMesh(Buffer.from(twoColors)).meshes[0].brep_faces;
  assert.deepEqual(faces, [{ first: 0, last: 0, color: [0,0,1] }, { first: 1, last: 1, color: [1,0,0] }]);
  near(m[0].attributes.position.array[0], 1);
  near(m[1].attributes.position.array[0], 26.4);
  const steps = ["1", "2"].map(pick_id => ({ pick_id, has_step: true, com_def_id: "5", has_standoff: true }));
  const seen: string[] = [];
  const result = await api.loadStepInstances({ steps, boardThick: 1.6,
    urlOf: () => "data:application/octet-stream;base64," + data.toString("base64"),
    onInstance: (obj: any) => seen.push(obj.userData.part.pick_id) });
  assert.deepEqual(seen, ["1", "2"]);
  assert.equal(result.totalDefs, 1);
  // 超过一批的定义也应全部加载，保留调用方显式指定的上限。
  const run = (maxDefs?: number) => api.loadStepInstances({
    steps: Array.from({ length: 51 }, (_, i) => ({ ...steps[0], com_def_id: String(100 + i) })),
    boardThick: 1.6, maxDefs, urlOf: () => "data:application/octet-stream;base64," + data.toString("base64") });
  assert.equal((await run()).placed, 51);
  assert.equal((await run(2)).placed, 2);
  assert.throws(() => api.assemblyMesh(Buffer.from(xml.replace('ref="b"', 'ref="a"'))));
});

test("发布包仅包含 wasm.gz 时按 WASM 地址返回压缩资源", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lite-3d-wasm-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bytes = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);
  fs.writeFileSync(path.join(dir, "occt.wasm.gz"), gzipSync(bytes));
  // 使用内存响应核对浏览器识别 WASM 和解压所需的两个头。
  new LiteServer({ assets: dir, plugins: "" }).handleStatic({}, {
    setHeader() {},
    writeHead(code: number, headers: Record<string, string>) {
      assert.equal(code, 200);
      assert.equal(headers["Content-Type"], "application/wasm");
      assert.equal(headers["Content-Encoding"], "gzip");
    },
    end(data: Buffer) { assert.deepEqual(gunzipSync(data), bytes); },
  }, "/occt.wasm");
});
