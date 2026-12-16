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

/** 每项用例独立建板，释放数据库后再清理本项临时目录。坐标和铜宽单位为 mm。 */
function imported(t: TestContext, zones: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lite-kicad-priority-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const kicadPath = path.join(dir, "board.kicad_pcb"), hqpcbxPath = path.join(dir, "board.hqpcbx");
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20260101) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup)
    (net 1 "GND") (net 2 "VCC") ${zones})`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const opened = openHqpcbxText(fs.readFileSync(hqpcbxPath, "utf8"));
  assert.ok(opened.ok && opened.database, opened.detail);
  t.after(() => opened.database!.close());
  return opened.database;
}

test("KiCad 高优先级空填充不预留整片边界，低区能回收没有实际铜的空间", async t => {
  const db = imported(t, `
    (zone (net 2) (net_name "VCC") (layer "F.Cu") (priority 5) (min_thickness 20)
      (polygon (pts (xy 0 0) (xy 10 0) (xy 10 10) (xy 0 10))))
    (zone (net 1) (net_name "GND") (layer "F.Cu") (min_thickness 0.1)
      (polygon (pts (xy 2 2) (xy 8 2) (xy 8 8) (xy 2 8)))))`);
  await ClipperRuntime.load();
  const batch = new CopperBatch(), zones = batch.list(db);
  const results = batch.run(db, zones.map(z => z.id));
  assert.deepEqual(results.map(r => r.islands), [0, 1]);
  // 单独重铺低区时也必须使用已完成的空 ACTUAL，不能重新占用高区 BASE。
  assert.equal(batch.run(db, [zones[1].id])[0].islands, 1);
  assert.equal(runDrcDiffNet(db).rows.length, 0);
});

test("KiCad 部分填充只占实际铜，低区可填入高区被最小铜宽移除的窄臂", async t => {
  const db = imported(t, `
    (zone (net 2) (net_name "VCC") (layer "F.Cu") (priority 5) (min_thickness 0.8)
      (polygon (pts (xy 0 0) (xy 4 0) (xy 4 1.8) (xy 10 1.8)
        (xy 10 2.2) (xy 4 2.2) (xy 4 4) (xy 0 4))))
    (zone (net 1) (net_name "GND") (layer "F.Cu") (min_thickness 0.1)
      (polygon (pts (xy 6 1.8) (xy 9 1.8) (xy 9 2.2) (xy 6 2.2)))))`);
  await ClipperRuntime.load();
  const batch = new CopperBatch(), zones = batch.list(db);
  const results = batch.run(db, zones.map(z => z.id));
  assert.deepEqual(results.map(r => r.islands), [1, 1]);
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
  assert.equal(options.read("{}").priorityGeometry, "base");
  assert.equal(options.read('{"priority_geometry":"actual"}').priorityGeometry, "actual");
  assert.throws(() => options.read('{"priority_geometry":"unknown"}'), /占位形状无效/);
});

test("KiCad 窄三角与相邻同网区共同满足最小宽度，跨线程仍只发布本区", async t => {
  const db = imported(t, `
    (segment (start 0.4 0.1) (end 1 0.1) (width 0.2) (layer "F.Cu") (net 1))
    (zone (net 1) (net_name "GND") (layer "F.Cu") (priority 54) (min_thickness 0.25)
      (polygon (pts (xy 0 0) (xy 0.25 0) (xy 0.25 0.25))))
    (zone (net 1) (net_name "GND") (layer "F.Cu") (priority 46) (min_thickness 0.25)
      (polygon (pts (xy -0.5 -0.5) (xy 1 -0.5) (xy 1 1) (xy -0.5 1)))))`);
  await ClipperRuntime.load();
  const batch = new CopperBatch(), zones = batch.list(db);
  const prepared = batch.prepare(db, zones.map(zone => zone.id));
  assert.equal(prepared.sources[0].plan.widthSupport!.length, 1);
  // 同网线没有穿过三角形，不能按 V5 的失连 Full 规则反向切空补铜。
  assert.equal(prepared.sources[0].plan.fullContact, "direct");
  const parallel = await computeCopperLayers(prepared.sources, prepared.completed);
  const results = batch.run(db, zones.map(zone => zone.id));
  assert.deepEqual(results.map(result => result.islands), [1, 1]);
  // 邻区只用于制造宽度证明，结果逐顶点一致；没有新增跨网避让例外。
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
