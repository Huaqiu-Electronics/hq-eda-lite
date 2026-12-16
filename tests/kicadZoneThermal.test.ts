import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { convertKicadPcbToHqpcbx } from "../src/kicad";
import { openHqpcbxText } from "../orm/openHqpcbxProject";
import { CopperBatch } from "../src/service/copper/batch";
import { CopperFillSvc } from "../src/service/copper/fillService";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";
import { CurveMath } from "../src/geometry/curveMath";
import { computeCopperLayers } from "../src/service/copper/layerParallel";
import { parseKicadSexpr } from "../src/kicad/sexp";
import { readZoneThermal } from "../src/kicad/zoneRules";

/** 正式文件导入；同一铜区包含通孔焊盘、贴片焊盘和过孔，所有坐标单位为 mm。 */
function imported(t: TestContext, mode: string, fill: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lite-zone-thermal-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const kicadPath = path.join(dir, "board.kicad_pcb"), hqpcbxPath = path.join(dir, "board.hqpcbx");
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup) (net 1 "GND")
    (footprint "Fixture" (layer "F.Cu") (at 0 0)
      (pad "1" thru_hole circle (at 4 4) (size 1 1) (drill 0.5) (layers "*.Cu" "*.Mask") (net 1 "GND"))
      (pad "2" smd rect (at 8 4) (size 1 1) (layers "F.Cu" "F.Mask") (net 1 "GND")))
    (via (at 12 4) (size 1) (drill 0.5) (layers "F.Cu" "B.Cu") (net 1))
    (zone (net 1) (net_name "GND") (layer "F.Cu") (min_thickness 0.1)
      (connect_pads ${mode} (clearance 0.2)) ${fill}
      (polygon (pts (xy 0 0) (xy 16 0) (xy 16 8) (xy 0 8))))))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const opened = openHqpcbxText(fs.readFileSync(hqpcbxPath, "utf8"));
  assert.ok(opened.ok && opened.database, opened.detail);
  t.after(() => opened.database!.close());
  return opened.database;
}

test("KiCad 通孔专用热连接保留间隙和桥宽，贴片与过孔保持直连", async t => {
  const db = imported(t, "thru_hole_only", "(fill yes (thermal_gap 0.5) (thermal_bridge_width 0.4))");
  await ClipperRuntime.load();
  const batch = new CopperBatch(), [zone] = batch.list(db);
  const prepared = new CopperFillSvc().prepare(db, zone.id);
  // 嵌套毫米值必须进入实际热桥计划，不能只存在于源规则文本中。
  assert.equal(prepared.plan.thermals?.length, 1);
  assert.equal(prepared.plan.thermals![0].gap, 500000);
  assert.equal(prepared.plan.thermals![0].width, 400000);
  assert.deepEqual(prepared.plan.contacts!.map(item => [item.kind, item.connection.pattern]).sort(),
    [["smd", "full"], ["through", "diag"], ["via", "full"]]);
  const serial = new CopperFillSvc().fill(prepared, new Map());
  // 工作线程必须继承相同的连接规则与制造尺寸，不能恢复为全直连。
  const parallel = await computeCopperLayers([prepared], new Map());
  assert.deepEqual(parallel.get(zone.id)!.curves, serial.curves);
  assert.equal(serial.report.thermal[0].count, 4);
  // 直连本体保留，热焊盘本体不重复写进动态铜，轴向间隙不能被普通铜填满。
  const math = new CurveMath();
  assert.equal(math.contains(serial.curves, { x: 4000000, y: -4000000 }), false);
  assert.equal(math.contains(serial.curves, { x: 4800000, y: -4000000 }), false);
  assert.equal(math.contains(serial.curves, { x: 8000000, y: -4000000 }), true);
  assert.equal(math.contains(serial.curves, { x: 12000000, y: -4000000 }), true);
});

test("KiCad 未写连接模式时采用热连接，缺省尺寸为 0.5 mm", async t => {
  // connect_pads 只有 clearance 子项时仍是 KiCad 默认热连接，不能据空原子推断直连。
  const db = imported(t, "", "(fill yes)");
  await ClipperRuntime.load();
  const [zone] = new CopperBatch().list(db), { plan } = new CopperFillSvc().prepare(db, zone.id);
  assert.deepEqual(plan.thermals!.map(item => [item.pattern, item.gap, item.width]).sort(),
    [["diag", 500000, 500000], ["ortho", 500000, 500000]]);
  assert.ok(plan.contacts!.some(item => item.kind === "via" && item.connection.pattern === "full"));
});

for (const mode of ["yes", "no"]) test(`KiCad ${mode} 焊盘连接不改变过孔连接`, async t => {
  const db = imported(t, mode, "(fill yes)");
  await ClipperRuntime.load();
  const [zone] = new CopperBatch().list(db), { plan } = new CopperFillSvc().prepare(db, zone.id);
  assert.equal(plan.thermals?.length ?? 0, 0);
  // no 只禁止焊盘连接；过孔仍是同网物理导体。
  assert.equal(plan.contacts!.find(item => item.kind === "via")!.connection.pattern, "full");
  assert.ok(plan.contacts!.filter(item => item.kind !== "via").every(item => item.connection.pattern === (mode === "yes" ? "full" : "none")));
});

test("KiCad 非法热连接参数在导入时拒绝，不能静默转为直连", () => {
  for (const text of ["(connect_pads invalid)", "(fill (thermal_gap -1))", "(fill (thermal_bridge_width invalid))"])
    assert.throws(() => readZoneThermal(parseKicadSexpr(`(zone ${text})`)), /KiCad zone .*无效/);
});
