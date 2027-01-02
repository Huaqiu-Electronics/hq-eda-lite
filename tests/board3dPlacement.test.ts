import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateSync, gzipSync, gunzipSync } from "node:zlib";
import { buildSync } from "esbuild";
import { BoardEdit } from "../src/board/boardEdit";
import { buildEmptyHqpcbx } from "../src/kicad/skeleton";
import { writeModels as writeAllegroModels } from "../src/allegro/write/models";
import { convertKicadPcbToHqpcbx } from "../src/kicad";
import { resolveModelPath, zipStoreFile } from "../src/kicad/write/models";
import { readStepFromProject } from "../src/scene/stepUnwrap";
import { loadProject } from "../orm";
import { projectToSceneGzip, boardToCloud } from "../src/scene/fromProject";
import { sceneComponents, BodyContours } from "../src/scene/sceneComponents";
import { LiteServer } from "../src/http/server";

// 直接加载查看器入口，与实际 WebView 共用 Three.js 和模型变换实现。
const view = path.resolve(__dirname, "../pcbview/webview");
function viewer(dir: string) {
  const outfile = path.join(dir, "view.cjs");
  buildSync({ stdin: { resolveDir: view, contents: "export * from './board3dStep.js';" +
    "export * from './stepBatches.js'; export * from './stepAssembly.js'; export * from './board3dFrom2d.js';" },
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

test("KiCad 库迁移按原库目录精确匹配，保留项目里的压缩模型", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lite-3d-library-"));
  const old = process.env.KICAD10_3DMODEL_DIR;
  t.after(() => {
    if (old === undefined) delete process.env.KICAD10_3DMODEL_DIR;
    else process.env.KICAD10_3DMODEL_DIR = old;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const lib = path.join(dir, "system"), board = path.join(dir, "main.kicad_pcb");
  process.env.KICAD10_3DMODEL_DIR = lib;
  const suffix = "Example.3dshapes/Package_2.5";
  const step = Buffer.from("ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;");
  fs.mkdirSync(path.join(lib, "Example.3dshapes"), { recursive: true });
  const target = path.join(lib, suffix + ".step");
  fs.writeFileSync(target, step);
  // 非本机的旧根目录和压缩文件扩展名应回到同库的 STEP。
  assert.equal(resolveModelPath("D:\\old\\" + suffix + ".stpZ", board), target);
  const model = "${KIPRJMOD}/old/" + suffix;
  assert.equal(resolveModelPath(model + ".wrl", board), target);
  assert.equal(resolveModelPath(model.replace("Example", "Other") + ".step", board), "");
  // 工程自带的文件优先。两种压缩封装均需在入库前还原原始 STEP。
  const local = path.join(dir, "old", suffix);
  fs.mkdirSync(path.dirname(local), { recursive: true });
  fs.writeFileSync(local + ".stpZ", gzipSync(step));
  fs.writeFileSync(local + ".step.gz", zipStoreFile("case.stp", step, true));
  assert.equal(resolveModelPath(model + ".stpZ", board), local + ".stpZ");
  const fp = (ref: string, ext: string) => '(footprint "Test" (layer "F.Cu") (at 1 1)' +
    '(property "Reference" "' + ref + '") (model "' + model + ext + '"))';
  fs.writeFileSync(board, '(kicad_pcb (version 20240108) (generator pcbnew)' +
    '(layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup) (net 0 "")' +
    fp("X1", ".stpZ") + fp("X2", ".step.gz") + ')');
  const hqpcbxPath = path.join(dir, "model.hqpcbx");
  convertKicadPcbToHqpcbx({ kicadPath: board, hqpcbxPath });
  const project = loadProject(hqpcbxPath);
  const chunks = gunzipSync(projectToSceneGzip(project)).toString().trim().split("\n").map(s => JSON.parse(s));
  const parts = chunks.find(c => c.part === "components").components;
  assert.equal(parts.length, 2);
  for (const c of parts) assert.deepEqual(readStepFromProject(project, c.com_def_id), step);
});

test("单体 STEP 的表示坐标架不再与封装旋转叠加，装配体及原始字节保持不变", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lite-brep-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const api = viewer(dir);
  const data = "#1=ADVANCED_BREP_SHAPE_REPRESENTATION('开关',(#2,#3),#7);" +
    "#2=MANIFOLD_SOLID_BREP('body',#8);#3=AXIS2_PLACEMENT_3D('',#4,#5,#6);" +
    "#4=CARTESIAN_POINT('',(0.,0.,0.));#5=DIRECTION('',(0.,-1.,0.));#6=DIRECTION('',(1.,0.,0.));";
  const raw = Buffer.from(data);
  const clean = Buffer.from(api.localBrepBytes(raw)).toString();
  assert.ok(clean.includes("'开关',(#2   ),#7"));
  assert.equal(raw.toString(), data);
  const assembly = Buffer.from(data + "#10=ITEM_DEFINED_TRANSFORMATION('','',#3,#9);");
  assert.equal(api.localBrepBytes(assembly), assembly);
  const identity = Buffer.from(data.replace("(0.,-1.,0.)", "(0.,0.,1.)"));
  assert.equal(api.localBrepBytes(identity), identity);
});

test("无所属器件的机械轮廓按底面挤出，不生成器件或模型请求", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lite-mechanical-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const api = viewer(dir);
  // 机械轮廓坐标为 DBU，高度已经转换为毫米。
  const cloud = boardToCloud({ layers: [], components: [], items: [
    { kind: "package", layer_id: 7009, xs: [0, 2e6, 2e6, 0], ys: [0, 0, 1e6, 1e6],
      free_body: { height: 2.5, bottom: true } },
  ] });
  const scene = api.extrudeBoard3DFrom2D(cloud);
  const bodies = scene.parts.filter((p: any) => p.kind === "body");
  assert.equal(bodies.length, 1);
  const z = bodies[0].verts.filter((_: number, i: number) => i % 6 === 2);
  near(Math.min(...z), -2.53);
  near(Math.max(...z), -0.03);
  assert.equal(scene.steps.length, 0);
});

// Allegro 的异形引脚仅出现在铜区时，普通焊盘可能只有第一脚。
test("3D 混合焊盘简化外形覆盖完整引脚范围，完整普通焊盘保留实际尺寸", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mixed-pads-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const api = viewer(dir);
  function box(pads: number[][]) {
    const scene = api.extrudeBoard3DFrom2D({
      components: [{ refdes: "U3", id: "u", x: -34, y: -17, angle: 180, pin_bounds: [-36, -20, -32, -14] }],
      pads: pads.map(([x, y]) => ({ root_id: "u", x, y, w: 1, h: 1.4 })),
    });
    const verts = scene.parts.find((p: any) => p.kind === "body").verts;
    const xs = verts.filter((_: number, i: number) => i % 6 === 0);
    const ys = verts.filter((_: number, i: number) => i % 6 === 1);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  }
  // 缺失的一排引脚不能在投影中消失，也不能围绕元件中心旋转两次。
  box([[-32, -14]]).forEach((v, i) => near(v, [-36.2, -20.2, -31.8, -13.8][i]!));
  box([[-32, -14], [-36, -20]]).forEach((v, i) => near(v, [-36.45, -20.65, -31.55, -13.35][i]!));
});

test("STEP 小写指数只改数值，不修改名称、注释、装配属性和输入缓冲区", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lite-step-numbers-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const api = viewer(dir);
  const text = "#1=CARTESIAN_POINT('中文''(1e-3,)',(6.19e-10, -1e+2,3E-4));" +
    "/* (2e-6,3e7) */ #3=ITEM_DEFINED_TRANSFORMATION('','',#4,#5);";
  const original = Buffer.from(text);
  const normalized = Buffer.from(api.localBrepBytes(original));
  assert.equal(normalized.toString(), text.replace("6.19e-10, -1e+2", "6.19E-10, -1E+2"));
  assert.equal(original.toString(), text);
  assert.equal(api.localBrepBytes(normalized), normalized);
});

