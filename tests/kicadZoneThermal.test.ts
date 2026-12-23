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
import { thermalSpacingResolver } from "../src/service/copper/gapRules";
import { runDrcSameNet } from "../src/service/drc/DrcDiffCheck";
import { CopperSource } from "../src/service/copper/source";

/** 正式文件导入；同一铜区包含通孔焊盘、贴片焊盘和过孔，所有坐标单位为 mm。 */
function imported(t: TestContext, mode: string, fill: string, padRules = "") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lite-zone-thermal-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const kicadPath = path.join(dir, "board.kicad_pcb"), hqpcbxPath = path.join(dir, "board.hqpcbx");
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup) (net 1 "GND")
    (footprint "Fixture" (layer "F.Cu") (at 0 0)
      (pad "1" thru_hole circle (at 4 4) (size 1 1) (drill 0.5) (layers "*.Cu" "*.Mask") (net 1 "GND") ${padRules})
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

test("KiCad 通孔热连接继承同网间距并保留桥宽，贴片与过孔保持直连", async t => {
  const db = imported(t, "thru_hole_only", "(fill yes (thermal_gap 0.5) (thermal_bridge_width 0.4))");
  await ClipperRuntime.load();
  const batch = new CopperBatch(), [zone] = batch.list(db);
  const prepared = new CopperFillSvc().prepare(db, zone.id);
  // 源间隙保留供追溯，实际热桥改用约束器的同网间距，桥宽继续来自源规则。
  assert.equal(prepared.plan.thermals?.length, 1);
  assert.equal(prepared.rules.values.thermal.gap_mm, 0.5);
  assert.equal(prepared.plan.thermals![0].gap, 200000);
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
  assert.equal(math.contains(serial.curves, { x: 4650000, y: -4000000 }), false);
  assert.equal(math.contains(serial.curves, { x: 8000000, y: -4000000 }), true);
  assert.equal(math.contains(serial.curves, { x: 12000000, y: -4000000 }), true);
});

test("KiCad 未写连接模式时采用热连接，间隙继承约束器而桥宽保留缺省", async t => {
  // connect_pads 只有 clearance 子项时仍是 KiCad 默认热连接，不能据空原子推断直连。
  const db = imported(t, "", "(fill yes)");
  await ClipperRuntime.load();
  const [zone] = new CopperBatch().list(db), { plan } = new CopperFillSvc().prepare(db, zone.id);
  assert.deepEqual(plan.thermals!.map(item => [item.pattern, item.gap, item.width]).sort(),
    [["diag", 200000, 500000], ["ortho", 200000, 500000]]);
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

test("改同网约束后重铺跟随新间隙，DRC 检出旧铜面，来源参数保持不变", async t => {
  const db = imported(t, "thru_hole_only", "(fill yes (thermal_gap 0.5) (thermal_bridge_width 0.4))",
    "(thermal_gap 0.75) (thermal_bridge_width 0.22)");
  await ClipperRuntime.load();
  const batch = new CopperBatch(), svc = new CopperFillSvc(), [zone] = batch.list(db);
  const raw = () => ({ zone: db.prepare("SELECT raw_geom_json FROM copper_pour WHERE id=?").get(zone.id)!.raw_geom_json,
    pins: db.prepare("SELECT raw_pin_obj FROM symbol_pin_def ORDER BY id").all() });
  const source = raw(), initial = svc.prepare(db, zone.id), math = new CurveMath();
  assert.deepEqual(initial.plan.thermals!.map(p => [p.pattern, p.gap, p.width, p.min, p.max]),
    [["diag", 200000, 220000, 0, 4]]);
  assert.match(JSON.stringify(source.pins), /thermalGapMm/);
  assert.ok(source.pins.some(row => JSON.parse(String(row.raw_pin_obj)).thermalGapMm === 0.75));
  batch.run(db, [zone.id]);
  assert.equal(runDrcSameNet(db).rows.length, 0);
  assert.equal(math.contains(new CopperSource().read(db, zone.id, "ACTUAL").curves,
    { x: 4850000, y: -4000000 }), true);
  // 只调整当前网络所绑定的同网矩阵，不修改铜区或焊盘元数据。
  const binding = db.prepare("SELECT samenetspace FROM constraint_net WHERE id=?").get(initial.net)!.samenetspace;
  db.prepare("UPDATE designrule_space SET space=0.5 WHERE rulename=? AND layer=? AND object1=2 AND object2=7")
    .run(binding, initial.layer);
  assert.ok(runDrcSameNet(db).rows.some(row => row.ruleValue === "0.5000"));
  const next = svc.prepare(db, zone.id);
  assert.deepEqual(next.plan.thermals!.map(p => [p.pattern, p.gap, p.width, p.min, p.max]),
    [["diag", 500000, 220000, 0, 4]]);
  batch.run(db, [zone.id]);
  assert.equal(runDrcSameNet(db).rows.length, 0);
  assert.equal(math.contains(new CopperSource().read(db, zone.id, "ACTUAL").curves,
    { x: 4850000, y: -4000000 }), false);
  // 发布诊断可以更新，来源间隙及源规则快照必须逐值保留。
  const after = raw(), options = (text: unknown) => {
    const { fill_state, fill_diagnostic, last_fill_revision, ...values } = JSON.parse(String(text));
    return values;
  };
  assert.deepEqual(options(after.zone), { ...options(source.zone), priority_geometry: "base" });
  assert.deepEqual(after.pins, source.pins);
});

test("热连接按网络、网类、全局继承并区分层和对象类型，铜区间距不覆盖", async t => {
  const db = imported(t, "", "(fill yes (thermal_gap 0.5) (thermal_bridge_width 0.4))", "(thermal_gap 0.75)");
  await ClipperRuntime.load();
  const [zone] = new CopperBatch().list(db), svc = new CopperFillSvc(), first = svc.prepare(db, zone.id);
  db.exec(`INSERT INTO constraint_net_class(name,samenetspace) VALUES('Power','ClassSame');
    INSERT OR REPLACE INTO "global"(id,value) VALUES(18,'BoardSame');`);
  db.prepare("UPDATE constraint_net SET samenetspace='Default',netclass='Power' WHERE id=?").run(first.net);
  for (const [name, base] of [["BoardSame", 0.1], ["ClassSame", 0.3], ["NetSame", 0.5]] as const)
    for (const layer of [0, 1]) for (const type of [3, 6, 7])
      db.prepare("INSERT INTO designrule_space(rulename,layer,object1,object2,space) VALUES(?,?,?,2,?)")
        .run(name, layer, type, base + layer * 0.1 + (type === 6 ? 0.02 : type === 3 ? 0.04 : 0));
  const viaId = String(db.prepare("SELECT CAST(id AS TEXT) AS id FROM via").get()!.id);
  db.prepare('INSERT OR REPLACE INTO "global"(id,value) VALUES(30,?)').run(JSON.stringify({ version: 1,
    via_connections: { [viaId]: { zoneConnection: "thermal", thermalGapMm: 0.85, thermalWidthMm: 0.18 } } }));
  const gaps = () => svc.prepare(db, zone.id).plan.thermals!.map(p => [p.pattern, p.gap, p.width]);
  assert.deepEqual(gaps(), [["diag", 300000, 400000], ["ortho", 320000, 400000], ["diag", 340000, 180000]]);
  new CopperBatch().run(db, [zone.id]);
  db.exec("UPDATE designrule_space SET space=0.6 WHERE rulename='ClassSame' AND layer=0 AND object1=7");
  assert.ok(runDrcSameNet(db).rows.some(row => row.ruleValue === "0.6000"));
  db.prepare("UPDATE constraint_net SET samenetspace='NetSame' WHERE id=?").run(first.net);
  assert.deepEqual(gaps(), [["diag", 500000, 400000], ["ortho", 520000, 400000], ["diag", 540000, 180000]]);
  db.prepare("UPDATE copper_pour SET layer_id=1 WHERE id=?").run(zone.id);
  assert.deepEqual(gaps(), [["diag", 600000, 400000], ["diag", 640000, 180000]]);
  db.prepare("UPDATE constraint_net_class SET samenetspace='-' WHERE name='Power'").run();
  db.prepare("UPDATE constraint_net SET samenetspace='default' WHERE id=?").run(first.net);
  assert.deepEqual(gaps(), [["diag", 200000, 400000], ["diag", 240000, 180000]]);
});

test("零同网间距有效，非法或冲突矩阵同时阻止重铺和 DRC", async t => {
  const db = imported(t, "thru_hole_only", "(fill yes (thermal_gap 0.5) (thermal_bridge_width 0.4))");
  await ClipperRuntime.load();
  const batch = new CopperBatch(), [zone] = batch.list(db), svc = new CopperFillSvc();
  batch.run(db, [zone.id]);
  const { net, layer } = svc.prepare(db, zone.id);
  const name = db.prepare("SELECT samenetspace FROM constraint_net WHERE id=?").get(net)!.samenetspace;
  const update = db.prepare("UPDATE designrule_space SET space=? WHERE rulename=? AND layer=? AND object1=2 AND object2=7");
  // 先生成小于 DRC 缺省 0.2 mm 的有效间隙，验证零规则没有被缺省值重新放大。
  update.run(0.05, name, layer);
  batch.run(db, [zone.id]);
  update.run(0, name, layer);
  assert.equal(svc.prepare(db, zone.id).plan.thermals![0].gap, 0);
  assert.equal(runDrcSameNet(db).rows.length, 0);
  for (const value of [-1, 2148, "invalid"]) {
    update.run(value, name, layer);
    // 普通铺铜和热连接都读取当前矩阵；基准解析可能先于热连接对象格报错。
    assert.throws(() => svc.prepare(db, zone.id), /(?:铜区基准间距|同网间距)无效/);
    assert.throws(() => runDrcSameNet(db), /同网间距无效/);
  }
  update.run(0.2, name, layer);
  db.prepare("INSERT INTO designrule_space(rulename,layer,object1,object2,space) VALUES(?,?,7,2,0.3)").run(name, layer);
  assert.throws(() => thermalSpacingResolver(db, net, layer)(7), /同网间距无效/);
  assert.throws(() => runDrcSameNet(db), /同网间距无效/);
});
