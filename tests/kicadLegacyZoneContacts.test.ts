import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadProject } from "../orm";
import { viaPadDiametersByLayer } from "../src/board/objectViews";
import { projectToGerberFiles } from "../src/export/toGerbv";
import { convertKicadForGerber } from "../src/kicad/convert";

// 每个案例独立占据一段 X 区间。第二岛与孔壁相切，第三岛与孔壁相距一个纳米。
function board(version: number): string {
  const rect = (x: number, right: number) =>
    `(pts (xy ${x} 9) (xy ${right} 9) (xy ${right} 11) (xy ${x} 11))`;
  const via = (x: number, extra = "") =>
    `(via (at ${x} 10) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu")
     (remove_unused_layers yes) (keep_end_layers yes) ${extra} (net 1))`;
  const zone = (net: number, x: number, end: number, more: string) =>
    `(zone (net ${net}) (layer "In1.Cu") (hatch edge 0.5)
       (filled_areas_thickness no) (polygon ${rect(x, end)}) ${more})`;
  const fill = (x: number, end: number) => `(filled_polygon (layer "In1.Cu") ${rect(x, end)})`;
  // 15 的同网小岛完全在过孔盘内，不能用这块孤岛证明过孔连通。
  // 30 有显式空表，40 为禁铺区，50 被高优先级异网遮挡，60 位于轮廓孔内。
  // 70 同级同网优先，80 有 BASE 无实铜。90 的孔锚点由封装局部坐标换算。
  return `(kicad_pcb (version ${version}) (generator "pcbnew")
    (layers (0 "F.Cu" signal) (1 "In1.Cu" signal) (2 "In2.Cu" signal) (31 "B.Cu" signal))
    (setup) (net 0 "") (net 1 "GND") (net 2 "+5V")
    ${[5,10,15,20,40,50,60,70,80].map(x => via(x)).join("\n")}
    ${via(30, "(zone_layer_connections)")} ${via(100, '(zone_layer_connections "In2.Cu")')}
    (footprint "PTH" (layer "F.Cu") (at 89 10)
      (pad "1" thru_hole circle (at 1 0) (size 1 1) (drill 0.5) (layers "*.Cu" "*.Mask")
        (remove_unused_layers yes) (keep_end_layers yes) (net 1 "GND")))
    ${zone(1, 4, 91, `(polygon ${rect(59,61)}) ${fill(4,6)} ${fill(10.15,11)}
       (filled_polygon (layer "In1.Cu") (pts (xy 14.9 9.9) (xy 15.1 9.9) (xy 15.1 10.1) (xy 14.9 10.1)))
       ${fill(20.150001,21)} ${fill(29,71)} ${fill(89,91)}`)}
    ${zone(0,39,41,"(keepout (tracks allowed) (vias allowed) (copperpour not_allowed))")}
    ${zone(2,49,51,"(priority 1)")}
    ${zone(2,69,71,"")})`;
}

for (const route of ["lite", "v5"]) for (const version of [20211014, 20221018]) {
  const cli = process.env.HQPCB_CLI;
  test(`KiCad ${route} ${version} 条件铜环尊重文件版本、显式空表、孔和实际填充`, {
    skip: route === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-zone-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const src = path.join(dir, "board.kicad_pcb");
    const dst = path.join(dir, "board.hqpcbx");
    fs.writeFileSync(src, board(version));
    if (route === "v5") execFileSync(cli!, ["convert", src, dst], { timeout: 60000 });
    else convertKicadForGerber({ kicadPath: src, hqpcbxPath: dst });

    // 验证重新开板后的物理层盘栈，再核对含通孔焊盘的 Gerber 闪光数。
    const project = loadProject(dst);
    const stacks = viaPadDiametersByLayer(project);
    const xs = (lid: number) => project.rows("via")
      .filter(row => [...stacks.get(row.padstackdef_id)!.keys()].map(Number).includes(lid))
      .map(row => Number(row.x_mm) / 1e6).sort((a,b) => a-b);
    assert.deepEqual(xs(1), version === 20211014 ? [5,10,70] : []);
    assert.deepEqual(xs(2), [100]);
    const inner = projectToGerberFiles(project).files.find(f => f.name.endsWith(".G1"));
    assert.ok(inner);
    assert.equal((inner.data.toString().match(/D03\*/g) ?? []).length, version === 20211014 ? 4 : 0);
    for (const row of project.rows("copper_pour")) {
      assert.ok(!row.raw_geom_json && !row.fill_options_json);
    }
  });
}
