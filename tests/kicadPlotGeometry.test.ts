import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isKicadModelBody } from "../src/export/gerbvShapeGeometry";
import { loadProject } from "../orm";
import { convertKicadForGerber, convertKicadPcbToHqpcbx } from "../src/kicad/convert";
import { projectToGerberFiles } from "../src/export/toGerbv";

// 两个同号焊盘属于不同封装。标题栏注释乱序、缺号，不可按文件中出现次序取值。
const source = `(kicad_pcb (version 20241229) (generator "pcbnew")
  (title_block (title "Board") (comment 4 "Author") (comment 1 "First"))
  (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (5 "F.SilkS" user))
  (setup) (net 0 "") (net 1 "/bus/CLK") (net 2 "GND")
  (footprint "J" (at 20 10 -90) (layer "F.Cu")
    (property "Reference" "J1" (at 0 0) (layer "F.SilkS") (hide yes))
    (fp_rect (start -2 -1) (end 2 1)
      (stroke (width 0.1) (type dash)) (fill no) (layer "F.SilkS"))
    (fp_text user "\${NET_NAME(01)} \${SHORT_NET_NAME(01)}" (at 1 1) (layer "F.SilkS")
      (effects (font (size 1 1) (thickness 0.1))))
    (fp_text user "\${TITLE}|\${COMMENT1}|\${COMMENT3}|\${COMMENT4}" (at 1 3)
      (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.1))))
    (pad "01" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net 1 "/bus/CLK")))
  (footprint "J" (at 40 10) (layer "F.Cu")
    (property "Reference" "J2" (at 0 0) (layer "F.SilkS") (hide yes))
    (fp_text user "\${NET_NAME(01)} \${NET_NAME(1)}" (at 1 1) (layer "F.SilkS")
      (effects (font (size 1 1) (thickness 0.1))))
    (pad "01" smd rect (at 0 0) (size 1 1) (layers "F.Cu") (net 2 "GND")))
  (gr_text "X" (at 30 20) (layer "F.SilkS")
    (effects (font (size -0.003 -0.002) (thickness 0.05)))))`;

// 编辑导入与制造导入走不同入口。源起点落在右上角时不能从包围盒左端开始画。
test("KiCad 编辑导入按旋转后的原始角点展开虚线", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-edit-dash-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const kicadPath = path.join(dir, "board.kicad_pcb");
  const hqpcbxPath = path.join(dir, "board.hqpcbx");
  fs.writeFileSync(kicadPath, source);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const project = loadProject(hqpcbxPath);
  // 编辑导入的可见文字和制片相同，保留未解析的焊盘号及前导零。
  const labels = new Set(project.rows("graphic_label").map(label => label.text));
  assert.ok(labels.has("/bus/CLK CLK"));
  assert.ok(labels.has("GND ${NET_NAME(1)}"));
  assert.ok(labels.has("Board|First||Author"));
  const segments = project.rows("graphic_path_segment");
  // 旋转 -90 度后首边从右向左，0.1 mm 笔宽下首段长度为 1.1 mm。
  assert.ok(segments.some(s => Number(s.x1_mm) === 21000000 && Number(s.y1_mm) === -8000000 &&
    Number(s.x2_mm) === 19900000 && Number(s.y2_mm) === -8000000));
});

