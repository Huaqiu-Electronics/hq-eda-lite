import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { convertKicadPcbToHqpcbx } from "../src/kicad";
import { openHqpcbxText } from "../orm/openHqpcbxProject";
import { mechanicalGap } from "../src/service/copper/gapRules";
import { DatabaseSync } from "node:sqlite";
import { CopperBatch } from "../src/service/copper/batch";
import { CopperFillSvc } from "../src/service/copper/fillService";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";
import { CurveMath } from "../src/geometry/curveMath";

/** 平移 007 的 J1 槽形焊盘与定位孔，保留源板间距和最小铜宽。 */
async function preview(t: TestContext, holeY = 4.47, native = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lite-drill-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const kicadPath = path.join(dir, "a.kicad_pcb"), hqpcbxPath = path.join(dir, "a.hqpcbx");
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup (min_copper_edge_clearance 0.2))
    (net 1 "GND")
    (footprint "J" (layer "F.Cu") (at 0 0)
      (pad "" np_thru_hole circle (at 6.43 ${holeY}) (size 0.65 0.65) (drill 0.65) (layers "*.Cu" "*.Mask"))
      (pad "" np_thru_hole oval (at 10 2 90) (size 0.6 1.6) (drill oval 0.6 1.6) (layers "*.Cu" "*.Mask"))
      (pad "1" thru_hole oval (at 5 5) (size 1 2.1) (drill oval 0.6 1.7) (layers "*.Cu" "*.Mask") (net 1 "GND"))
      (pad "2" thru_hole oval (at 10 6) (size 1.7 1.7) (drill 1) (layers "*.Cu" "*.Mask") (net 1 "GND")))
    (zone (net 1) (layer "B.Cu") (min_thickness 0.25) (connect_pads (clearance 0.254))
      (fill yes (thermal_gap 0.5) (thermal_bridge_width 0.5))
      (polygon (pts (xy 0 0) (xy 14 0) (xy 14 10) (xy 0 10)))))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const opened = openHqpcbxText(fs.readFileSync(hqpcbxPath, "utf8"));
  assert.ok(opened.ok && opened.database, opened.detail);
  const db = opened.database;
  t.after(() => db.close());
  await ClipperRuntime.load();
  // 本夹具测定位孔与 0.5 mm 热隔离带的交互，间隙通过正式同网矩阵提供。
  db.exec(`INSERT INTO designrule_space(object1,object2,space,layer,rulename)
    VALUES(2,7,0.5,0,'DrillThermal'),(2,7,0.5,1,'DrillThermal');
    UPDATE constraint_net SET samenetspace='DrillThermal'`);
  // 仅移除铜区来源，验证复用导入封装的原生铜区不会启用新行为。
  if (native) db.exec("UPDATE copper_pour SET properties_json=json_set(properties_json,'$.fill_options_json',json_remove(properties_json->>'$.fill_options_json','$.source_kicad') || '')");
  const result = new CopperFillSvc().preview(db, new CopperBatch().list(db)[0].id);
  const math = new CurveMath();
  const copper = (x: number, y: number) => math.contains(result.curves, { x: x * 1e6, y: -y * 1e6 });
  return { copper, plan: result.prepared.plan, counts: result.report.thermal.map(item => item.count) };
}

test("定位孔切掉桥边时撤销不足规定宽度的桥，旋转长槽按短轴和长轴分别避让", async t => {
  const { copper, plan, counts } = await preview(t);
  assert.deepEqual(counts, [4, 4]);
  assert.deepEqual(plan.obstacles.filter(o => o.mechanical).map(o => o.clearance), [200000, 200000]);
  // KiCad 0.254 mm 只保留为来源；孔半径 0.325 mm 加 DesignRule 0.2 mm，探测内外两侧。
  assert.ok(!copper(6.43, 4.47) && !copper(6.43, 3.94) && copper(6.43, 3.92));
  // 槽旋转 90° 后长轴沿 X，若用外接圆避让，短轴方向的探针会错误落在空白区。
  assert.ok(!copper(10.95, 2) && copper(10, 2.6));
  assert.ok(!copper(5.8, 5.1));
});

test("KiCad 盘内桥延伸至钻孔边界，长槽与圆孔本身不铺铜", async t => {
  // 铜区 through=diag：沿对角桥检查盘内搭接，同时钻孔中心保持无铜。
  const { copper } = await preview(t, 3);
  assert.ok(copper(5.3, 5.2) && !copper(5.2, 5));
  assert.ok(copper(10.4, 6.4) && !copper(10.2, 6.2));
  assert.ok(!copper(5, 5) && !copper(10, 6));
});

test("孔侵入过深时不接受不足最小铜宽的桥", async t => {
  const { counts } = await preview(t, 4.9);
  assert.deepEqual(counts, [4, 4]);
});

test("无 KiCad 来源的铜区仍按原生盘边搭接方式生成", async t => {
  const { plan, copper } = await preview(t, 4.47, true);
  // 来源只控制热桥搭接方式；机械孔在原生铜区也必须避让。
  assert.deepEqual(plan.obstacles.filter(o => o.mechanical).map(o => o.clearance), [200000, 200000]);
  assert.ok(!plan.thermals?.some(p => p.kicadDrill));
  assert.ok(!copper(10.6, 6.4) && copper(10.8, 6.6));
});

test("独立机械孔间距按来源单位转换，造型附加值只计一次", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec('CREATE TABLE "global" (id INTEGER PRIMARY KEY, value TEXT)');
  const setRule = (amount: number) => db.prepare('INSERT OR REPLACE INTO "global" VALUES(30,?)').run(
    JSON.stringify({ source_allegro: { unit_to_mm: 0.0254,
      design_values: { Mechanical_Drill_Hole_to_Line_Spacing: amount } } }));
  setRule(5);
  assert.equal(mechanicalGap(db, 1, 0, 250000, { source_allegro_rules: { through_oversize_mm: 0.02 } }), 147000);
  setRule(-1);
  assert.throws(() => mechanicalGap(db, 1, 0), /机械钻孔间距无效/);
});
