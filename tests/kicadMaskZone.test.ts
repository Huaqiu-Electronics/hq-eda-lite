import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadProject } from "../orm";
import { projectToGerberFiles } from "../src/export/toGerbv";
import { convertKicadForGerber } from "../src/kicad/convert";

// 右边外框为斜边，孔靠近它。最近切口会改写斜边，源桥在左边。
for (const route of ["lite", "v5"]) {
  test(`${route} KiCad mask islands retain holes, 1 nm edges and adjacent copper`, {
    skip: route === "v5" && !process.env.HQPCB_CLI,
  }, (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-mask-islands-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const kicadPath = path.join(dir, "mask.kicad_pcb");
    const hqpcbxPath = path.join(dir, "mask.hqpcbx");
    fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (39 "F.Mask" user))
    (setup) (net 0 "")
    (zone (net 0) (layer "F.Mask") (filled_areas_thickness no)
      (polygon (pts (xy 0 0) (xy 20 0) (xy 20 10) (xy 0 10)))
      (filled_polygon (layer "F.Mask") (pts (xy 0 0) (xy 10 0) (xy 11 10) (xy 0 10)
        (xy 0 3) (xy 8 3) (xy 8 7) (xy 9 7) (xy 9 3) (xy 8 3) (xy 0 3)))
      (filled_polygon (layer "F.Mask") (pts (xy 13 1) (xy 17 2) (xy 17 9) (xy 13.5 9) (xy 13 1.000001))))
    (zone (net 0) (layer "F.Cu") (filled_areas_thickness no)
      (polygon (pts (xy 0 0) (xy 20 0) (xy 20 10) (xy 0 10)))
      (filled_polygon (layer "F.Cu") (pts (xy 2 2) (xy 4 2) (xy 4 5) (xy 2 5)))))`);
    if (route === "lite") convertKicadForGerber({ kicadPath, hqpcbxPath });
    else execFileSync(process.env.HQPCB_CLI!, ["convert", kicadPath, hqpcbxPath], { timeout: 60000 });
    const project = loadProject(hqpcbxPath);
    const masks = project.rows("area_figure").filter(a => a.figure_name === "kicad_mask_zone");
    assert.equal(masks.length, 2);
    // 孔与第一个外环同属一个面，另一个岛单独成面。检查实际落库身份。
    const contours = project.rows("area_figure_contour");
    assert.deepEqual(masks.map(a => contours.filter(c => c.area_figure_id === a.id)
      .map(c => Number(c.contour_type))), [[1, 2], [1]]);
    assert.ok(masks.every(m => !m.raw_geom_json));
    assert.equal(project.rows("copper_pour").length, 1);
    // 第二个岛末点与首点相距 1 nm，浮点毫米相减会略小于 1e-6。
    const second = contours.find(c => c.area_figure_id === masks[1].id)!;
    const edges = project.rows("area_figure_segment").filter(s => s.contour_id === second.id);
    assert.equal(edges.length, 5);
    assert.ok(edges.some(s => Number(s.x1) === 13000000 && Number(s.x2) === 13000000 &&
      Math.abs(Number(s.y1) - Number(s.y2)) === 1));
    const files = projectToGerberFiles(project).files;
    const mask = files.find(f => f.name === "Soldermask_Top.GBR")!.data.toString();
    assert.equal(mask.match(/G36\*/g)?.length, 2);
    assert.doesNotMatch(mask, /%LPC\*%/);
    // 整条斜边必须保留；禁止在它和孔之间插入短桥。
    const vertices = [...mask.matchAll(/X(-?\d+)Y(-?\d+)D0[12]\*/g)]
      .map(m => [Number(m[1]), Number(m[2])]);
    assert.ok(vertices.some(([x, y], i) => x === 10000000 && !y &&
      vertices[i + 1]?.[0] === 11000000 && vertices[i + 1]?.[1] === -10000000));
    assert.ok(files.some(f => f.name === "CopperTop.GTL" && f.data.toString().includes("G36*")));
  });
}
