import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadProject } from "../orm";
import { convertKicadForGerber } from "../src/kicad/convert";
import { projectToGerberFiles } from "../src/export/toGerbv";

// PCB_SHAPE::GetRadius 返回 max(1 IU, KiROUND(radius))。
// 同点三点弧与同点圆都必须保留端帽，源毫米还需先转整数纳米。
function fixture(kind: "arc" | "circle"): string {
  function shape(tag: "gr" | "fp", start: string, mid: string, end: string, layer: string, width: number) {
    return kind === "arc"
      ? `(${tag}_arc (start ${start}) (mid ${mid}) (end ${end}) (layer "${layer}") (width ${width}))`
      : `(${tag}_circle (center ${start}) (end ${end}) (layer "${layer}") (width ${width}) (fill none))`;
  }
  return `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup) (net 0 "")
    ${shape("gr", "1 2", "1 2", "1 2", "F.Cu", 0.1)}
    ${shape("gr", "-5.0000001 -6.0000002", "-5.0000003 -6.0000001",
      "-5.0000004 -6.0000004", "F.Cu", 0.2)}
    (footprint "point" (layer "B.Cu") (at 20 30 90)
      (fp_text reference "U1" (at 0 0) (layer "B.SilkS"))
      ${shape("fp", "3 4", "3 4", "3 4", "B.Cu", 0.3)})
    (gr_arc (start 7 7) (mid 8 8) (end 9 7) (layer "F.Cu") (width 0.1)))`;
}

for (const route of ["lite", "v5"]) {
  test(`${route} 同点铜弧按 KiCad 最小半径生成正式整圆，保留板级和旋转封装端帽`, {
    skip: route === "v5" && !process.env.HQPCB_CLI,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-point-arc-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const output = new Map<string, string[]>();
    for (const kind of ["arc", "circle"] as const) {
      const kicadPath = path.join(dir, kind + ".kicad_pcb");
      const hqpcbxPath = path.join(dir, kind + ".hqpcbx");
      fs.writeFileSync(kicadPath, fixture(kind));
      if (route === "lite") convertKicadForGerber({ kicadPath, hqpcbxPath, refillZones: false });
      else execFileSync(process.env.HQPCB_CLI!, ["convert", kicadPath, hqpcbxPath], { timeout: 120000 });
      const project = loadProject(hqpcbxPath);
      const circles = project.rows("graphic_path").filter(r => Number(r.source_shape_type) === 4);
      assert.equal(circles.length, 3);
      assert.ok(circles.every(r => Number(r.width_mm) === 2 && Number(r.height_mm) === 2));
      const segments = project.rows("graphic_path_segment");
      assert.equal(segments.filter(r => Number(r.radius_mm) === 1).length, 3);
      // 正常三点弧仍在，不能把非退化弧统一替换为端帽或圆。
      assert.equal(segments.filter(r => Number(r.radius_mm) > 1).length, 1);
      assert.ok(circles.every(r => !r.raw_geom_json && !r.fill_options_json));
      // 正极性图形的绘制次序可不同，比较正式几何，不把序列化顺序当成差异。
      const fields = ["source_shape_type", "layer_id", "origin_x_mm", "origin_y_mm",
        "width_mm", "height_mm", "line_width_mm", "is_closed"];
      const segmentFields = ["segment_type", "x1_mm", "y1_mm", "x2_mm", "y2_mm",
        "cx_mm", "cy_mm", "radius_mm", "clockwise"];
      output.set(kind, project.rows("graphic_path").map(r => JSON.stringify([
        fields.map(k => r[k] ?? null),
        segments.filter(s => s.graphic_path_id === r.id)
          .sort((a, b) => Number(a.seq_no) - Number(b.seq_no))
          .map(s => segmentFields.map(k => s[k] ?? null)),
      ])).sort());
      const copper = projectToGerberFiles(project).files.filter(f => f.name.startsWith("Copper"));
      assert.equal(copper.length, 2);
      assert.ok(copper.every(f => /D0[13]\*/.test(f.data.toString())));
    }
    assert.deepEqual(output.get("arc"), output.get("circle"));
  });
}
