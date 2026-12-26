import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadProject } from "../orm";
import { convertKicadPcbToHqpcbx } from "../src/kicad";

/** HPDP-3272：封装位号在相邻器件上下两侧时都须落入丝印层。 */
test("KiCad visible footprint references keep Newstroke identity and coordinates", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-refdes-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "references.kicad_pcb");
  const output = path.join(dir, "references.hqpcbx");
  // 两排电阻和 LED 的位号分别在器件外侧与中间；不可由封装本体框裁掉。
  const refs = [
    ["R303", 10, 10, -1.85],
    ["R304", 10, 13.81, -1.85],
    ["D301", 16, 10, 2.05],
    ["D302", 16, 13.81, 2.05],
  ] as const;
  const footprint = (ref: string, x: number, y: number, offset: number) => `
    (footprint "RefTest" (layer "F.Cu") (at ${x} ${y})
      (property "Reference" "${ref}" (at 0 ${offset} 0) (layer "F.SilkS")
        (effects (font (size 0.6 0.6) (thickness 0.15)))))`;
  fs.writeFileSync(source, `(kicad_pcb (version 20241229) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user))
    (setup) ${refs.map(([ref, x, y, offset]) => footprint(ref, x, y, offset)).join("")})`);
  convertKicadPcbToHqpcbx({ kicadPath: source, hqpcbxPath: output });
  const labels = loadProject(output).rows("graphic_label")
    .filter((row) => row.layer_id === "1004" && row.is_designator === "1");
  assert.deepEqual(labels.map((row) => row.text).sort(), refs.map(([ref]) => ref).sort());
  for (const [ref, x, y, offset] of refs) {
    const label = labels.find((row) => row.text === ref)!;
    // 显式字体字段让 V5 和独立消费端无需猜测 StrokeSans 的来源。
    assert.equal(label.font_family, "StrokeNewstroke");
    assert.equal(label.stroke_font, "newstroke");
    assert.equal(Number(label.origin_x_mm), x * 1e6);
    assert.equal(Number(label.origin_y_mm), -(y + offset) * 1e6);
  }
});
