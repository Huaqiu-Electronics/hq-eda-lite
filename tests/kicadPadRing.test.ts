import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadProject } from "../orm";
import { convertKicadForGerber } from "../src/kicad/convert";
import { padFace } from "../src/kicad/padFace";
import { parseKicadSexpr, prop1 } from "../src/kicad/sexp";
import { projectToGerberFiles } from "../src/export/toGerbv";

// 半径为 200000 nm。线宽按整数纳米整除二，399999 nm 时仍有 1 nm 内半径。
const circle = (fill: string, width: string) =>
  `(gr_circle (center 0.2 0) (end 0.4 0) (width ${width}) (fill ${fill}))`;

test("内半径仍为正的圆环不能作为实心圆参与并集", () => {
  const face = (width: string) => padFace(
    parseKicadSexpr(`(primitives ${circle("none", width)})`), "circle", 0.1, 0.1,
    part => Number(prop1(part, "width")), () => undefined,
  );
  // 1 nm 的孔现在可由一条往返桥表达。验证孔的实际边界及反向绕数。
  const ring = face("0.399999");
  assert.ok(ring);
  // 轮廓起边可变，按闭环顺序定位孔边与回程切口。
  const point = (i: number) => ring[(i + ring.length) % ring.length];
  const start = ring.findIndex(p => p.x === 0.199999 && p.y === 0);
  assert.ok(start >= 0);
  assert.deepEqual([0, 1, 2, 3, 4].map(i => point(start + i)), [
    { x: 0.199999, y: 0 }, { x: 0.2, y: 0.000001 }, { x: 0.200001, y: 0 },
    { x: 0.2, y: -0.000001 }, { x: 0.199999, y: 0 },
  ]);
  assert.deepEqual(point(start - 1), point(start + 5));
  assert.ok(point(start - 1).x < point(start).x);
  // 闭孔边界及奇数线宽仍沿用实心圆的整数半径。
  assert.ok(face("0.4")?.length);
  assert.deepEqual(face("0.400001"), face("0.4"));
  assert.notDeepEqual(face("0.400002"), face("0.4"));
});

for (const mode of ["lite", "v5"]) {
  const cli = process.env.HQPCB_CLI;
  test(`KiCad ${mode} 宽圆环内孔闭合后和实心圆一样与圆弧、直线成面`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-pad-ring-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    function outline(fill: string, width: string) {
      const pcb = path.join(dir, fill + width + ".kicad_pcb");
      const hq = path.join(dir, fill + width + ".hqpcbx");
      fs.writeFileSync(pcb, `(kicad_pcb (version 20240108) (generator pcbnew)
        (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup) (net 0 "")
        (footprint "Example" (at 20 10) (layer "F.Cu")
          (property "Reference" "J1" (at 0 0) (layer "F.SilkS"))
          (pad "1" smd custom (at 0 0) (size 0.3 0.3) (layers "F.Cu")
            (options (clearance outline) (anchor circle))
            (primitives
              ${circle(fill, width)}
              (gr_arc (start 0.2 -0.4) (mid 0.6 0) (end 0.2 0.4) (width 0.05))
              (gr_line (start 0 0) (end -0.6 0.15) (width 0.2))))))`);
      if (mode === "v5") execFileSync(cli!, ["convert", pcb, hq], { timeout: 60000 });
      else convertKicadForGerber({ kicadPath: pcb, hqpcbxPath: hq });
      const doc = loadProject(hq);
      const pad = doc.rows("pad_geometry").find(g => g.layer_scope === "Begin");
      assert.ok(pad && !pad.raw_geom_json);
      const contour = doc.rows("pad_geometry_contour").filter(c => c.pad_geometry_id === pad.id);
      assert.equal(contour.length, 1);
      const edges = doc.rows("pad_geometry_contour_segment").filter(s => s.contour_id === contour[0].id);
      // 必须同时保留直线左端圆帽和弧右侧的外缘，不能只写锚盘。
      assert.ok(edges.some(s => Number(s.x1) < -600000));
      assert.ok(edges.some(s => Number(s.x1) > 600000));
      const top = projectToGerberFiles(doc).files.find(f => f.name.endsWith(".GTL"));
      assert.ok(top);
      const macro = top.data.toString().match(/%AMFreePoly\d+\*([\s\S]+?)\*\s*%/);
      assert.ok(macro);
      return macro[1];
    }
    // 半线宽等于半径时，圆环与实心盘应产生相同光圈。
    const disk = outline("yes", "0.4");
    assert.equal(outline("none", "0.4"), disk);
    assert.equal(outline("none", "0.400001"), disk);
  });
}
