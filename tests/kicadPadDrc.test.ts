import { ClipperRuntime } from "../src/geometry/clipperRuntime";
import { CopperBatch } from "../src/service/copper/batch";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { convertKicadPcbToHqpcbx } from "../src/kicad";
import { openHqpcbxText } from "../orm/openHqpcbxProject";
import { runDrcDiffNet } from "../src/service/drc/DrcDiffCheck";

// 以真实 KiCad 文件走完整导入和 DRC，避免直接给计算函数传入预先修正的角度。
for (const shape of ["rect", "roundrect", "oval"]) {
  for (const angle of [45, -45]) {
    test(`KiCad ${shape} ${angle}° 只报告长轴上的异网走线`, t => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-pad-drc-"));
      t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
      const kicadPath = path.join(tmp, "pad.kicad_pcb");
      const hqpcbxPath = path.join(tmp, "pad.hqpcbx");
      // KiCad 的 Y 轴向下。+45° 长轴经过 (11,9)，-45° 则经过 (11,11)。
      fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
        (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup)
        (net 1 "PAD") (net 2 "UP") (net 3 "DOWN")
        (footprint "Test" (layer "F.Cu") (at 10 10)
          (property "Reference" "U1" (at 0 0) (layer "F.Fab"))
          (pad "1" smd ${shape} (at 0 0 ${angle}) (size 4 0.5)
            (layers "F.Cu") (roundrect_rratio 0.2) (net 1 "PAD")))
        (segment (start 11 9) (end 11.05 9) (width 0.1) (layer "F.Cu") (net 2))
        (segment (start 11 11) (end 11.05 11) (width 0.1) (layer "F.Cu") (net 3)))`);
      convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
      const opened = openHqpcbxText(fs.readFileSync(hqpcbxPath, "utf8"));
      assert.ok(opened.ok && opened.database, opened.detail);
      const db = opened.database;
      t.after(() => db.close());
      const { rows } = runDrcDiffNet(db);
      // 同时核对数量与网络，防止因跳过焊盘而掩盖真实零间距。
      assert.equal(rows.length, 1);
      assert.equal(rows[0].actualValue, "0.0000");
      assert.deepEqual([rows[0].netA, rows[0].netB].sort(), [angle > 0 ? "UP" : "DOWN", "PAD"].sort());
    });
  }
}

test("KiCad 斜放焊盘能检出真实铜皮重叠，完整重铺后恢复间距", async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-pad-pour-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "pour.kicad_pcb");
  const hqpcbxPath = path.join(tmp, "pour.hqpcbx");
  // 源填充故意覆盖右上方的长轴。BASE 是整个矩形，重铺时应沿真实焊盘避让。
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup)
    (net 1 "PAD") (net 2 "GND")
    (footprint "Test" (layer "F.Cu") (at 10 10)
      (property "Reference" "U1" (at 0 0) (layer "F.Fab"))
      (pad "1" smd rect (at 0 0 45) (size 4 0.5) (layers "F.Cu") (net 1 "PAD")))
    (zone (net 2) (net_name "GND") (layer "F.Cu")
      (polygon (pts (xy 5 5) (xy 15 5) (xy 15 15) (xy 5 15)))
      (filled_polygon (layer "F.Cu") (pts (xy 11 9) (xy 11.1 9) (xy 11 9.1)))))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const opened = openHqpcbxText(fs.readFileSync(hqpcbxPath, "utf8"));
  assert.ok(opened.ok && opened.database, opened.detail);
  const db = opened.database;
  t.after(() => db.close());
  const before = runDrcDiffNet(db);
  assert.equal(before.rows.length, 1);
  assert.match(before.rows[0].object, /Copper:/);
  assert.equal(before.rows[0].actualValue, "0.0000");
  await ClipperRuntime.load();
  const batch = new CopperBatch();
  const [result] = batch.run(db, batch.list(db).map(z => z.id));
  // 铜面仍有一个岛和一个避让孔，排除空铜导致的假通过。
  assert.equal(result.islands, 1);
  assert.equal(result.holes, 1);
  assert.equal(runDrcDiffNet(db).rows.length, 0);
});

