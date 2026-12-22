import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadProject } from "../orm";
import { convertKicadForGerber } from "../src/kicad/convert";
import { projectToGerberFiles } from "../src/export/toGerbv";

for (const mode of ["lite", "v5"]) {
  const cli = process.env.HQPCB_CLI;
  test(`KiCad ${mode} 封装文本框分别转换边框与文字，局部角度随封装放置`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-fp-box-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const kicadPath = path.join(dir, "boxes.kicad_pcb");
    const hqpcbxPath = path.join(dir, "boxes.hqpcbx");
    fs.writeFileSync(kicadPath, `(kicad_pcb (version 20241229) (generator "pcbnew")
      (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (5 "F.SilkS" user))
      (setup) (net 0 "")
      (footprint "Frame" (at 20 10 90) (layer "F.Cu")
        (property "Reference" "J1" (at 0 0) (layer "F.SilkS") (hide yes))
        (fp_text_box "" (start -2 -1) (end 2 1) (layer "F.SilkS")
          (border yes) (stroke (width 0.1) (type solid)))
        (fp_text_box "A" (start -4 3) (end 2 7) (angle -90)
          (margins 1 1 1 1) (layer "F.SilkS") (border no)
          (effects (font (size 1 1) (thickness 0.1)) (justify top)))
        (fp_text_box "" (start 0 0) (end 3 2) (layer "F.SilkS")
          (border no) (stroke (width 0.15) (type solid)))))`);
    if (mode === "lite") convertKicadForGerber({ kicadPath, hqpcbxPath });
    else execFileSync(cli!, ["convert", kicadPath, hqpcbxPath], { timeout: 60000 });
    const p = loadProject(hqpcbxPath);
    const lines = p.rows("graphic_path_segment");
    assert.equal(lines.length, 4);
    const points = lines.map(r => [Number(r.x1_mm), Number(r.y1_mm)]).sort();
    assert.deepEqual(points, [[19000000,-12000000],[19000000,-8000000],
      [21000000,-12000000],[21000000,-8000000]].sort());
    // 文字最终水平，板上框为 x=23..27, y=8..14，上边距 1 mm。
    const a = p.rows("graphic_label").find(r => r.text === "A");
    assert.ok(a);
    assert.deepEqual([Number(a.origin_x_mm), Number(a.origin_y_mm), Number(a.rotation_deg || 0)],
      [25000000, -9000000, 0]);
    const silk = projectToGerberFiles(p).files.find(f => f.name === "SilkTop.GTO");
    assert.ok(silk);
    assert.match(silk.data.toString(), /X0*19000000Y-0*12000000D02\*\s*(?:G01)?X0*19000000Y-0*8000000D01\*/);
  });
}


for (const mode of ["lite", "v5"]) {
  const cli = process.env.HQPCB_CLI;
  test(`KiCad ${mode} 曲线中点在正负半纳米处对称取整`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-curve-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const kicadPath = path.join(dir, "curve.kicad_pcb");
    const hqpcbxPath = path.join(dir, "curve.hqpcbx");
    fs.writeFileSync(kicadPath, `(kicad_pcb (version 20241229) (generator "pcbnew")
      (layers (0 "F.Cu" signal) (2 "B.Cu" signal) (5 "F.SilkS" user))
      (setup) (net 0 "")
      (gr_curve (pts (xy 0 0) (xy 0 1.0625) (xy 1 1) (xy 1 0))
        (stroke (width 0.1) (type solid)) (layer "F.SilkS"))
      (gr_curve (pts (xy 0 0) (xy 0 -1.0625) (xy 1 -1) (xy 1 0))
        (stroke (width 0.1) (type solid)) (layer "F.SilkS")))`);
    if (mode === "lite") convertKicadForGerber({ kicadPath, hqpcbxPath });
    else execFileSync(cli!, ["convert", kicadPath, hqpcbxPath], { timeout: 60000 });
    const lines = loadProject(hqpcbxPath).rows("graphic_path_segment");
    // B(1/2) = (0.5, ±0.7734375) mm。两段共享端点，不能产生 1 nm 裂缝。
    for (const end of [1, 2]) {
      const midpoints = lines.filter(r => Number(r[`x${end}_mm`]) === 500000);
      assert.deepEqual(midpoints.map(r => Number(r[`y${end}_mm`])).sort(), [-773438, 773438]);
    }
  });
}
