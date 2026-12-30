import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import JSZip from "jszip";
import { loadProject } from "../orm";
import { convertKicadToGerber } from "../src/cli/convert";
import { convertKicadPcbToHqpcbx } from "../src/kicad";
import { convertKicadForGerber } from "../src/kicad/convert";
import { createGerbvSession } from "../src/export/gerbvSession";
import { renderGerbvCopperPours } from "../src/export/gerbvCopperPours";
import { createGerbvPadState } from "../src/export/gerbvPadState";
import { renderGerbvPins } from "../src/export/gerbvPins";
import { MASK_LAYER_TOP, projectLooksLikeKicad } from "../src/export/gerbvCommon";
import { detectGerberExportVendor } from "../src/export/gerberExportProfile";
import { projectToGerberFiles } from "../src/export/toGerbv";

test("KiCad Gerber 只按各层实际铜岛出图，不根据铺铜和热连接参数重建", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-gerber-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pcb = path.join(dir, "board.kicad_pcb");
  const hqpcbx = path.join(dir, "board.hqpcbx"), out = path.join(dir, "board.zip");
  // 第一岛通过往返桥描述内孔，第二岛独立。背面只有 BASE，必须保持无铜。
  async function plot(mode: string, gap: number) {
    fs.writeFileSync(pcb, `(kicad_pcb (version 20240108) (generator pcbnew)
      (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup) (net 1 "GND")
      (footprint "Test" (layer "F.Cu") (at 14.5 0.75)
        (pad "1" smd circle (at 0 0) (size 0.3 0.3) (layers "F.Cu") (net 1 "GND")))
      (zone (net 1) (net_name "GND") (layers "F&B.Cu")
        (connect_pads ${mode} (clearance 0.2)) (min_thickness 0.1)
        (fill yes (thermal_gap ${gap}) (thermal_bridge_width 0.2))
        (polygon (pts (xy 10 0) (xy 9 -1) (xy 10 -1) (xy 10.000001 0) (xy 30 0) (xy 30 10) (xy 10 10)))
        (filled_areas_thickness no)
        (filled_polygon (layer "F.Cu") (pts (xy 12 0) (xy 16 0) (xy 16 1)
          (xy 15 1) (xy 15 0.5) (xy 14 0.5) (xy 14 1) (xy 15 1)
          (xy 16 1) (xy 16 2) (xy 12 2)))
        (filled_polygon (layer "F.Cu") (island) (pts (xy 18 1) (xy 19 1) (xy 19 2) (xy 18 2)))))`);
    await convertKicadToGerber({ pcb, hqpcbx, out, overwrite: true, skipHqpcbx: false });
    const p = loadProject(hqpcbx);
    const pours = p.rows("copper_pour");
    assert.equal(pours.length, 2);
    assert.ok(pours.every(r => !r.raw_geom_json && !r.fill_options_json));
    const actual = p.rows("copper_pour_geometry").filter(g => g.geom_role === "ACTUAL");
    assert.equal(actual.length, 1);
    const regions = p.rows("copper_pour_region").filter(r => r.geometry_id === actual[0].id);
    assert.deepEqual(regions.map(r => Number(r.seq_no)), [0, 1]);
    // 两层各七条 BASE 边。1 nm 的差不能被浮点容差解释成提前闭合。
    const segments = p.rows("copper_pour_segment");
    assert.equal(segments.filter(s => Number(s.x1) === 10000001).length, 2);
    assert.equal(segments.length, 2 * 7 + 11 + 4);
    const zip = await JSZip.loadAsync(fs.readFileSync(out));
    const front = await zip.file("board/CopperTop.GTL")!.async("string");
    const back = await zip.file("board/CopperBottom.GBL")?.async("string");
    assert.equal(front.match(/G36\*/g)?.length, 2);
    assert.equal(front.match(/D03\*/g)?.length, 1);
    assert.doesNotMatch(back ?? "", /G36\*/);
    return front;
  }
  // 使用相同填充缓存，改变规则不能改变任一 Gerber 绘制指令。
  assert.equal(await plot("yes", 0.3), await plot("no", 0.6));
  const edit = path.join(dir, "edit.hqpcbx");
  convertKicadPcbToHqpcbx({ kicadPath: pcb, hqpcbxPath: edit });
  assert.ok(loadProject(edit).rows("copper_pour").every(r => JSON.parse(JSON.parse(r.properties_json).fill_options_json).source_kicad));
});

