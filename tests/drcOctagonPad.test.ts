import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { convertKicadPcbToHqpcbx } from "../src/kicad";
import { openHqpcbxText } from "../orm/openHqpcbxProject";
import { loadConductors, runDrcDiffNet } from "../src/service/drc/DrcDiffCheck";

for (const angle of [0, 30, 90, 270]) {
  for (const shape of ["octagon", "octagonal"]) {
    test(`${shape} 焊盘 ${angle}° 按切角轮廓检查，并保留真实间距违例`, t => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-octagon-drc-"));
      t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
      const kicadPath = path.join(tmp, "pad.kicad_pcb");
      const hqpcbxPath = path.join(tmp, "pad.hqpcbx");
      const w = 3, h = 2;
      // 局部坐标：八边形右上切角之外的矩形角附近。
      const lx = 1.45, ly = 0.95;
      // KiCad 导入时会翻转角度，板坐标 Y 向上。
      const rad = angle * Math.PI / 180;
      const x = 10 + lx * Math.cos(rad) - ly * Math.sin(rad);
      const y = -10 + lx * Math.sin(rad) + ly * Math.cos(rad);
      fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
        (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup)
        (net 1 "PAD") (net 2 "OTHER")
        (footprint "Test" (layer "F.Cu") (at 10 10)
          (property "Reference" "U1" (at 0 0) (layer "F.Fab"))
          (pad "1" smd rect (at 0 0 ${angle}) (size ${w} ${h})
            (layers "F.Cu") (net 1 "PAD")))
        (segment (start ${x} ${-y}) (end ${x + 0.001} ${-y}) (width 0.02) (layer "F.Cu") (net 2 "OTHER")))`);
      convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
      const opened = openHqpcbxText(fs.readFileSync(hqpcbxPath, "utf8"));
      assert.ok(opened.ok && opened.database, opened.detail);
      const db = opened.database;
      t.after(() => db.close());

      assert.equal(runDrcDiffNet(db).rows.length, 1);
      db.prepare("UPDATE pad_geometry SET shape_class = ?").run(shape);
      const pin = loadConductors(db).items.find(i => i.objectType === "SMD Pin");
      assert.ok(pin);
      assert.equal(pin.shape.parts[0].rings[0].length, 8);
      assert.deepEqual(runDrcDiffNet(db).rows, []);

      // 将异网走线移到焊盘实际边上，仍应报告零间距。
      const ex = 10 + (w / 2) * Math.cos(rad);
      const ey = -10 + (w / 2) * Math.sin(rad);
      db.prepare("UPDATE trace_segment SET x1_mm=?, y1_mm=?, x2_mm=?, y2_mm=?")
        .run(Math.round(ex * 1e6), Math.round(ey * 1e6), Math.round(ex * 1e6 + 1000), Math.round(ey * 1e6));
      const rows = runDrcDiffNet(db).rows;
      assert.equal(rows.length, 1);
      assert.equal(rows[0].actualValue, "0.0000");

      db.prepare("UPDATE pad_geometry SET shape_class = 'rect'").run();
      const rect = loadConductors(db).items.find(i => i.objectType === "SMD Pin");
      assert.equal(rect.shape.parts[0].rings[0].length, 4);
    });
  }
}
