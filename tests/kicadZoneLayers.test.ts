import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadProject } from "../orm";
import { projectToGerberFiles } from "../src/export/toGerbv";
import { convertKicadForGerber } from "../src/kicad/convert";
import { mapKicadLayer } from "../src/kicad/layers";

// 内二层的自定义名称以 In1 开头。只有完整的 InN.Cu 才能被当成标准层名。
const copper = ["F.Cu", "Plane.Cu", "In1Aux.Cu", "B.Cu"];
test("标准内层编号不能截断别名或落到底铜", () => {
  assert.equal(mapKicadLayer("In1Aux.Cu", 4, copper), 2);
  assert.equal(mapKicadLayer("In3.Cu", 4, copper), undefined);
  assert.equal(mapKicadLayer("In1.Cu", 2), undefined);
});

/** 第一岛省略层，第二岛用别名，第三岛显式指定内二层。第四个区域属于底铜。 */
function board(mode: string, stroke: boolean): string {
  const island = (x: number, layer: string) =>
    `(filled_polygon ${layer ? `(layer "${layer}")` : ""}
      (pts (xy ${x} 1) (xy ${x+1} 1) (xy ${x+1} 2) (xy ${x} 2)))`;
  return `(kicad_pcb (version 20241229) (generator pcbnew)
    (layers (0 "F.Cu" signal) (4 "Plane.Cu" power) (6 "In1Aux.Cu" signal) (2 "B.Cu" signal))
    (setup) (net 1 "GND")
    (zone (net 1) (layers "B.Cu" "*In.Cu" "In1.Cu" "Plane.Cu")
      (connect_pads ${mode} (clearance 0.2)) (min_thickness 0.2) ${stroke ? "" : "(filled_areas_thickness no)"}
      (fill yes (thermal_gap 0.3) (thermal_bridge_width 0.4))
      (polygon (pts (xy 0 0) (xy 10 0) (xy 10 4) (xy 0 4)))
      ${island(1,"")} ${island(3,"Plane.Cu")} ${island(5,"In1Aux.Cu")} ${island(7,"B.Cu")}))`;
}

for (const mode of ["lite", "v5"]) {
  const cli = process.env.HQPCB_CLI;
  test(`KiCad ${mode} 内层通配与物理层别名合并后逐层保留铜岛`, {
    skip: mode === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-zone-layers-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    // 改变热焊盘策略但保持实际轮廓不变，重读导出后的铜区应完全相同。
    // 旧格式未禁用轮廓笔画时，每侧按最小厚度的一半扩大。
    for (const [connection, stroke] of [["yes", false], ["thru_hole_only", false], ["yes", true]] as const) {
      const pcb = path.join(dir, connection + String(stroke) + ".kicad_pcb");
      const hq = path.join(dir, connection + String(stroke) + ".hqpcbx");
      fs.writeFileSync(pcb, board(connection, stroke));
      if (mode === "v5") execFileSync(cli!, ["convert", pcb, hq], { timeout: 60000 });
      else convertKicadForGerber({ kicadPath: pcb, hqpcbxPath: hq });
      const p = loadProject(hq);
      const pours = p.rows("copper_pour");
      assert.deepEqual(pours.map(r => Number(r.layer_id)).sort(), [1, 2, 3]);
      for (const pour of pours) {
        assert.ok(!pour.raw_geom_json && !pour.fill_options_json);
        const geoms = p.rows("copper_pour_geometry").filter(g => g.pour_id === pour.id);
        assert.equal(geoms.filter(g => g.geom_role === "BASE").length, 1);
        const actual = geoms.filter(g => g.geom_role === "ACTUAL");
        assert.equal(actual.length, 1);
        const count = p.rows("copper_pour_region").filter(r => r.geometry_id === actual[0].id).length;
        assert.equal(count, Number(pour.layer_id) === 1 ? 2 : 1);
      }
      // 验证导出的每个实际岛所在层及其横坐标，防止同层重复绘制或内层串到底层。
      const { files } = projectToGerberFiles(p);
      for (const [suffix, expected] of Object.entries({ ".GTL": [], ".G1": [1, 3], ".G2": [5], ".GBL": [7] })) {
        const data = files.find(f => f.name.endsWith(suffix))?.data.toString() ?? "";
        const regions = [...data.matchAll(/G36\*([\s\S]*?)G37\*/g)];
        const left = regions.map(r => Math.min(...[...r[1].matchAll(/X(-?\d+)/g)].map(m => Number(m[1]))));
        assert.deepEqual(left.sort((a, b) => a - b), expected.map(x => x * 1e6 - (stroke ? 100000 : 0)), suffix);
      }
    }
  });
}