test("有最小阻焊桥宽时，环形开窗保留内孔及孔内独立焊盘", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-mask-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pcb = path.join(dir, "ring.kicad_pcb"), hqpcbx = path.join(dir, "ring.hqpcbx");
  // 锚盘位于圆环上，圆心另有一个与圆环分离的焊盘。二者在阻焊开窗中仍应分离。
  fs.writeFileSync(pcb, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (39 "F.Mask" user))
    (setup (pad_to_mask_clearance 0.05) (solder_mask_min_width 0.1)) (net 0 "")
    (footprint "Ring" (layer "F.Cu") (at 10 10)
      (property "Reference" "J1" (at 0 0) (layer "F.SilkS"))
      (pad "1" smd custom (at 2 0) (size 0.3 0.3) (layers "F.Cu" "F.Mask")
        (options (clearance outline) (anchor circle))
        (primitives (gr_circle (center -2 0) (end 0 0) (width 0.4) (fill no))))
      (pad "2" smd circle (at 0 0) (size 0.5 0.5) (layers "F.Cu" "F.Mask"))))`);
  await convertKicadToGerber({ pcb, hqpcbx, out: path.join(dir, "ring.zip") });
  const project = loadProject(hqpcbx);
  assert.ok(project.rows("pad_geometry").every(g => !g.raw_geom_json));
  const session = createGerbvSession(project);
  const copper = renderGerbvCopperPours(session);
  const pads = createGerbvPadState({ ...session, ...copper });
  renderGerbvPins({ ...session, ...copper, ...pads });
  const merged = () => pads.mergeMaskOpenings(pads.maskOpenings.get(MASK_LAYER_TOP)!);
  assert.deepEqual(merged().map(p => p.holes.length).sort(), [0, 1]);
  // 另加一个空心描边和一个笔宽等于直径的圆点。只应多出一个孔。
  pads.pushMaskStrokeCircle(MASK_LAYER_TOP, 20000000, -10000000, 3, 0.4);
  pads.pushMaskStrokeCircle(MASK_LAYER_TOP, 30000000, -10000000, 1, 1);
  assert.deepEqual(merged().map(p => p.holes.length).sort(), [0, 0, 1, 1]);
});

// 配置 HQPCB_CLI 时，对两个导入器执行相同的落库断言，默认无需安装原生程序。
for (const mode of ["lite", "v5"]) {
  const cli = process.env.HQPCB_CLI;
  test(`KiCad ${mode} 多边形弧边、独立弧形笔画和奇数宽度按源类型成面`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-pad-arc-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pcb = path.join(dir, "arc.kicad_pcb"), out = path.join(dir, "arc.hqpcbx");
    fs.writeFileSync(pcb, `(kicad_pcb (version 20241229) (generator pcbnew)
      (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup) (net 0 "")
      (footprint "Arc" (layer "F.Cu") (at 10 10)
        (property "Reference" "J2" (at 0 0) (layer "F.SilkS"))
        (pad "1" smd custom (at 0 0) (size 0.2 0.2) (layers "F.Cu")
          (options (clearance outline) (anchor circle))
          (primitives (gr_poly (pts (arc (start 0 -1) (mid 1 0) (end 0 1))
            (xy -0.2 1) (xy -0.2 -1)) (width 0) (fill yes))))
        (pad "2" smd custom (at 3 0) (size 0.1 0.1) (layers "F.Cu")
          (options (clearance outline) (anchor circle))
          (primitives (gr_arc (start 0 0) (mid 1 1) (end 2 0) (width 0.2))))
        (pad "4" smd custom (at 9 0) (size 0.04 0.04) (layers "F.Cu")
          (options (clearance outline) (anchor circle))
          (primitives (gr_arc (start 0 0) (mid 1 0.500001) (end 2 1) (width 0.199999))))
        (pad "5" smd custom (at 12 0) (size 0.06 0.06) (layers "F.Cu")
          (options (clearance outline) (anchor circle))
          (primitives (gr_line (start 0 0) (end 2 1) (width 0.2))))
        (pad "3" smd custom (at 6 0) (size 0.3 0.3) (layers "F.Cu")
          (options (clearance outline) (anchor rect))
          (primitives (gr_poly (pts (xy -1 -1) (xy 1 -1) (xy 1 1) (xy -1 1))
            (width 0.200001) (fill yes))))))`);
    if (mode === "v5") execFileSync(cli!, ["convert", pcb, out], { stdio: "inherit", timeout: 60000 });
    else convertKicadForGerber({ kicadPath: pcb, hqpcbxPath: out });
    const p = loadProject(out);
    const edges = (width: number) => {
      const geom = p.rows("pad_geometry").find(g => g.layer_scope === "Begin" && Number(g.width_mm) === width);
      assert.ok(geom && !geom.raw_geom_json);
      const contours = p.rows("pad_geometry_contour").filter(c => c.pad_geometry_id === geom.id);
      assert.equal(contours.length, 1);
      const rows = p.rows("pad_geometry_contour_segment").filter(e => e.contour_id === contours[0].id);
      rows.sort((a, b) => Number(a.seq_no) - Number(b.seq_no));
      rows.forEach((edge, i) => {
        const next = rows[(i + 1) % rows.length];
        assert.deepEqual([+edge.x2, +edge.y2], [+next.x1, +next.y1]);
      });
      return rows.map(e => [+e.x1, +e.y1]);
    };
    // 1 mm 半圆，弧链误差为 1000 nm。35 个半步采样点加两个端点和两个直角点。
    const arc = edges(200000);
    assert.equal(arc.length, 39);
    assert.ok(arc.some(([x, y]) => x === 1000504 && y === 0));
    assert.ok(arc.some(([x, y]) => x === 0 && y === 1000000));
    // 带宽弧在两端各有一个半圆端帽，内外缘按不同半径生成。
    const stroke = edges(100000);
    assert.equal(stroke.length, 46);
    assert.equal(Math.min(...stroke.map(p => p[0])), -100000);
    assert.equal(Math.max(...stroke.map(p => p[0])), 2100000);
    // 中点到斜弦的平方距离为 0.8 nm²，舍入后补 1 nm 笔宽。
    assert.ok(edges(40000).length > 0);
    assert.deepEqual(edges(40000), edges(60000));
    // 200001 nm 笔宽的整数半宽为 100000 nm。
    const poly = edges(300000);
    assert.equal(Math.max(...poly.map(p => Math.abs(p[0]))), 1100000);
  });

  test(`KiCad ${mode} 实心矩形边保留圆帽，偏心圆按整数半径与锚盘合并`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-pad-face-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pcb = path.join(dir, "face.kicad_pcb"), out = path.join(dir, "face.hqpcbx");
    fs.writeFileSync(pcb, `(kicad_pcb (version 20241229) (generator pcbnew)
      (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup) (net 0 "")
      (footprint "Face" (layer "F.Cu") (at 4 6)
        (property "Reference" "U1" (at 0 0) (layer "F.SilkS"))
        (pad "1" smd custom (at 0 0) (size 0.2 0.2) (layers "F.Cu")
          (options (clearance outline) (anchor rect))
          (primitives (gr_rect (start 1 -2) (end -1 2) (width 0.300001) (fill yes))))
        (pad "2" smd custom (at 4 0) (size 0.1 0.1) (layers "F.Cu")
          (options (clearance outline) (anchor circle))
          (primitives (gr_circle (center 0.2 0) (end 0.44 0.32) (width 0.200001) (fill yes))))))`);
    if (mode === "v5") execFileSync(cli!, ["convert", pcb, out], { stdio: "inherit", timeout: 60000 });
    else convertKicadForGerber({ kicadPath: pcb, hqpcbxPath: out });
    const p = loadProject(out);
    const points = (width: number) => {
      const g = p.rows("pad_geometry").find(r => r.layer_scope === "Begin" && +r.width_mm === width);
      assert.ok(g && !g.raw_geom_json);
      const rings = p.rows("pad_geometry_contour").filter(c => c.pad_geometry_id === g.id);
      assert.equal(rings.length, 1);
      return p.rows("pad_geometry_contour_segment").filter(e => e.contour_id === rings[0].id)
        .map(e => [+e.x1, +e.y1]);
    };
    const rect = points(200000);
    assert.equal(rect.length, 24);
    assert.ok(rect.some(([x, y]) => x === 1150000 && y === 2000000));
    assert.ok(rect.some(([x, y]) => x === 1147118 && y === 2029264));
    assert.ok(!rect.some(([x, y]) => x === 1150000 && y === 2150000));
    // 3:4:5 的半径向量加半笔宽，半径为 500000 nm。第一点位于半步角 7.5°。
    const disk = points(100000);
    assert.equal(disk.length, 24);
    assert.ok(disk.some(([x, y]) => x === 695722 && y === 65263));
    assert.equal(Math.min(...disk.map(([x]) => x)), -295722);
  });

  test(`KiCad ${mode} 旧式正负扫角和直线围成的焊盘保留内孔`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-pad-loop-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pcb = path.join(dir, "loop.kicad_pcb"), out = path.join(dir, "loop.hqpcbx");
    fs.writeFileSync(pcb, `(kicad_pcb (version 20210228) (generator pcbnew)
      (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup) (net 0 "")
      (footprint "Loop" (layer "F.Cu") (at 10 10)
        (property "Reference" "J1" (at 0 0) (layer "F.SilkS"))
        (pad "1" smd custom (at 0 0) (size 0.1 0.1) (layers "F.Cu")
          (options (clearance outline) (anchor circle))
          (primitives
            (gr_line (start -2 0) (end 2 0) (width 0.4))
            (gr_arc (start 2 1) (end 2 0) (angle 180) (width 0.4))
            (gr_line (start 2 2) (end -2 2) (width 0.4))
            (gr_arc (start -2 1) (end -2 0) (angle -180) (width 0.4))))))`);
    if (mode === "v5") execFileSync(cli!, ["convert", pcb, out], { stdio: "inherit", timeout: 60000 });
    else convertKicadForGerber({ kicadPath: pcb, hqpcbxPath: out });
    const p = loadProject(out);
    const geom = p.rows("pad_geometry").find(g => g.layer_scope === "Begin");
    assert.ok(geom && !geom.raw_geom_json);
    const rings = p.rows("pad_geometry_contour").filter(c => c.pad_geometry_id === geom.id);
    assert.equal(rings.length, 1);
    const edges = p.rows("pad_geometry_contour_segment").filter(e => e.contour_id === rings[0].id);
    const bridges = edges.filter(e => edges.some(b => b !== e && e.x1 === b.x2 && e.y1 === b.y2
      && e.x2 === b.x1 && e.y2 === b.y1));
    assert.equal(bridges.length, 2);
    assert.equal(bridges[0].y1, bridges[0].y2);
    // 垂直穿过锚点的截线只穿过上下两条笔画，中间必须空出 1.6 mm。
    const levels = edges.filter(e => +e.y1 === +e.y2 && Math.min(+e.x1, +e.x2) < 0
      && Math.max(+e.x1, +e.x2) > 0).map(e => Math.abs(+e.y1)).sort((a, b) => a - b);
    assert.deepEqual(levels, [200000, 200000, 1800000, 2200000]);
  });

  test(`KiCad ${mode} 共边的实心原语与矩形锚盘精确成面`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-pad-face-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pcb = path.join(dir, "face.kicad_pcb"), out = path.join(dir, "face.hqpcbx");
    fs.writeFileSync(pcb, `(kicad_pcb (version 20241229) (generator pcbnew)
      (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup) (net 0 "")
      (footprint "Tab" (layer "F.Cu") (at 10 10)
        (property "Reference" "J1" (at 0 0) (layer "F.SilkS"))
        (pad "1" smd custom (at 0 0) (size 0.22 0.25) (layers "F.Cu")
          (options (clearance outline) (anchor rect))
          (primitives (gr_poly (pts (xy 0.11 0.125) (xy 0.11 -0.125) (xy 0.36 -0.125))
            (width 0) (fill yes))))
        (pad "2" smd custom (at 2 0) (size 0.220001 0.250001) (layers "F.Cu")
          (options (clearance outline) (anchor rect))
          (primitives (gr_poly (pts (xy 0 0) (xy 0.01 0) (xy 0 0.01))
            (width 0) (fill yes))))))`);
    if (mode === "v5") execFileSync(cli!, ["convert", pcb, out], { stdio: "inherit", timeout: 60000 });
    else convertKicadForGerber({ kicadPath: pcb, hqpcbxPath: out });
    const p = loadProject(out);
    const top = p.rows("pad_geometry").filter(g => g.layer_scope === "Begin");
    const copper = top.find(g => Number(g.width_mm) === 220000);
    assert.ok(copper && !copper.raw_geom_json);
    const ring = p.rows("pad_geometry_contour").find(c => c.pad_geometry_id === copper.id);
    assert.ok(ring);
    const edges = p.rows("pad_geometry_contour_segment").filter(s => s.contour_id === ring.id);
    const area2 = edges.reduce((sum, e) => sum + Number(e.x1) * Number(e.y2) - Number(e.y1) * Number(e.x2), 0);
    assert.equal(edges.length, 4);
    // 套用鞋带公式，锚盘和三角形仅有共边，面积直接相加。
    assert.equal(Math.abs(area2), (2 * 220000 + 250000) * 250000);
    assert.equal(Math.max(...edges.map(e => Number(e.x1))), 360000);
    // 完全内含的原语不能放大锚盘。奇数纳米的余量保留在正轴一侧，Y 轴随后翻转。
    const odd = top.find(g => Number(g.width_mm) === 220001);
    assert.ok(odd && !odd.raw_geom_json);
    const outline = p.rows("pad_geometry_contour").find(c => c.pad_geometry_id === odd.id);
    assert.ok(outline);
    const vertices = p.rows("pad_geometry_contour_segment").filter(s => s.contour_id === outline.id);
    const xs = vertices.map(v => Number(v.x1)), ys = vertices.map(v => Number(v.y1));
    assert.deepEqual([Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)],
      [-110000, 110001, -125001, 125000]);
  });

  test(`KiCad ${mode} 已成面的圆弧铜区保留原生弧和直线`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-zone-arc-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pcb = path.join(dir, "arc.kicad_pcb"), out = path.join(dir, "arc.hqpcbx");
    fs.writeFileSync(pcb, `(kicad_pcb (version 20241229) (generator pcbnew)
      (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup) (net 1 "GND")
      (zone (net 1) (net_name "GND") (layer "F.Cu")
        (min_thickness 0.1) (filled_areas_thickness no)
        (polygon (pts (arc (start 8 6) (mid 10 4) (end 8 2))
                      (xy 2 2) (xy 2 6)))))`);
    if (mode === "v5") execFileSync(cli!, ["convert", pcb, out], { stdio: "inherit", timeout: 60000 });
    else convertKicadForGerber({ kicadPath: pcb, hqpcbxPath: out });
    const p = loadProject(out);
    const segments = p.rows("copper_pour_segment");
    assert.equal(segments.length, 4);
    const arcs = segments.filter(s => Number(s.segment_type) === 2);
    assert.equal(arcs.length, 1);
    const a = arcs[0];
    assert.deepEqual([a.cx, a.cy, a.radius].map(Number), [8000000, -4000000, 2000000]);
    assert.deepEqual([a.x1, a.y1, a.x2, a.y2].map(Number), [8000000, -6000000, 8000000, -2000000]);
  });

  test(`KiCad ${mode} 中途重访起点的两个区域共用一条铜区记录`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-zone-walk-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pcb = path.join(dir, "walk.kicad_pcb"), out = path.join(dir, "walk.hqpcbx");
    fs.writeFileSync(pcb, `(kicad_pcb (version 20241229) (generator pcbnew)
      (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup) (net 1 "GND")
      (zone (net 1) (net_name "GND") (layer "F.Cu")
        (min_thickness 0.1) (filled_areas_thickness no)
        (polygon (pts (xy 5 5) (xy 8 5) (xy 8 8) (xy 5 8)
                      (xy 5 5) (xy 2 5) (xy 2 2) (xy 5 2)))
        (filled_polygon (layer "F.Cu") (pts (xy 6 6) (xy 7 6) (xy 7 7) (xy 6 7)))
        (filled_polygon (layer "F.Cu") (island) (pts (xy 3 3) (xy 4 3) (xy 4 4) (xy 3 4)))))`);
    if (mode === "v5") execFileSync(cli!, ["convert", pcb, out], { stdio: "inherit", timeout: 60000 });
    else convertKicadForGerber({ kicadPath: pcb, hqpcbxPath: out });
    const p = loadProject(out);
    const pours = p.rows("copper_pour");
    assert.equal(pours.length, 1);
    assert.ok(!pours[0].raw_geom_json && !pours[0].fill_options_json);
    const geometries = p.rows("copper_pour_geometry");
    assert.equal(geometries.length, 2);
    // 用每个岛的顶点集合核对归属，不依赖成面后的起点、绕向或岛序。
    const vertices = (role: string) => {
      const geom = geometries.find(g => g.geom_role === role && g.pour_id === pours[0].id);
      assert.ok(geom);
      return p.rows("copper_pour_region").filter(r => r.geometry_id === geom.id).map(r => {
        const rings = p.rows("copper_pour_contour").filter(c => c.region_id === r.id);
        assert.equal(rings.length, 1);
        return p.rows("copper_pour_segment").filter(s => s.contour_id === rings[0].id)
          .map(s => [Number(s.x1) / 1e6, -Number(s.y1) / 1e6]).sort();
      }).sort();
    };
    const square = (a: number, b: number) => [[a, a], [a, b], [b, a], [b, b]];
    assert.deepEqual(vertices("BASE"), [square(2, 5), square(5, 8)]);
    assert.deepEqual(vertices("ACTUAL"), [square(3, 4), square(6, 7)]);
  });

  test(`KiCad ${mode} 逐岛去掉连续重复点，保留 1 nm 短边和往返桥`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-zone-points-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pcb = path.join(dir, "zone.kicad_pcb"), out = path.join(dir, "zone.hqpcbx");
    fs.writeFileSync(pcb, `(kicad_pcb (version 20241229) (generator pcbnew)
      (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup) (net 1 "GND")
      (zone (net 1) (net_name "GND") (layer "F.Cu")
        (min_thickness 0.1) (filled_areas_thickness no)
        (polygon (pts (xy 0 0) (xy 10 0) (xy 10 0) (xy 10 10) (xy 0 10)))
        (filled_polygon (layer "F.Cu") (pts (xy 1 1) (xy 1 1) (xy 1.000001 1)
          (xy 5 1) (xy 5 3) (xy 5 3) (xy 5 3) (xy 4 3) (xy 4 2) (xy 3 2)
          (xy 3 3) (xy 4 3) (xy 5 3) (xy 5 5) (xy 1 5) (xy 1 1) (xy 1 1)))
        (filled_polygon (layer "F.Cu") (island) (pts (xy 6 1) (xy 7 1) (xy 7 2) (xy 6 2)))))`);
    if (mode === "v5") execFileSync(cli!, ["convert", pcb, out], { stdio: "inherit", timeout: 60000 });
    else convertKicadForGerber({ kicadPath: pcb, hqpcbxPath: out });
    const project = loadProject(out);
    const pours = project.rows("copper_pour");
    assert.equal(pours.length, 1);
    assert.ok(!pours[0].raw_geom_json && !pours[0].fill_options_json);
    const actual = project.rows("copper_pour_geometry").filter(g => g.geom_role === "ACTUAL");
    assert.equal(actual.length, 1);
    const regions = project.rows("copper_pour_region").filter(r => r.geometry_id === actual[0].id);
    assert.equal(regions.length, 2);
    const segments = project.rows("copper_pour_segment");
    // 第一岛十二段，桥的一对端点各经过两次。显式闭合只保留一条闭合边。
    assert.equal(segments.length, 4 + 12 + 4);
    assert.ok(segments.every(s => s.x1 !== s.x2 || s.y1 !== s.y2));
    assert.equal(segments.filter(s => Number(s.x1) === 1000001).length, 1);
    assert.equal(segments.filter(s => Number(s.x1) === 5000000 && Number(s.y1) === -3000000).length, 2);
  });

  test(`KiCad ${mode} 锚盘内缩至零时仍按有效轮廓计算阻焊尺寸`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-anchor-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pcb = path.join(dir, "anchor.kicad_pcb"), out = path.join(dir, "anchor.hqpcbx");
    fs.writeFileSync(pcb, `(kicad_pcb (version 20240108) (generator pcbnew)
      (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (39 "F.Mask" user))
      (setup) (net 0 "")
      (footprint "Anchor" (layer "F.Cu") (at 10 10)
        (property "Reference" "J1" (at 0 0) (layer "F.SilkS"))
        (pad "1" smd custom (at 0 0) (size 0.02 0.02) (layers "F.Cu" "F.Mask")
          (solder_mask_margin -0.08) (options (clearance outline) (anchor circle))
          (primitives (gr_poly (pts (xy -0.3 -0.2) (xy 0.3 -0.2) (xy 0.3 0.2)
            (xy -0.3 0.2)) (width 0) (fill yes))))))`);
    if (mode === "v5") execFileSync(cli!, ["convert", pcb, out], { stdio: "inherit", timeout: 60000 });
    else convertKicadForGerber({ kicadPath: pcb, hqpcbxPath: out });
    const p = loadProject(out);
    const mask = p.rows("pad_geometry").find(g => g.layer_scope === "Solder_Top");
    assert.ok(mask && !mask.raw_geom_json);
    const ring = p.rows("pad_geometry_contour").find(c => c.pad_geometry_id === mask.id);
    assert.ok(ring);
    const edges = p.rows("pad_geometry_contour_segment").filter(s => s.contour_id === ring.id);
    const span = (values: number[]) => Math.max(...values) - Math.min(...values);
    // 负余量限制为锚盘短边的一半，矩形两侧各内缩 10000 DBU。
    assert.deepEqual([span(edges.map(e => Number(e.x1))), span(edges.map(e => Number(e.y1)))],
      [580000, 380000]);
    assert.deepEqual([Number(mask.width_mm), Number(mask.height_mm)], [580000, 380000]);
  });
}

// 版本 1 的 QR 码共 21 格。阴文三个定位器各有 5×5 的岛和同心 3×3 的孔。
// 直接核对转换后的轮廓归属，避免仅凭外框、总面积或 G36 数量判断。
for (const mode of ["lite", "v5"]) {
  const cli = process.env.HQPCB_CLI;
  test(`KiCad ${mode} 阴文定位器的孔内岛保留直接孔`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-nested-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pcb = path.join(dir, "nested.kicad_pcb"), out = path.join(dir, "nested.hqpcbx");
    fs.writeFileSync(pcb, `(kicad_pcb (version 20260206) (generator pcbnew)
      (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user))
      (setup) (net 0 "")
      (barcode (at 20.5 20.5 0) (layer "F.SilkS") (size 21 21)
        (text "A") (type qr) (ecc_level M) (hide yes) (knockout yes) (margins 1 1)))`);
    if (mode === "v5") execFileSync(cli!, ["convert", pcb, out], { timeout: 60000 });
    else convertKicadForGerber({ kicadPath: pcb, hqpcbxPath: out });
    const p = loadProject(out);
    assert.ok(p.rows("area_figure").every(a => !a.raw_geom_json));
    const rings = p.rows("area_figure_contour").map(c => {
      const edges = p.rows("area_figure_segment").filter(e => e.contour_id === c.id);
      const x = edges.map(e => Number(e.x1) / 1e6);
      const y = edges.map(e => -Number(e.y1) / 1e6);
      return { owner: c.area_figure_id, kind: Number(c.contour_type),
        box: [Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y)] };
    });
    for (const [x, y] of [[11, 11], [25, 11], [11, 25]]) {
      const outer = rings.find(r => r.kind === 1 && r.box.join() === [x, y, x+5, y+5].join());
      assert.ok(outer);
      const holes = rings.filter(r => r.owner === outer.owner && r.kind === 2);
      assert.deepEqual(holes.map(r => r.box), [[x+1, y+1, x+4, y+4]]);
    }
  });
}

// 同一源 polygon 可以有多个填充岛，也可以完全没有 ACTUAL。
// 设计边界与自动泪滴身份均不能由缓存反推。
for (const mode of ["lite", "v5"]) {
  const cli = process.env.HQPCB_CLI;
  test(`KiCad ${mode} 泪滴由明确类型标识，多岛共享 ACTUAL 并保留源 BASE`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-drop-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pcb = path.join(dir, "drop.kicad_pcb"), out = path.join(dir, "drop.hqpcbx");
    fs.writeFileSync(pcb, `(kicad_pcb (version 20240108) (generator pcbnew)
      (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup) (net 1 "GND")
      (zone (net 1) (layer "F.Cu") (attr (teardrop (type padvia)))
        (polygon (pts (xy 1 1) (xy 4 1) (xy 4.000001 1.000001) (xy 9 1) (xy 9 9) (xy 1 9)))
        (filled_polygon (layer "F.Cu") (pts (xy 2 2) (xy 3 2) (xy 2 3)))
        (filled_polygon (layer "F.Cu") (pts (xy 7 7) (xy 8 7) (xy 7 8))))
      (zone (net 1) (layer "B.Cu") (attr (teardrop (type track_end)))
        (polygon (pts (xy 1 1) (xy 9 9) (xy 1 9) (xy 9 1))))
      (zone (net 1) (layer "F.Cu") (name "teardrop") (priority 30002)
        (polygon (pts (xy 11 1) (xy 12 1) (xy 11 2)))))`);
    if (mode === "v5") execFileSync(cli!, ["convert", pcb, out], { timeout: 60000 });
    else convertKicadForGerber({ kicadPath: pcb, hqpcbxPath: out });
    const p = loadProject(out);
    const pours = p.rows("copper_pour");
    assert.equal(pours.length, 3);
    assert.ok(pours.every(r => !r.raw_geom_json && !r.fill_options_json));
    const drops = pours.filter(r => Number(r.is_teardrop) === 1);
    assert.equal(drops.length, 2);
    const geoms = p.rows("copper_pour_geometry");
    // V5 允许空槽，Lite 省略空槽。两路未填充层都不能有实际区域或铜墨。
    const regions = p.rows("copper_pour_region");
    const slots = geoms.filter(g => g.geom_role === "ACTUAL");
    const actual = slots.filter(g => regions.some(r => r.geometry_id === g.id));
    assert.equal(actual.length, 1);
    assert.equal(Number(actual[0].fill_state), 2);
    assert.ok(slots.every(g => g === actual[0] || !Number(g.fill_state)));
    const filled = drops.find(r => r.id === actual[0].pour_id);
    assert.ok(filled);
    const bases = geoms.filter(g => g.geom_role === "BASE" && g.pour_id === filled.id);
    assert.equal(bases.length, 1);
    const design = regions.filter(r => r.geometry_id === bases[0].id);
    assert.equal(design.length, 1);
    assert.equal(regions.filter(r => r.geometry_id === actual[0].id).length, 2);
    const ring = p.rows("copper_pour_contour").find(c => c.region_id === design[0].id);
    assert.ok(ring);
    const edges = p.rows("copper_pour_segment").filter(s => s.contour_id === ring.id);
    // 两个不同的整数点落在宿主的短边吸附范围内，制造导入应保留精确坐标。
    assert.deepEqual(edges.map(s => Number(s.x1)).sort(), [1000000, 1000000, 4000000, 4000001, 9000000, 9000000]);
    assert.ok(edges.some(s => Number(s.x1) === 4000001 && Number(s.y1) === -1000001));
    // track_end 自交边界成两个三角形。没有实际填充时两个都不应出图。
    const empty = drops.find(r => r.id !== filled.id)!;
    const bow = geoms.find(g => g.geom_role === "BASE" && g.pour_id === empty.id)!;
    assert.equal(regions.filter(r => r.geometry_id === bow.id).length, 2);
    const segments = p.rows("copper_pour_segment");
    assert.equal(segments.length, 6 + 6 + 3 + 6);
    assert.equal(segments.filter(s => Number(s.x1) === 5000000 && Number(s.y1) === -5000000).length, 2);
    const files = projectToGerberFiles(p).files;
    const top = files.find(f => f.name === "CopperTop.GTL")!;
    assert.equal(top.data.toString().match(/G36\*/g)?.length, 2);
    assert.ok(!files.some(f => f.name === "CopperBottom.GBL"));
    // 名称和其他厂商的命名习惯不能覆盖板级绘图设置。
    assert.equal(projectLooksLikeKicad(p), true);
    assert.equal(detectGerberExportVendor(p), "kicad");
  });
}

test("KiCad 来源只认正式标记，图元名称与文字不参与自动识别", () => {
  const tables: Record<string, Record<string, string>[]> = {
    graphic_label: [{ text: "kicad_project" }],
    area_figure: [{ figure_name: "kicad_logo" }],
    layer_stack_template: [{ template_key: "not_kicad_import" }],
    padstack_def: [{ padstack_name: "ad_PAD" }],
  };
  const p = { rows: (name: string) => tables[name] ?? [] } as unknown as ReturnType<typeof loadProject>;
  assert.equal(projectLooksLikeKicad(p), false);
  assert.equal(detectGerberExportVendor(p), "altium");
  tables.global = [{ key: "kicad.plot.useauxorigin", value: "0" }];
  assert.equal(projectLooksLikeKicad(p), true);
  assert.equal(detectGerberExportVendor(p), "kicad");
});

for (const mode of ["lite", "v5"]) {
  const cli = process.env.HQPCB_CLI;
  test(`KiCad ${mode} 标注箭头沿测量方向旋转，inward 增加尾线`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-dim-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pcb = path.join(dir, "dim.kicad_pcb"), out = path.join(dir, "dim.hqpcbx");
    fs.writeFileSync(pcb, `(kicad_pcb (version 20241229) (generator pcbnew)
      (layers (0 "F.Cu" signal) (2 "B.Cu" signal)) (setup) (net 1 "GND")
      (segment (start 1 1) (end 3 1) (width 0.2) (layer "F.Cu") (net 1))
      (dimension (type aligned) (layer "B.Cu")
        (pts (xy 10 10) (xy 10 20)) (height -2)
        (style (thickness 0.2) (arrow_length 1.27) (arrow_direction outward)
          (extension_height 0.5) (extension_offset 0.5)))
      (dimension (type orthogonal) (layer "B.Cu")
        (pts (xy 30 10) (xy 30 20)) (height -2) (orientation 1)
        (style (thickness 0.2) (arrow_length 1.27) (arrow_direction inward)
          (extension_height 0.5) (extension_offset 0.5))))`);
    if (mode === "v5") execFileSync(cli!, ["convert", pcb, out], { timeout: 60000 });
    else convertKicadForGerber({ kicadPath: pcb, hqpcbxPath: out });
    const edges = loadProject(out).rows("graphic_path_segment");
    // 首端的两翼应朝向第二个端点，不能在转入板坐标时反向两次。
    const wings = edges.filter(e => Number(e.x1_mm) === 12000000 && Number(e.y1_mm) === -10000000
      && Number(e.x2_mm) !== 12000000);
    assert.deepEqual(wings.map(e => Number(e.x2_mm)).sort(), [11413579, 12586421]);
    assert.ok(wings.every(e => Number(e.y2_mm) === -11126504));
    const tails = edges.filter(e => Number(e.x1_mm) === Number(e.x2_mm)
      && Math.abs(Number(e.y1_mm) - Number(e.y2_mm)) === 2540000);
    assert.deepEqual(tails.map(e => Number(e.y2_mm)).sort((a, b) => a - b), [-22540000, -7460000]);
  });
}

for (const mode of ["lite", "v5"]) {
  const cli = process.env.HQPCB_CLI;
  test(`KiCad ${mode} 共点孔独立闭合，重叠孔取并集，边界外的孔不生铜`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-holes-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pcb = path.join(dir, "holes.kicad_pcb"), out = path.join(dir, "holes.hqpcbx");
    fs.writeFileSync(pcb, `(kicad_pcb (version 20241229) (generator pcbnew)
      (layers (0 "F.Cu" signal) (2 "B.Cu" signal)) (setup) (net 1 "GND")
      (zone (net 1) (layer "F.Cu")
        (polygon (pts (xy 0 0) (xy 20 0) (xy 20 20) (xy 0 20)))
        (polygon (pts (xy 1 1) (xy 4 1) (xy 4 4) (xy 6 4) (xy 6 6) (xy 4 6) (xy 4 4) (xy 1 4)))
        (polygon (pts (xy 8 8) (xy 11 8) (xy 11 11) (xy 8 11)))
        (polygon (pts (xy 9 9) (xy 12 9) (xy 12 12) (xy 9 12)))
        (polygon (pts (xy 25 0) (xy 26 0) (xy 26 1) (xy 25 1)))
        (filled_polygon (layer "F.Cu") (pts (xy 15 15) (xy 16 15) (xy 16 16)))))`);
    if (mode === "v5") execFileSync(cli!, ["convert", pcb, out], { timeout: 60000 });
    else convertKicadForGerber({ kicadPath: pcb, hqpcbxPath: out });
    const doc = loadProject(out);
    const base = doc.rows("copper_pour_geometry").find(g => g.geom_role === "BASE");
    assert.ok(base);
    const regions = doc.rows("copper_pour_region").filter(r => r.geometry_id === base.id);
    assert.equal(regions.length, 1);
    const holes = doc.rows("copper_pour_contour").filter(c =>
      c.region_id === regions[0].id && Number(c.contour_type) === 2);
    const edges = doc.rows("copper_pour_segment");
    assert.deepEqual(holes.map(h => edges.filter(e => e.contour_id === h.id).length).sort(), [4, 4, 8]);
    const file = projectToGerberFiles(doc).files.find(f => f.name === "CopperTop.GTL")!;
    assert.equal(file.data.toString().match(/G36\*/g)?.length, 1);
  });
}

for (const mode of ["lite", "v5"]) {
  const cli = process.env.HQPCB_CLI;
  test(`KiCad ${mode} 旋转长圆宏保留整数半轴和有向端点`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-oval-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pcb = path.join(dir, "oval.kicad_pcb"), out = path.join(dir, "oval.hqpcbx");
    // 横长盘含奇数纳米差。竖长盘分别覆盖加 90° 后跨越 180° 和 360° 的情形。
    fs.writeFileSync(pcb, `(kicad_pcb (version 20240108) (generator pcbnew)
      (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (39 "F.Mask" user)) (setup) (net 1 "GND")
      (footprint "Oval" (layer "F.Cu") (at 10 10)
        (pad "1" smd oval (at 0 0 -10) (size 2.500001 2) (layers "F.Cu" "F.Mask") (net 1 "GND"))
        (pad "2" smd oval (at 4 0 150) (size 1.7 2.5) (layers "F.Cu" "F.Mask"))
        (pad "3" smd oval (at 8 0 -30) (size 1.7 2.5) (layers "F.Cu" "F.Mask"))
        (pad "4" smd oval (at 12 0 30) (size 2.500001 2) (layers "F.Cu" "F.Mask"))))`);
    if (mode === "v5") execFileSync(cli!, ["convert", pcb, out], { timeout: 60000 });
    else convertKicadForGerber({ kicadPath: pcb, hqpcbxPath: out });
    const files = projectToGerberFiles(loadProject(out)).files;
    for (const name of ["CopperTop.GTL", "Soldermask_Top.GBR"]) {
      const gerber = files.find(f => f.name === name)!.data.toString();
      // 两种竖长盘的端点集合相同，宏的起点相反，不能通过无向去重丢失。
      // 250000 nm × cos(30°) 取整为 216506；若半纳米留到旋转后才舍入则误得 216507。
      assert.ok(gerber.includes("HorizOval,2.000000X0.216506X0.125000X-0.216506X-0.125000X0"));
      assert.ok(gerber.includes("HorizOval,2.000000X0.246202X-0.043412X-0.246202X0.043412X0"));
      assert.ok(gerber.includes("HorizOval,1.700000X0.200000X0.346410X-0.200000X-0.346410X0"));
      assert.ok(gerber.includes("HorizOval,1.700000X-0.200000X-0.346410X0.200000X0.346410X0"));
    }
  });
}

for (const mode of ["lite", "v5"]) {
  const cli = process.env.HQPCB_CLI;
  test(`KiCad ${mode} 共点反向子环归属 BASE 的孔，热桥不参与拆环`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-contact-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pcb = path.join(dir, "zone.kicad_pcb"), out = path.join(dir, "zone.hqpcbx");
    // 外环凹角与菱形孔共用 (5,8)，源边界在该点进入孔再返回。
    fs.writeFileSync(pcb, `(kicad_pcb (version 20240108) (generator pcbnew)
      (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup) (net 1 "GND")
      (zone (net 1) (layer "F.Cu") (connect_pads yes (clearance 0))
        (polygon (pts (xy 0 0) (xy 10 0) (xy 10 10) (xy 5 8)
          (xy 7 6) (xy 5 4) (xy 3 6) (xy 5 8) (xy 0 10)))
        (filled_polygon (layer "F.Cu") (pts (xy 1 1) (xy 9 1) (xy 9 3)
          (xy 5 3) (xy 5 2.5) (xy 6 2) (xy 4 2) (xy 5 2.5) (xy 5 3) (xy 1 3)))))`);
    if (mode === "v5") execFileSync(cli!, ["convert", pcb, out], { timeout: 60000 });
    else convertKicadForGerber({ kicadPath: pcb, hqpcbxPath: out });
    const doc = loadProject(out);
    const loops = (role: string) => {
      const geom = doc.rows("copper_pour_geometry").find(row => row.geom_role === role);
      assert.ok(geom);
      const regions = doc.rows("copper_pour_region").filter(row => row.geometry_id === geom.id);
      assert.equal(regions.length, 1);
      return doc.rows("copper_pour_contour").filter(c => c.region_id === regions[0].id)
        .map(c => [Number(c.contour_type), doc.rows("copper_pour_segment").filter(s => s.contour_id === c.id).length])
        .sort((a, b) => a[0] - b[0]);
    };
    assert.deepEqual(loops("BASE"), [[1, 5], [2, 4]]);
    assert.deepEqual(loops("ACTUAL"), [[1, 10]]);
  });
}

for (const mode of ["lite", "v5"]) {
  const cli = process.env.HQPCB_CLI;
  test(`KiCad ${mode} 正余量按弦高外扩，阻焊最小桥宽不作用于锡膏`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-openings-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    for (const minWidth of [0, 0.03]) {
      const pcb = path.join(dir, minWidth + ".kicad_pcb");
      const out = path.join(dir, minWidth + ".hqpcbx");
      fs.writeFileSync(pcb, `(kicad_pcb (version 20240108) (generator pcbnew)
        (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (35 "F.Paste" user)
          (38 "B.Mask" user) (39 "F.Mask" user))
        (setup (solder_mask_min_width ${minWidth})) (net 0 "") (net 1 "GND")
        (footprint "Openings" (layer "F.Cu") (at 10 10)
          (property "Reference" "J1" (at 0 0) (layer "F.SilkS"))
          (pad "1" thru_hole roundrect (at 0 0) (size 1.3208 1.3208)
            (drill 0.8128) (layers "*.Cu" "*.Mask") (roundrect_rratio 0.25)
            (chamfer_ratio 0.2928932188) (chamfer top_left top_right bottom_left bottom_right)
            (net 1 "GND") (solder_mask_margin 0.1016))
          (pad "2" smd trapezoid (at 4 0) (size 1.6 0.85) (rect_delta 0 0.6)
            (layers "F.Cu" "F.Paste") (solder_paste_margin 0.126)))
        (segment (start 10 10) (end 12 10) (width 0.2) (layer "F.Cu") (net 1)))`);
      if (mode === "v5") execFileSync(cli!, ["convert", pcb, out], { timeout: 60000 });
      else convertKicadForGerber({ kicadPath: pcb, hqpcbxPath: out });
      const doc = loadProject(out);
      const points = (scope: string) => {
        const g = doc.rows("pad_geometry").find(row => row.layer_scope === scope);
        assert.ok(g && !g.raw_geom_json);
        const ring = doc.rows("pad_geometry_contour").find(c => c.pad_geometry_id === g.id);
        assert.ok(ring);
        return doc.rows("pad_geometry_contour_segment").filter(s => s.contour_id === ring.id)
          .map(s => [Number(s.x1), Number(s.y1)]);
      };
      // 0.126 mm 正余量将梯形高从 0.85 mm 增至 1.102 mm，两侧均无阻焊补偿。
      const paste = points("Paste_Top");
      assert.equal(paste.length, 16);
      assert.equal(Math.max(...paste.map(([, y]) => Math.abs(y))), 551000);
      assert.equal(points("End").length, 8);
      if (!minWidth) {
        for (const layer of ["Solder_Top", "Solder_Bottom"]) {
          const mask = points(layer);
          assert.equal(mask.length, 24);
          assert.ok(mask.some(([x, y]) => x === 760749 && y === -289441));
        }
      }
    }
  });
}

for (const mode of ["lite", "v5"]) {
  const cli = process.env.HQPCB_CLI;
  test(`KiCad ${mode} 旋转焊盘按整数局部中心取整后平移`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-rotated-pad-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pcb = path.join(dir, "rotation.kicad_pcb"), out = path.join(dir, "rotation.hqpcbx");
    fs.writeFileSync(pcb, `(kicad_pcb (version 20240108) (generator pcbnew)
      (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (39 "F.Mask" user))
      (setup) (net 0 "")
      (footprint "Row" (layer "F.Cu") (at 203.167488 117.120420 150)
        (property "Reference" "J1" (at 0 0) (layer "F.SilkS"))
        (pad "1" smd circle (at -1.000001 0 150) (size 0.8 0.8) (layers "F.Cu" "F.Mask"))
        (pad "2" smd circle (at 1.000001 0 150) (size 0.8 0.8) (layers "F.Cu" "F.Mask"))))`);
    if (mode === "v5") execFileSync(cli!, ["convert", pcb, out], { timeout: 60000 });
    else convertKicadForGerber({ kicadPath: pcb, hqpcbxPath: out });
    const project = loadProject(out);
    const centers = project.rows("component_pin").map(p => [Number(p.abs_x_mm), Number(p.abs_y_mm)]);
    assert.deepEqual(centers.sort((a, b) => a[0] - b[0]),
      [[202301462, -116620420], [204033514, -117620420]]);
  });
}
