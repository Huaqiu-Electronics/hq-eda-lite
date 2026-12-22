import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadProject } from "../orm";
import { projectToGerberFiles } from "../src/export/toGerbv";
import { convertKicadForGerber } from "../src/kicad/convert";

function board() {
  const pad = (x: number, shape = "circle", drill = "1", angle = 0) =>
    `(pad "${x}" thru_hole ${shape} (at ${x} 10 ${angle}) (size 3 3) (drill ${drill})
        (layers "*.Cu" "*.Mask") (remove_unused_layers yes) (keep_end_layers no)
        (zone_layer_connections "F.Cu") (net 1 "GND"))`;
  return `(kicad_pcb (version 20241229) (generator pcbnew)
    (layers (0 "F.Cu" signal) (2 "B.Cu" signal))
    (setup) (net 0 "") (net 1 "GND") (net 2 "VCC")
    (footprint "Contact" (layer "F.Cu") (at 0 0)
      (property "Reference" "J1" (at 0 0) (layer "F.SilkS"))
      ${pad(10)} ${pad(20, "rect")} ${pad(30, "oval", "oval 2 0.4", 90)}
      ${pad(40, "roundrect")} ${pad(50)} ${pad(60)} ${pad(70)}
      ${pad(80, "oval", "oval 2.4 0.4", 90)})
    (segment (start 8 11) (end 12 11) (width 0.2) (layer "B.Cu") (net 1))
    (segment (start 18 10.59) (end 22 10.59) (width 0.2) (layer "B.Cu") (net 1))
    (segment (start 28 10.9) (end 32 10.9) (width 0.2) (layer "B.Cu") (net 1))
    (segment (start 38 10.6) (end 42 10.6) (width 0.2) (layer "B.Cu") (net 1))
    (arc (start 48 10) (mid 50 12) (end 52 10) (width 0.2) (layer "B.Cu") (net 1))
    (arc (start 58 8) (mid 60 10) (end 62 8) (width 0.2) (layer "B.Cu") (net 1))
    (segment (start 68 10) (end 72 10) (width 0.2) (layer "B.Cu") (net 2))
    (arc (start 79.5 10) (mid 80 10.5) (end 80.5 10) (width 0.2) (layer "B.Cu") (net 1)))`;
}

for (const mode of ["lite", "v5"]) {
  const cli = process.env.HQPCB_CLI;
  test(`KiCad ${mode} 条件通孔铜环只按孔壁接触和源铺铜连接保留`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-pth-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pcb = path.join(dir, "holes.kicad_pcb");
    const hq = path.join(dir, "holes.hqpcbx");
    fs.writeFileSync(pcb, board());
    if (mode === "v5") execFileSync(cli!, ["convert", pcb, hq], { stdio: "inherit", timeout: 60000 });
    else convertKicadForGerber({ kicadPath: pcb, hqpcbxPath: hq });

    const p = loadProject(hq);
    assert.ok(p.rows("pad_geometry").every(g => !g.raw_geom_json));
    const files = projectToGerberFiles(p).files;
    const flashes = (name: string) => {
      const data = files.find(f => f.name === name)!.data.toString();
      return [...data.matchAll(/X(-?\d+)Y(-?\d+)D03\*/g)].map(m => +m[1] / 1e6).sort((a,b) => a-b);
    };
    // 顶铜只有显式的铺铜连接。底铜排除仅碰盘、相切、跨弦及异网，保留旋转槽孔。
    assert.deepEqual(flashes("CopperTop.GTL"), [10,20,30,40,50,60,70,80]);
    assert.deepEqual(flashes("CopperBottom.GBL"), [20,30,60,80]);
  });
}

for (const mode of ["lite", "v5"]) {
  const cli = process.env.HQPCB_CLI;
  test(`KiCad ${mode} 分层焊盘栈按本层原语成面，同尺寸不同轮廓独立保存`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-layer-pad-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const pcb = path.join(dir, "layers.kicad_pcb");
    const hq = path.join(dir, "layers.hqpcbx");
    const pad = (x: number, right: number) => `(pad "${x}" thru_hole circle
      (at ${x} 10) (size 1 1) (drill 0.3) (layers "*.Cu" "*.Mask")
      (padstack (mode front_inner_back)
        (layer "Inner" (shape rect) (size 2 2))
        (layer "B.Cu" (shape custom) (size 0.4 0.4)
          (options (anchor rect))
          (primitives (gr_poly (pts (xy -1 -0.5) (xy ${right} -0.5)
            (xy ${right} 0.75) (xy -1 0.75)) (width 0) (fill yes))))))`;
    fs.writeFileSync(pcb, `(kicad_pcb (version 20260206) (generator pcbnew)
      (layers (0 "F.Cu" signal) (4 "In1.Cu" signal) (6 "In2.Cu" signal) (2 "B.Cu" signal))
      (setup) (net 0 "")
      (footprint "Layer" (layer "F.Cu") (at 0 0)
        (property "Reference" "J1" (at 0 0) (layer "F.SilkS"))
        ${pad(10, 1)} ${pad(20, 2)}))`);
    if (mode === "v5") execFileSync(cli!, ["convert", pcb, hq], { stdio: "inherit", timeout: 60000 });
    else convertKicadForGerber({ kicadPath: pcb, hqpcbxPath: hq });
    const p = loadProject(hq);
    const geoms = p.rows("pad_geometry");
    assert.ok(geoms.every(g => !g.raw_geom_json));
    assert.equal(geoms.filter(g => g.layer_scope === "Begin" && +g.geometry_type === 2).length, 2);
    for (const layer of ["End", "Solder_Bottom"]) {
      const rings = geoms.filter(g => g.layer_scope === layer).map(g => {
        const c = p.rows("pad_geometry_contour").filter(c => c.pad_geometry_id === g.id);
        assert.equal(c.length, 1);
        const edges = p.rows("pad_geometry_contour_segment").filter(e => e.contour_id === c[0].id);
        assert.equal(edges.length, 4);
        assert.equal(Math.min(...edges.map(e => +e.y1)), -750000);
        return Math.max(...edges.map(e => +e.x1));
      });
      assert.deepEqual(rings.sort(), [1000000, 2000000]);
    }
  });
}
