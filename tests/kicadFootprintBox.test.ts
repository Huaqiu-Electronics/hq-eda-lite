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
    test(`KiCad ${mode} 曲线顶点镜像对称取整且弦高在容差内`, {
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
    // KiCad BEZIER_POLY 抛物线逼近按弦高 10 nm 自适应取点，不再固定在 t=0.5 分割。
    // 两条镜像曲线的顶点必须镜像对称取整，共享端点精确，不能产生 1 nm 裂缝。
    const top: Array<[number, number]> = [];
    const bottom: Array<[number, number]> = [];
    for (const r of lines) {
      for (const end of [1, 2]) {
        const x = Number(r[`x${end}_mm`]);
        const y = Number(r[`y${end}_mm`]);
        if (y > 0) top.push([x, y]);
        else if (y < 0) bottom.push([x, y]);
        else assert.ok(x === 0 || x === 1000000, `共享端点偏移到 ${x}`);
      }
    }
    assert.equal(top.length, bottom.length);
    assert.ok(top.length > 100, `顶点数 ${top.length}`);
    const order = (a: [number, number], b: [number, number]) => a[0] - b[0] || a[1] - b[1];
    assert.deepEqual(top.map(([x, y]) => [x, -y] as [number, number]).sort(order), [...bottom].sort(order));
    // 折线贴着原曲线，弦高不超过 KiCad GetPoly 的 10 nm 容差（含取整余量）。
    const chain = [[0, 0] as [number, number], ...top.sort(order), [1000000, 0] as [number, number]];
    const bez = (t: number) => {
      const u = 1 - t;
      return { x: 3 * t * t * u + t * t * t, y: 3 * t * u * u * 1.0625 + 3 * t * t * u };
    };
    let worst = 0;
    for (let i = 0; i <= 4000; i++) {
      const q = bez(i / 4000);
      let best = Infinity;
      for (let j = 1; j < chain.length; j++) {
        const x0 = (chain[j - 1]![0] - q.x) * 1e-6, y0 = (chain[j - 1]![1] - q.y) * 1e-6;
        const x1 = (chain[j]![0] - q.x) * 1e-6, y1 = (chain[j]![1] - q.y) * 1e-6;
        const dot = -x0 * (x1 - x0) - y0 * (y1 - y0);
        const len2 = (x1 - x0) ** 2 + (y1 - y0) ** 2;
        if (len2 === 0) continue;
        const t = Math.min(1, Math.max(0, dot / len2));
        best = Math.min(best, Math.hypot(x0 + t * (x1 - x0), y0 + t * (y1 - y0)));
      }
      worst = Math.max(worst, best);
    }
    assert.ok(worst <= 0.000011, `弦高 ${worst * 1e6} nm 超过容差`);
  });
}
