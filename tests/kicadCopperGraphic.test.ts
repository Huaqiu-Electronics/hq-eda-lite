import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadProject } from "../orm";
import { projectToGerberFiles } from "../src/export/toGerbv";
import { convertKicadForGerber } from "../src/kicad/convert";

// 一个图形含孔及孔内岛。作者把桥接到右侧，PlotShape 从孔向左切开。
// 另一个反向闭环覆盖到孔内，必须独立保留，不能参与第一个图形的求并。
const board = `(kicad_pcb (version 20240108) (generator pcbnew)
  (layers (0 "F.Cu" signal) (31 "B.Cu" signal))
  (setup) (net 0 "")
  (gr_poly (pts (xy 0 0) (xy 10 0) (xy 10 2)
    (xy 9 2) (xy 2 2) (xy 2 4)
    (xy 4 4) (xy 6 4) (xy 6 6) (xy 4 6) (xy 4 4)
    (xy 2 4) (xy 2 8) (xy 9 8) (xy 9 2) (xy 10 2)
    (xy 10 10) (xy 0 10)) (layer "F.Cu") (width 0) (fill solid))
  (gr_poly (pts (xy 8 3) (xy 8 7) (xy 11 7) (xy 11 3))
    (layer "F.Cu") (width 0) (fill solid)))`;

for (const route of ["lite", "v5"]) {
  test(`${route} KiCad 铜图形分别成面，孔内岛独立，孔只切入所属外环`, {
    skip: route === "v5" && !process.env.HQPCB_CLI,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-copper-graphic-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const kicadPath = path.join(dir, "graphic.kicad_pcb");
    const hqpcbxPath = path.join(dir, "graphic.hqpcbx");
    fs.writeFileSync(kicadPath, board);
    if (route === "lite") convertKicadForGerber({ kicadPath, hqpcbxPath });
    else execFileSync(process.env.HQPCB_CLI!, ["convert", kicadPath, hqpcbxPath], { timeout: 60000 });
    const project = loadProject(hqpcbxPath);
    const faces = project.rows("area_figure").filter(a => a.figure_name === "kicad_filled_poly");
    assert.equal(faces.length, 3);
    assert.ok(faces.every(a => !a.raw_geom_json && !a.fill_options_json));
    const contours = project.rows("area_figure_contour");
    const segments = project.rows("area_figure_segment");
    const groups = faces.map(f => contours.filter(c => c.area_figure_id === f.id));
    assert.deepEqual(groups.map(g => g.length).sort(), [1, 1, 2]);
    // 正式段在宿主坐标系内外环为负、孔为正。手写反向点列也遵循相同契约。
    for (const contour of groups.flat()) {
      const area = segments.filter(s => s.contour_id === contour.id).reduce((sum, s) =>
        sum + BigInt(s.x1) * BigInt(s.y2) - BigInt(s.y1) * BigInt(s.x2), 0n);
      assert.notEqual(area, 0n);
      assert.equal(area < 0n, Number(contour.contour_type) === 1);
    }
    const top = projectToGerberFiles(project).files.find(f => f.name === "CopperTop.GTL")!.data.toString();
    assert.equal(top.match(/G36\*/g)?.length, 3);
    assert.doesNotMatch(top, /%LPC\*%/);
    // 切入与返回必须使用完全相同的整数端点，不能以清极性挖掉独立图形。
    const points = [...top.matchAll(/X(-?\d+)Y(-?\d+)D0[12]\*/g)].map(m => [Number(m[1]), Number(m[2])]);
    const bridges = points.flatMap(([x, y], i) => {
      const next = points[i + 1];
      return next && y === next[1] && Math.min(x, next[0]) === 0 &&
        Math.max(x, next[0]) === 2000000 ? [[x, y, next[0]]] : [];
    });
    assert.equal(bridges.length, 2);
    assert.deepEqual(bridges[0], bridges[1].slice().reverse());
  });
}