test("STEP 分批保留实体引用及面色，漏壳、空网格和映射装配回到整件路径", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lite-step-batches-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const api = viewer(dir);
  const text = "DATA;#1=ADVANCED_BREP_SHAPE_REPRESENTATION('',(#2,#3),#4);" +
    "#2=MANIFOLD_SOLID_BREP('A',#5);#3=MANIFOLD_SOLID_BREP('B',#6);" +
    "#4=REPRESENTATION_CONTEXT('','');#5=CLOSED_SHELL('',());#6=CLOSED_SHELL('',());" +
    "#7=SHAPE_DEFINITION_REPRESENTATION(#8,#1);#8=PRODUCT_DEFINITION_SHAPE('','',$);" +
    "#9=MECHANICAL_DESIGN_GEOMETRIC_PRESENTATION_REPRESENTATION('',(#10),#4);" +
    "#10=STYLED_ITEM('',(),#2);";
  const reader = { ReadStepFile: (bytes: Uint8Array) => {
    const s = Buffer.from(bytes).toString();
    for (const token of ["#2=MANIFOLD_SOLID", "#3=MANIFOLD_SOLID", "#10=STYLED_ITEM"]) assert.ok(s.includes(token));
    return { success: true, meshes: [{ index: { array: [0, 1, 2] } }] };
  } };
  assert.equal(api.readSolidBatches(reader, text).meshes.length, 1);
  assert.equal(api.readSolidBatches(reader, text + "#11=SHELL_BASED_SURFACE_MODEL('',());"), undefined);
  assert.equal(api.readSolidBatches(reader, text + "#11=MAPPED_ITEM('',#1,#2);"), undefined);
  assert.equal(api.readSolidBatches({ ReadStepFile: () => ({ success: true, meshes: [] }) }, text), undefined);
});

test("Allegro MILS 的 0x346 位移按所属记录换算，VIEW 筛选项不能给邻近封装指派模型", () => {
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  for (const [i, pkg] of ["QFN28", "1206"].entries()) {
    edit.table("component_instance").add({ id: String(i + 1), refdes: "U" + i, package_name: pkg });
  }
  const xml = Buffer.from("<step-assembly><part name='example'/></step-assembly>");
  const record = (kind: number, data: string) => {
    const header = Buffer.alloc(24);
    header.writeUInt16LE(3);
    header.writeUInt16LE(kind, 2);
    header.writeUInt32LE(101, 12);
    header.writeUInt16LE(0x68, 16);
    return Buffer.concat([header, Buffer.from(data + "\0")]);
  };
  writeAllegroModels(edit, Buffer.concat([Buffer.from("!VIEW=Top!PKG=1206!DEVICE=!\0"),
    record(0x345, "QFN28.STEP,1,2,0,0,0,0," + xml.length),
    record(0x346, "MILS,0,0,30,-90,0,90"), deflateSync(xml)]));
  const [primary, other] = edit.rows("component_instance");
  const def = edit.rows("component_def").find(d => d.id === primary.com_def_id);
  assert.ok(def);
  near(Number(def.dz), 0.762);
  assert.deepEqual([Number(def.rx), Number(def.ry), Number(def.rz)], [-90, 0, 90]);
  assert.ok(!other.com_def_id || other.com_def_id === "0");
});