for (const mode of ["lite", "v5"]) {
  const cli = process.env.HQPCB_CLI;
  test(`KiCad ${mode} 封装文字按所属焊盘与标题栏展开，虚线矩形保留旋转后起点`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-plot-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const kicadPath = path.join(dir, "board.kicad_pcb");
    const hqpcbxPath = path.join(dir, "board.hqpcbx");
    fs.writeFileSync(kicadPath, source);
    if (mode === "lite") convertKicadForGerber({ kicadPath, hqpcbxPath });
    else execFileSync(cli!, ["convert", kicadPath, hqpcbxPath], { timeout: 60000 });

    const project = loadProject(hqpcbxPath);
    // 从持久化标签读回结果，防止把变量解析推迟到 Gerber 写出时。
    const labels = new Map(project.rows("graphic_label").map(l => [l.text, l]));
    assert.ok(labels.has("/bus/CLK CLK"));
    assert.ok(labels.has("GND ${NET_NAME(1)}"));
    assert.ok(labels.has("Board|First||Author"));
    // KiCad 将两个负尺寸分别限到 1 µm，正式表按纳米存储。
    assert.equal(Number(labels.get("X")?.font_size_mm), 1000);
    assert.equal(Number(labels.get("X")?.text_width_mm), 1000);
    // (-2,-1) 绕封装原点旋转 -90° 到 (21,8)。第一段从右向左走 1.1 mm。
    const strokes = project.rows("graphic_path_segment");
    assert.ok(strokes.some(s => Number(s.x1_mm) === 21000000 && Number(s.y1_mm) === -8000000 &&
      Number(s.x2_mm) === 19900000 && Number(s.y2_mm) === -8000000));
    const silk = projectToGerberFiles(project).files.find(f => f.name === "SilkTop.GTO");
    assert.ok(silk);
    assert.match(silk.data.toString(), /X0*21000000Y-0*8000000D02\*\s*(?:G01)?X0*19900000Y-0*8000000D01\*/);
  });
}

// 旧尺寸线的单位、位置与测量结果在 KiCad 读入后更新，原文字保留旧值。
const dimensions = `(kicad_pcb (version 20171130) (host pcbnew "5")
  (layers (0 F.Cu signal) (31 B.Cu signal) (37 F.SilkS user))
  (setup) (net 0 "")
  (dimension 25.4 (width 0.15) (layer F.SilkS)
    (gr_text "25.400 mm" (at 1 1) (layer F.SilkS) (effects (font (size 1 1) (thickness 0.15))))
    (feature1 (pts (xy 35.4 15) (xy 35.4 9))) (feature2 (pts (xy 10 15) (xy 10 9)))
    (crossbar (pts (xy 10 10) (xy 35.4 10))))
  (dimension 12.7 (width 0.15) (layer F.SilkS)
    (gr_text "12.700 mm" (at 2 2) (layer F.SilkS) (effects (font (size 2 2) (thickness 0.25))))
    (feature1 (pts (xy 15 25) (xy 9 25))) (feature2 (pts (xy 15 37.7) (xy 9 37.7)))
    (crossbar (pts (xy 10 37.7) (xy 10 25)))))`;

for (const mode of ["lite", "v5"]) {
  const cli = process.env.HQPCB_CLI;
  test(`KiCad ${mode} 旧版标注按测量端点重算数值和外侧文字位置`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-dim-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const kicadPath = path.join(dir, "dim.kicad_pcb");
    const hqpcbxPath = path.join(dir, "dim.hqpcbx");
    fs.writeFileSync(kicadPath, dimensions);
    if (mode === "lite") convertKicadForGerber({ kicadPath, hqpcbxPath });
    else execFileSync(cli!, ["convert", kicadPath, hqpcbxPath], { timeout: 60000 });

    const labels = loadProject(hqpcbxPath).rows("graphic_label");
    const actual = labels.map(l => [l.text, Number(l.origin_x_mm), Number(l.origin_y_mm),
      Number(l.rotation_deg || 0)]).sort();
    assert.deepEqual(actual, [
      ["0.5000 in", 7750000, -31350000, 90],
      ["1.0000 in", 22700000, -8850000, 0],
    ]);
  });
}

