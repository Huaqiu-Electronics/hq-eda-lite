import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { convertKicadPcbToHqpcbx } from "../src/kicad";
import { openHqpcbxText } from "../orm/openHqpcbxProject";
import { CopperBatch } from "../src/service/copper/batch";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";
import { runDrcDiffNet } from "../src/service/drc/DrcDiffCheck";
import { CopperSource } from "../src/service/copper/source";
import { computeCopperLayers } from "../src/service/copper/layerParallel";
import { CopperOptions } from "../src/service/copper/options";
import { CopperFillSvc } from "../src/service/copper/fillService";
import { applyAdditionalRules, readAdditionalRules } from "../src/service/additionalDesignRules";
import { applySpacingRules, readSpacingRules } from "../src/service/spacingRules";
import { copperBoardGap } from "../src/service/copper/gapRules";
import { DesignRuleObjectType as Type } from "../src/service/DesignRuleService";

/** 每项用例独立建板，释放数据库后再清理本项临时目录。坐标和铜宽单位为 mm。 */
function imported(t: TestContext, zones: string, setup = "") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lite-kicad-priority-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const kicadPath = path.join(dir, "board.kicad_pcb"), hqpcbxPath = path.join(dir, "board.hqpcbx");
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20260101) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup ${setup})
    (net 1 "GND") (net 2 "VCC") ${zones})`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const opened = openHqpcbxText(fs.readFileSync(hqpcbxPath, "utf8"));
  assert.ok(opened.ok && opened.database, opened.detail);
  t.after(() => opened.database!.close());
  return opened.database;
}

test("KiCad 高区默认保留 BASE，占位配方显式改为 ACTUAL 时才释放空域", async t => {
  const db = imported(t, `
    (zone (net 2) (net_name "VCC") (layer "F.Cu") (priority 5) (min_thickness 20)
      (polygon (pts (xy 0 0) (xy 10 0) (xy 10 10) (xy 0 10))))
    (zone (net 1) (net_name "GND") (layer "F.Cu") (min_thickness 0.1)
      (polygon (pts (xy 2 2) (xy 8 2) (xy 8 8) (xy 2 8)))))`);
  await ClipperRuntime.load();
  const batch = new CopperBatch(), zones = batch.list(db);
  const rows = db.prepare("SELECT properties_json->>'$.fill_options_json' AS options FROM copper_pour").all();
  for (const row of rows) assert.equal(JSON.parse(String(row.options)).priority_geometry, "base");
  const results = batch.run(db, zones.map(z => z.id));
  assert.deepEqual(results.map(r => r.islands), [0, 0]);
  db.exec("UPDATE copper_pour SET properties_json=json_set(properties_json,'$.fill_options_json',json_set(properties_json->>'$.fill_options_json','$.priority_geometry','actual') || '')");
  assert.equal(batch.run(db, [zones[1].id])[0].islands, 1);
  assert.equal(runDrcDiffNet(db).rows.length, 0);
});

test("KiCad 部分填充仍由 BASE 预留被最小铜宽移除的高区窄臂", async t => {
  const db = imported(t, `
    (zone (net 2) (net_name "VCC") (layer "F.Cu") (priority 5) (min_thickness 0.8)
      (polygon (pts (xy 0 0) (xy 4 0) (xy 4 1.8) (xy 10 1.8)
        (xy 10 2.2) (xy 4 2.2) (xy 4 4) (xy 0 4))))
    (zone (net 1) (net_name "GND") (layer "F.Cu") (min_thickness 0.1)
      (polygon (pts (xy 6 1.8) (xy 9 1.8) (xy 9 2.2) (xy 6 2.2)))))`);
  await ClipperRuntime.load();
  const batch = new CopperBatch(), zones = batch.list(db);
  const results = batch.run(db, zones.map(z => z.id));
  assert.deepEqual(results.map(r => r.islands), [1, 0]);
  // 规则随纯值计划进入分层 worker，结果要与服务内同步计算逐顶点相同。
  const prepared = batch.prepare(db, zones.map(z => z.id));
  const parallel = await computeCopperLayers(prepared.sources, prepared.completed);
  for (const z of zones)
    assert.deepEqual(parallel.get(z.id)!.curves, new CopperSource().read(db, z.id, "ACTUAL").curves);
  assert.equal(runDrcDiffNet(db).rows.length, 0);
});

test("优先级占位规则保留原生缺省值并拒绝未知形状", () => {
  // 非法枚举必须在准备阶段失败，避免拼写错误静默恢复为整片边界占位。
  const options = new CopperOptions();
  assert.equal(options.read({ version: 1, fill_options_json: "{}" }).priorityGeometry, "base");
  assert.equal(options.read({ version: 1, fill_options_json: '{"priority_geometry":"actual"}' }).priorityGeometry, "actual");
  assert.throws(() => options.read({ version: 1, fill_options_json: '{"priority_geometry":"unknown"}' }), /占位形状无效/);
});

test("KiCad 已有填充的完整窄三角不被最小宽度开运算整体删除", async t => {
  const db = imported(t, `
    (segment (start 0.4 0.1) (end 1 0.1) (width 0.2) (layer "F.Cu") (net 1))
    (zone (net 1) (net_name "GND") (layer "F.Cu") (priority 54) (min_thickness 0.25)
      (polygon (pts (xy 0 0) (xy 0.25 0) (xy 0.25 0.25)))
      (filled_polygon (layer "F.Cu") (pts (xy 0 0) (xy 0.25 0) (xy 0.25 0.25))))
    (zone (net 1) (net_name "GND") (layer "F.Cu") (priority 46) (min_thickness 0.25)
      (polygon (pts (xy -0.5 -0.5) (xy 1 -0.5) (xy 1 1) (xy -0.5 1)))))`);
  await ClipperRuntime.load();
  const batch = new CopperBatch(), zones = batch.list(db);
  const prepared = batch.prepare(db, zones.map(zone => zone.id));
  const parallel = await computeCopperLayers(prepared.sources, prepared.completed);
  const results = batch.run(db, zones.map(zone => zone.id));
  // 来源填充证明整个小区是有意材料；不借邻区补宽，也不能把它整体删空。
  assert.deepEqual(results.map(result => result.islands), [1, 1]);
  for (const zone of zones)
    assert.deepEqual(parallel.get(zone.id)!.curves, new CopperSource().read(db, zone.id, "ACTUAL").curves);
  assert.equal(runDrcDiffNet(db).rows.length, 0);
});

test("KiCad 同优先级异网区按 UUID 降序排序，不依赖文件中的先后位置", async t => {
  const db = imported(t, `
    (zone (net 1) (net_name "GND") (layer "F.Cu")
      (uuid "00000000-0000-0000-0000-000000000001")
      (polygon (pts (xy 0 0) (xy 10 0) (xy 10 10) (xy 0 10))))
    (zone (net 2) (net_name "VCC") (layer "F.Cu")
      (uuid "00000000-0000-0000-0000-000000000002")
      (polygon (pts (xy 0 0) (xy 10 0) (xy 10 10) (xy 0 10)))))`);
  await ClipperRuntime.load();
  const batch = new CopperBatch(), zones = batch.list(db);
  const results = batch.run(db, zones.map(z => z.id));
  assert.equal(results[0].pourId, zones[1].id);
  assert.deepEqual(results.map(r => r.islands), [1, 0]);
  // 明确优先级仍优先于 UUID；本项仅覆盖源优先级相同的决胜规则。
  assert.equal(runDrcDiffNet(db).rows.length, 0);
});

/** 异网竖线把高区分为左右两块，左侧可选直连走线，右侧无接触。尺寸单位为 mm。 */
function dividedZone(fill: string, contact = true) {
  return `
    (segment (start 5 -1) (end 5 6) (width 0.4) (layer "F.Cu") (net 1))
    ${contact ? '(segment (start 1 2) (end 2 2) (width 0.2) (layer "F.Cu") (net 2))' : ""}
    (zone (net 2) (layer "F.Cu") (priority 3) (min_thickness 0.25) (fill yes ${fill})
      (polygon (pts (xy 0 0) (xy 10 0) (xy 10 5) (xy 0 5))))`;
}

/** 模拟宿主显式修改铜区规则。保留源快照、热连接和优先级，避免退化为普通原生区测试。 */
function setPolicy(db: ReturnType<typeof imported>, id: string, policy: string, area = 0) {
  db.prepare("UPDATE copper_pour SET properties_json=json_set(properties_json,'$.fill_options_json',json_set(properties_json->>'$.fill_options_json', '$.island_policy', ?, '$.min_island_area', ?) || '') WHERE id=?")
    .run(policy, area, id);
}

test("KiCad 同网过孔与 BASE 正面积搭接时保留 Full，旧布尔来源和新快照一致", async t => {
  const db = imported(t, `
    (via (at -0.1 2) (size 1) (drill 0.5) (layers "F.Cu" "B.Cu") (net 1))
    (zone (net 1) (layer "F.Cu") (min_thickness 0.1)
      (polygon (pts (xy 0 0) (xy 4 0) (xy 4 4) (xy 0 4))))`);
  await ClipperRuntime.load();
  const batch = new CopperBatch(), id = batch.list(db)[0].id;
  const { sources, completed } = batch.prepare(db, [id]);
  const output = (await computeCopperLayers(sources, completed)).get(id)!;
  assert.equal(output.report.full_contact_rejected, 0);
  assert.equal(output.curves.length, 1);
  // 旧工程的来源标记也不能绕过资格判定。
  db.prepare("UPDATE copper_pour SET properties_json=json_set(properties_json,'$.fill_options_json',json_set(properties_json->>'$.fill_options_json', '$.source_kicad', json('true')) || '') WHERE id=?").run(id);
  assert.equal(batch.run(db, [id])[0].report.full_contact_rejected, 0);
  assert.deepEqual(new CopperSource().read(db, id, "ACTUAL").curves, output.curves);
});

test("KiCad 高区去掉无接触铜岛后低区仍遵守 BASE 占位，预览与两条批次路径一致", async t => {
  const db = imported(t, dividedZone("") + `
    (zone (net 1) (layer "F.Cu") (min_thickness 0.25)
      (polygon (pts (xy 6 1) (xy 9 1) (xy 9 4) (xy 6 4))))`);
  await ClipperRuntime.load();
  const batch = new CopperBatch(), ids = batch.list(db).map(z => z.id);
  setPolicy(db, ids[0], "remove_unconnected");
  const prepared = batch.prepare(db, ids);
  const parallel = await computeCopperLayers(prepared.sources, prepared.completed);
  const results = batch.run(db, ids);
  assert.deepEqual(results.map(r => r.islands), [1, 0]);
  // 高区只保留带接触的左半边，但右半边仍属于优先级 BASE。
  assert.ok(parallel.get(ids[0])!.curves[0].outer.every(edge => edge.a.x < 5_000_000));
  for (const id of ids) {
    const saved = new CopperSource().read(db, id, "ACTUAL").curves;
    assert.deepEqual(parallel.get(id)!.curves, saved);
    assert.deepEqual(new CopperFillSvc().preview(db, id).curves, saved);
  }
  assert.equal(runDrcDiffNet(db).rows.length, 0);
});

for (const mode of ["", "0", "1", "2"]) {
  test(`KiCad 孤岛模式 ${mode || "缺省"} 只保存在来源快照，按宿主规则过滤`, async t => {
    const db = imported(t, dividedZone(mode ? `(island_removal_mode ${mode}) (island_area_min 25)` : ""));
    await ClipperRuntime.load();
    const batch = new CopperBatch(), id = batch.list(db)[0].id;
    const { rules, plan } = new CopperFillSvc().prepare(db, id);
    assert.equal(plan.islandMinArea, undefined);
    assert.equal(rules.values.source_kicad.file_version, 20260101);
    assert.deepEqual(rules.values.source_kicad.fill, mode
      ? ["fill", "yes", ["island_removal_mode", mode], ["island_area_min", "25"]] : ["fill", "yes"]);
    assert.equal(batch.run(db, [id])[0].islands, 2);
    // 右侧岛约 23 mm²；左侧连接岛在两种阈值下都必须保留。
    setPolicy(db, id, "remove_small", 25e12);
    assert.equal(batch.run(db, [id])[0].islands, 1);
    setPolicy(db, id, "remove_small", 20e12);
    assert.equal(batch.run(db, [id])[0].islands, 2);
  });
}

test("显式删除失连岛时 KiCad 整区无接触可发布空 ACTUAL", async t => {
  const db = imported(t, dividedZone("(island_removal_mode 0)", false));
  await ClipperRuntime.load();
  const batch = new CopperBatch(), id = batch.list(db)[0].id;
  assert.equal(batch.run(db, [id])[0].islands, 2);
  setPolicy(db, id, "remove_unconnected");
  const [result] = batch.run(db, [id]);
  assert.equal(result.islands, 0);
  assert.equal(result.report.islands?.removed, 2);
  assert.deepEqual(new CopperSource().read(db, id, "ACTUAL").curves, []);
});

test("同网邻区包围盒重叠不能豁免失连岛过滤", async t => {
  // 右侧铜未接触 x=12 的导体，邻区的 BASE 不能代替实体锚点。
  const db = imported(t, dividedZone("") + `
    (segment (start 11 2) (end 12 2) (width 0.2) (layer "F.Cu") (net 2))
    (zone (net 2) (layer "F.Cu")
      (polygon (pts (xy 8 1) (xy 13 1) (xy 13 4) (xy 8 4))))`);
  await ClipperRuntime.load();
  const batch = new CopperBatch();
  const ids = batch.list(db).map(z => z.id);
  setPolicy(db, ids[0], "remove_unconnected");
  const [high] = batch.run(db, ids);
  assert.equal(high.islands, 1);
  assert.equal(high.report.islands?.connected, 1);
  assert.equal(high.report.islands?.removed, 1);
});

for (const margin of [0, 0.35, 0.5]) {
  test(`KiCad 板边间距 ${margin} mm 同时限制底层外框和开槽`, async t => {
    // 用底层验证全板边距规则不会因数据库缺省层号为 0 而只在顶层生效。
    const db = imported(t, `
      (gr_rect (start 0 0) (end 20 20) (layer "Edge.Cuts") (fill no))
      (gr_rect (start 8 8) (end 12 12) (layer "Edge.Cuts") (fill no))
      (zone (net 1) (layer "B.Cu") (min_thickness 0.1)
        (polygon (pts (xy 0 0) (xy 20 0) (xy 20 20) (xy 0 20))))`,
      margin === 0.5 ? "" : `(min_copper_edge_clearance ${margin})`);
    await ClipperRuntime.load();
    const id = new CopperBatch().list(db)[0].id;
    const { curves } = new CopperFillSvc().preview(db, id);
    assert.equal(curves.length, 1);
    assert.equal(curves[0].holes.length, 1);
    // 额外构造余量小于 0.01 mm，约束上下界防止重复应用边距。
    const outside = Math.min(...curves[0].outer.map(e => e.a.x)) / 1e6;
    const slot = 8 - Math.min(...curves[0].holes[0].map(e => e.a.x)) / 1e6;
    for (const distance of [outside, slot]) assert.ok(distance >= margin && distance < margin + 0.01, String(distance));
  });
}

test("板级约束能读取 BigInt 工程，原生铜区和导入铜区都按实际层重铺", async t => {
  const db = imported(t, `
    (gr_rect (start 0 0) (end 10 10) (layer "Edge.Cuts") (fill no))
    (zone (net 1) (layer "B.Cu") (min_thickness 0.1)
      (polygon (pts (xy 0 0) (xy 10 0) (xy 10 10) (xy 0 10))))`);
  await ClipperRuntime.load();
  const id = new CopperBatch().list(db)[0].id;
  const board = readAdditionalRules(db, "board", false);
  // V5 插件编辑汇总单元格时更新全部命中记录，服务保留原层号与主键。
  const cells = board.rows.filter(r => r.a === Type.eBoardOutline && r.b === Type.eCopper);
  assert.deepEqual(cells.map(cell => cell.layerId).sort(), ["0", "1"]);
  assert.equal(Math.max(...cells.map(cell => cell.space)), 0.5);
  for (const cell of cells) cell.space = 0.33;
  const updated = applyAdditionalRules(db, "board", board);
  assert.equal(copperBoardGap(db, 0), 330000);
  assert.equal(copperBoardGap(db, 1), 330000);
  // 修改底层后汇总最大值不变，旧草稿仍必须失效。删除来源标签模拟普通铜区。
  db.exec("UPDATE copper_pour SET properties_json=json_set(properties_json,'$.fill_options_json',json_remove(properties_json->>'$.fill_options_json', '$.source_kicad') || '')");
  db.prepare("UPDATE designrule_space SET space=0.18 WHERE object1=? AND object2=? AND layer=1")
    .run(Type.eBoardOutline, Type.eCopper);
  assert.throws(() => applyAdditionalRules(db, "board", updated), /已变化/);
  const result = new CopperFillSvc().preview(db, id);
  const left = Math.min(...result.curves[0].outer.map(e => e.a.x));
  assert.ok(left >= 180000 && left < 190000);
  assert.equal(copperBoardGap(db, 0), 330000);
  // 旧版 Lite 只有一条 RF 全板记录。显式分层的反向记录优先，零值允许贴边。
  db.exec("DELETE FROM designrule_space WHERE object1=11 AND object2=2 AND layer=1");
  assert.equal(copperBoardGap(db, 1), 0);
  db.exec("UPDATE designrule_space SET rulename='RF-0.33' WHERE object1=11 AND object2=2");
  assert.equal(copperBoardGap(db, 1), 330000);
  db.exec("INSERT INTO designrule_space(object1,object2,layer,space) VALUES(2,11,1,0)");
  assert.equal(copperBoardGap(db, 1), 0);
  db.exec("INSERT INTO designrule_space(object1,object2,layer,space) VALUES(11,2,1,0.5)");
  assert.throws(() => copperBoardGap(db, 1), /冲突/);
});

test("KiCad 网类间距进入各层矩阵，Apply 后 DRC 与下一次重铺使用同一格", async t => {
  const db = imported(t, `
    (net_class "Power" "" (clearance 0.42) (add_net "GND"))
    (net_class "Duplicate" "" (clearance 0.42))
    (segment (start 5 -1) (end 5 11) (width 0.2) (layer "B.Cu") (net 2))
    (zone (net 1) (layer "B.Cu") (min_thickness 0.1)
      (polygon (pts (xy 0 0) (xy 10 0) (xy 10 10) (xy 0 10))))`);
  await ClipperRuntime.load();
  const batch = new CopperBatch(), id = batch.list(db)[0].id;
  const draft = readSpacingRules(db, false);
  const cells = draft.rows.filter(r => r.rule === "RF-0.42" && r.a === Type.eTrack && r.b === Type.eCopper);
  assert.deepEqual(cells.map(r => r.layerId).sort(), ["0", "1"]);
  // 从正式 ACTUAL 量取到走线边缘的净距，扣去半线宽并允许不足 0.01 mm 的构造余量。
  const measured = () => {
    const { curves } = new CopperSource().read(db, id, "ACTUAL");
    return Math.min(...curves.flatMap(c => c.outer.map(e => Math.abs(e.a.x - 5000000)))) / 1e6 - 0.1;
  };
  batch.run(db, [id]);
  assert.ok(measured() >= 0.42 && measured() < 0.43);
  cells.find(r => r.layerId === "1")!.space = 0.55;
  applySpacingRules(db, draft);
  assert.ok(runDrcDiffNet(db).rows.some(r => r.ruleValue === "0.5500"));
  batch.run(db, [id]);
  assert.ok(measured() >= 0.55 && measured() < 0.56);
  assert.equal(runDrcDiffNet(db).rows.length, 0);
});

test("KiCad 非法孤岛规则不能退化为无条件删除", t => {
  for (const rule of ["(island_removal_mode 3)", "(island_removal_mode 2) (island_area_min -1)"])
    assert.throws(() => imported(t, dividedZone(rule)), /KiCad zone island_.*无效/);
});

test("KiCad 板边间距覆盖整个窄区时允许空铜，不能回退为不裁切", async t => {
  const db = imported(t, `
    (gr_rect (start 0 0) (end 10 10) (layer "Edge.Cuts") (fill no))
    (zone (net 1) (layer "F.Cu") (min_thickness 0.1)
      (polygon (pts (xy 0 1) (xy 0.4 1) (xy 0.4 9) (xy 0 9))))`);
  await ClipperRuntime.load();
  const batch = new CopperBatch(), id = batch.list(db)[0].id;
  const [result] = batch.run(db, [id]);
  assert.equal(result.islands, 0);
  // 保存后仍有已完成的 ACTUAL 槽，查找者不能再把这个窄区当成障碍物。
  assert.deepEqual(new CopperSource().read(db, id, "ACTUAL").curves, []);
});