// 四种拖动方向共用同一板坐标包围盒。它们是四个独立图形，不能去重或跨图形求并。
for (const route of ["lite", "v5"]) {
  test(`${route} 板级实心铜矩形按 KiCad 左上角起笔并保留重数`, {
    skip: route === "v5" && !process.env.HQPCB_CLI,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-cu-rect-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const kicadPath = path.join(dir, "rect.kicad_pcb");
    const hqpcbxPath = path.join(dir, "rect.hqpcbx");
    const shapes = [[1, 2, 4, 6], [4, 2, 1, 6], [1, 6, 4, 2], [4, 6, 1, 2]];
    fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
      (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup) (net 0 "")
      ${shapes.map(([x,y,u,v]) => `(gr_rect (start ${x} ${y}) (end ${u} ${v})
        (width 0) (fill yes) (layer "F.Cu"))`).join("\n")})`);
    if (route === "lite") convertKicadForGerber({ kicadPath, hqpcbxPath });
    else execFileSync(process.env.HQPCB_CLI!, ["convert", kicadPath, hqpcbxPath], { timeout: 60000 });
    // 首边在宿主 Y 向上的坐标系中仍须从左到右。
    const project = loadProject(hqpcbxPath);
    const heads = project.rows("area_figure_segment").filter(s => Number(s.seq_no) === 0);
    assert.equal(heads.length, 4);
    for (const s of heads) {
      assert.deepEqual([s.x1, s.y1, s.x2, s.y2].map(Number), [1000000, -2000000, 4000000, -2000000]);
    }
  });
}

// 用四种对角线方向覆盖封装旋转。斜放矩形保持四条斜边，不能按板坐标包围框填充。
for (const route of ["lite", "v5"]) {
  test(`${route} 封装铜矩形在板坐标规范直角，斜放时按独立多边形成面`, {
    skip: route === "v5" && !process.env.HQPCB_CLI,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-fp-rect-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const kicadPath = path.join(dir, "fp.kicad_pcb");
    const hqpcbxPath = path.join(dir, "fp.hqpcbx");
    const shapes = [0, 90, 180, 270, 45, -90].flatMap((angle, i) =>
      [[1, 2], [-1, 2], [1, -2], [-1, -2]].map(([x, y], j) =>
        `(footprint "fp" (layer "B.Cu") (at ${10*i+10} ${10*j+10} ${angle})
          (fp_rect (start ${-x} ${-y}) (end ${x} ${y}) (layer "B.Cu") (width 0) (fill solid)))`));
    fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
      (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup) (net 0 "") ${shapes.join("\n")})`);
    if (route === "lite") convertKicadForGerber({ kicadPath, hqpcbxPath });
    else execFileSync(process.env.HQPCB_CLI!, ["convert", kicadPath, hqpcbxPath], { timeout: 60000 });
    const project = loadProject(hqpcbxPath);
    const heads = project.rows("area_figure_segment").filter(s => Number(s.seq_no) === 0);
    assert.equal(heads.length, 24);
    const bottom = projectToGerberFiles(project).files.find(f => f.name === "CopperBottom.GBL")!.data.toString();
    // 原生 Gerber 以整数纳米表示，按每个封装独立核对有向边。
    const starts = [...bottom.matchAll(/G36\*\s*G01X(-?\d+)Y(-?\d+)D02\*\s*G01X(-?\d+)Y(-?\d+)D01\*/g)]
      .map(m => m.slice(1).map(Number));
    assert.equal(starts.length, 24);
    for (const y of [10, 20, 30, 40]) {
      for (const [x, w, h] of [[10,1,2],[20,2,1],[30,1,2],[40,2,1],[60,2,1]]) {
        assert.ok(starts.some(([a,b,c,d]) => a === (x-w)*1e6 && b === (h-y)*1e6 && c === (x+w)*1e6 && d === b));
      }
      assert.ok(starts.some(([a,b,c,d]) => a === 52121320 && b === -y*1e6-707107 &&
        c === 50707107 && d === -y*1e6-2121320));
    }
  });
}

// 仅板级普通区产生铜面。封装上的禁布区保留源层和板坐标，不能因封装在底面再次镜像。
for (const route of ["lite", "v5"]) {
  test(`${route} 封装禁布区与普通填充缓存分流`, {
    skip: route === "v5" && !process.env.HQPCB_CLI,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-fp-zone-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const kicadPath = path.join(dir, "zone.kicad_pcb");
    const hqpcbxPath = path.join(dir, "zone.hqpcbx");
    const ring = "(pts (xy 12 2) (xy 18 2) (xy 18 8) (xy 12 8))";
    fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
      (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup) (net 0 "")
      (footprint "fp" (layer "B.Cu") (at 80 40 90)
        (zone (layer "F.Cu") (keepout (copperpour not_allowed)) (polygon ${ring}))
        (zone (layer "B.Cu") (filled_areas_thickness no) (polygon ${ring})
          (filled_polygon (layer "B.Cu") ${ring}))))`);
    if (route === "lite") convertKicadForGerber({ kicadPath, hqpcbxPath });
    else execFileSync(process.env.HQPCB_CLI!, ["convert", kicadPath, hqpcbxPath], { timeout: 60000 });
    const project = loadProject(hqpcbxPath);
    assert.equal(project.rows("copper_pour").length, 0);
    assert.deepEqual(project.rows("area_figure").map(r => r.usage_raw), ["F.Cu"]);
    const points = project.rows("area_figure_segment").map(s => [Number(s.x1), Number(s.y1)]);
    assert.deepEqual(points.sort(), [[12,-2],[12,-8],[18,-2],[18,-8]].map(p => p.map(x => x*1e6)).sort());
  });
}


for (const route of ["lite", "v5"]) {
  test(`${route} 同心实心铜圆与独立描边环都出图，重复实心图形保留重数`, {
    skip: route === "v5" && !process.env.HQPCB_CLI,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-cu-circles-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const kicadPath = path.join(dir, "circles.kicad_pcb");
    const hqpcbxPath = path.join(dir, "circles.hqpcbx");
    fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
      (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup) (net 0 "")
      (footprint "Marker" (layer "F.Cu") (at 10 20 90)
        (fp_circle (center 0 0) (end 1 0) (stroke (width 0.2) (type solid)) (fill none) (layer "F.Cu"))
        (fp_circle (center 0 0) (end 0.5 0) (stroke (width 0) (type solid)) (fill solid) (layer "F.Cu"))
        (fp_circle (center 0 0) (end 0.5 0) (stroke (width 0) (type solid)) (fill solid) (layer "F.Cu"))))`);
    if (route === "lite") convertKicadForGerber({ kicadPath, hqpcbxPath });
    else execFileSync(process.env.HQPCB_CLI!, ["convert", kicadPath, hqpcbxPath], { timeout: 60000 });
    const project = loadProject(hqpcbxPath);
    const disks = project.rows("area_figure").filter(r => r.figure_name === "kicad_filled_circle");
    assert.equal(disks.length, 2);
    assert.ok(disks.every(r => Number(r.diameter_mm) === 1_000_000));
    const {files} = projectToGerberFiles(project);
    const copper = files.find(f => f.name === "CopperTop.GTL")!.data.toString();
    assert.match(copper, /C,0\.500000\*/);
    assert.match(copper, /C,0\.200000\*/);
    assert.equal((copper.match(/G02X/g) ?? []).length, 6);
  });
}