for (const mode of ["lite", "v5"]) {
  const cli = process.env.HQPCB_CLI;
  test(`KiCad ${mode} 虚线矩形只描边，实线矩形仍保留实心区域`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-dash-fill-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const kicadPath = path.join(dir, "rect.kicad_pcb");
    const hqpcbxPath = path.join(dir, "rect.hqpcbx");
    // 板级顶铜和旋转后的封装丝印分别覆盖两条扫描路径。每层只允许实线矩形成面。
    fs.writeFileSync(kicadPath, `(kicad_pcb (version 20241229) (generator "pcbnew")
      (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (5 "F.SilkS" user))
      (setup) (net 0 "")
      (gr_rect (start 1 1) (end 6 3) (stroke (width 0.1) (type dash_dot))
        (fill yes) (layer "F.Cu"))
      (gr_rect (start 8 1) (end 13 3) (stroke (width 0.1) (type solid))
        (fill yes) (layer "F.Cu"))
      (footprint "Frame" (layer "F.Cu") (at 20 10 -90)
        (property "Reference" "G1" (at 0 0) (layer "F.SilkS") (hide yes))
        (fp_rect (start -2 -1) (end 2 1) (stroke (width 0.1) (type dash))
          (fill yes) (layer "F.SilkS"))
        (fp_rect (start 3 -1) (end 7 1) (stroke (width 0.1) (type default))
          (fill yes) (layer "F.SilkS"))))`);
    if (mode === "lite") convertKicadForGerber({ kicadPath, hqpcbxPath });
    else execFileSync(cli!, ["convert", kicadPath, hqpcbxPath], { timeout: 60000 });
    const project = loadProject(hqpcbxPath);
    // 先查工程表，排除导出端临时隐藏多余实心面的可能。
    assert.equal(project.rows("area_figure").length, 2);
    const files = projectToGerberFiles(project).files;
    // G36 检查每层只剩一个实心面，D02 检查虚线起笔仍在原位。
    // 封装坐标先旋转再翻转 Y，Gerber 坐标以 nm 计，允许省略前导零。
    for (const [name, start] of [["CopperTop.GTL", "X1000000Y-1000000"],
                                 ["SilkTop.GTO", "X21000000Y-8000000"]]) {
      const data = files.find(f => f.name === name)!.data.toString();
      assert.equal(data.match(/G36\*/g)?.length, 1);
      assert.match(data, new RegExp(start.replace("X", "X0*").replace("Y-", "Y-0*") + "D02\\*"));
    }
  });
}

test("KiCad 估算器件体与原始 CrtYd 占位图形分开处理", () => {
  // 模型高度存放在直径字段，仅有层号或图形类型不能证明是三维体。
  const row = { layer_id: "2000", corner_usage: "top", figure_type: "5", geometry_type: "4",
    is_filled: "1", diameter_mm: "875000", usage_raw: "" };
  assert.ok(isKicadModelBody(row));
  assert.ok(isKicadModelBody({ ...row, layer_id: "2001", corner_usage: "bottom" }));
  // 保留有源用途、不同板面、实心铜图形以及未填充的占位线。
  for (const change of [{ usage_raw: "F.CrtYd" }, { corner_usage: "bottom" }, { layer_id: "0" },
    { is_filled: "0" }, { diameter_mm: "0" }, { figure_type: "2" }]) {
    assert.equal(isKicadModelBody({ ...row, ...change }), false);
  }
});

test("KiCad 编辑导入保留丝印圆内交叉网格并与制片几何一致", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-hatch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const kicadPath = path.join(dir, "board.kicad_pcb");
  const hqpcbxPath = path.join(dir, "board.hqpcbx");
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20241229) (generator "pcbnew")
    (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (5 "F.SilkS" user))
    (setup) (net 0 "")
    (gr_circle (center 10 5) (end 12 5) (stroke (width 0.1) (type solid))
      (fill cross_hatch) (layer "F.SilkS")))`);
  const render = () => {
    const project = loadProject(hqpcbxPath);
    // 圆边单独存放。只画边框或误填整个圆都不会生成网格孔。
    assert.ok(project.rows("area_figure_contour").some(row => Number(row.contour_type) === 2));
    return projectToGerberFiles(project).files.find(f => f.name === "SilkTop.GTO")!.data.toString();
  };
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const edit = render();
  convertKicadForGerber({ kicadPath, hqpcbxPath, overwrite: true });
  assert.equal(render(), edit);
});
