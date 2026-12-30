import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadProject } from "../orm";
import { convertKicadForGerber } from "../src/kicad/convert";
import { projectToGerberFiles } from "../src/export/toGerbv";

function localDate(): string {
  const d = new Date();
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()]
    .map(n => String(n).padStart(2, "0")).join("-");
}

for (const mode of ["lite", "v5"]) for (const width of [0, 0.02]) {
  const cli = process.env.HQPCB_CLI;
  test(`KiCad ${mode} 线宽 ${width} mm 的阻焊多边形保留内孔，板级日期在导入时展开`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-mask-polygon-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pcb = path.join(dir, "mask.kicad_pcb"), hq = path.join(dir, "mask.hqpcbx");
    // 往返割线连接外环和内孔，分别验证零线宽和正线宽。孔内另有一个独立开窗。
    fs.writeFileSync(pcb, `(kicad_pcb (version 20241229) (generator "pcbnew")
      (title_block (date "2001-02-03"))
      (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (5 "F.SilkS" user) (1 "F.Mask" user))
      (setup (solder_mask_min_width 0.1)) (net 0 "")
      (gr_text "\${DATE}/\${ISSUE_DATE}/\${CURRENT_DATE}" (at 5 4) (layer "F.SilkS")
        (effects (font (size 1 1) (thickness 0.15))))
      (gr_poly (pts (xy 1 1) (xy 5 1) (xy 5 5) (xy 1 5) (xy 1 1)
        (xy 2 2) (xy 2 4) (xy 4 4) (xy 4 2) (xy 2 2) (xy 1 1))
        (stroke (width ${width}) (type solid)) (fill yes) (layer "F.Mask"))
      (gr_poly (pts (xy 2.5 2.5) (xy 3.5 2.5) (xy 3.5 3.5) (xy 2.5 3.5))
        (stroke (width 0) (type solid)) (fill yes) (layer "F.Mask")))`);
    const start = localDate();
    if (mode === "v5") execFileSync(cli!, ["convert", pcb, hq], { stdio: "inherit", timeout: 90000 });
    else convertKicadForGerber({ kicadPath: pcb, hqpcbxPath: hq });
    const p = loadProject(hq);
    const dates = [start, localDate()].map(d => "${DATE}/2001-02-03/" + d);
    assert.ok(p.rows("graphic_label").some(r => dates.includes(r.text)));
    const masks = p.rows("area_figure").filter(g => Number(g.layer_id) === 1000);
    assert.equal(masks.length, 2);
    assert.ok(masks.every(g => !g.raw_geom_json));
    const contours = p.rows("area_figure_contour").filter(c => masks.some(m => m.id === c.area_figure_id));
    assert.deepEqual(contours.map(c => Number(c.contour_type)).sort(), [1, 1, 2]);
    const xs = p.rows("area_figure_segment").filter(s => contours.some(c => c.id === s.contour_id))
      .map(s => Number(s.x1));
    // 有描边时用半线宽加 5 微米外侧误差。成面后不再保留重复的描边路径。
    // KiCad 10.0.8 的最小桥宽成面会计入 5 µm 的 ERROR_OUTSIDE，零线宽也参与。
    const expansion = 5000 + width * 1e6 / 2;
    assert.deepEqual([Math.min(...xs), Math.max(...xs)], [1000000 - expansion, 5000000 + expansion]);
    assert.ok(p.rows("graphic_path").every(g => Number(g.layer_id) !== 1000));
    const mask = projectToGerberFiles(p).files.find(f => f.name === "Soldermask_Top.GBR");
    assert.ok(mask);
    // 外环及直接孔用同一暗区中的往返边，孔内岛独立成面。
    const gerber = mask.data.toString();
    assert.doesNotMatch(gerber, /%LPC/);
    const regions = [...gerber.matchAll(/G36\*([\s\S]*?)G37\*/g)].map(r =>
      [...r[1].matchAll(/X(-?\d+)Y(-?\d+)D0[12]\*/g)].map(m => [Number(m[1]), Number(m[2])]));
    assert.equal(regions.length, 2);
    // 射线奇偶测试同时覆盖外环、环中透明区及孔内的独立实心岛。
    const inside = (x: number, y: number) => regions.some(points => {
      let filled = false;
      for (let i = 0; i < points.length; i++) {
        const [a, b] = points[i], [c, d] = points[(i + 1) % points.length];
        if ((b > y) !== (d > y) && a + (y - b) * (c - a) / (d - b) > x) filled = !filled;
      }
      return filled;
    });
    assert.deepEqual([1500000, 2200000, 3000000, 5500000].map(x => inside(x, -3000000)),
      [true, false, true, false]);
  });
}

for (const mode of ["lite", "v5"]) {
  const cli = process.env.HQPCB_CLI;
  test(`KiCad ${mode} 圆形阻焊在板坐标采样，非圆腰孔仍随焊盘转动`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-mask-angle-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    // 最小阻焊桥宽触发轮廓合并，两面开窗都应使用板坐标。
    function plot(shape: string, height: string, angle: number) {
      const id = [shape, height, angle].join("-");
      const kicadPath = path.join(dir, id + ".kicad_pcb");
      const hqpcbxPath = path.join(dir, id + ".hqpcbx");
      fs.writeFileSync(kicadPath, `(kicad_pcb (version 20241229) (generator "pcbnew")
        (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (1 "F.Mask" user) (3 "B.Mask" user))
        (setup (pad_to_mask_clearance 0.051) (solder_mask_min_width 0.25)) (net 0 "")
        (footprint "P" (layer "F.Cu") (at 12 15)
          (pad "1" thru_hole ${shape} (at 0 0 ${angle}) (size 1.75 ${height})
            (drill 1) (layers "*.Cu" "*.Mask"))))`);
      if (mode === "v5") execFileSync(cli!, ["convert", kicadPath, hqpcbxPath], { timeout: 60000 });
      else convertKicadForGerber({ kicadPath, hqpcbxPath });
      const files = projectToGerberFiles(loadProject(hqpcbxPath)).files;
      return ["Top", "Bottom"].map(side => {
        const g = files.find(f => f.name === "Soldermask_" + side + ".GBR");
        assert.ok(g);
        const points = g.data.toString().match(/X-?\d+Y-?\d+D0[12]\*/g);
        assert.ok(points?.length);
        return points;
      });
    }
    // 37° 避开轴对称角，旋转圆的离散顶点会改变逐点结果。
    const circle = plot("circle", "1.75", 0);
    assert.deepEqual(plot("circle", "1.75", 37), circle);
    assert.deepEqual(plot("oval", "1.75", 37), circle);
    // 非圆腰孔的长轴必须随角度转动，防止对所有形状清零角度。
    assert.notDeepEqual(plot("oval", "2.5", 0), plot("oval", "2.5", 37));
  });
}
