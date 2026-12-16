import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { convertKicadPcbToHqpcbx } from "../src/kicad";
import { openHqpcbxText } from "../orm/openHqpcbxProject";
import { CopperBatch } from "../src/service/copper/batch";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";
import { runDrcDiffNet } from "../src/service/drc/DrcDiffCheck";
import { CopperFillSvc } from "../src/service/copper/fillService";

test("KiCad 内嵌异网铜区按源优先级占位，窄铜使用源最小宽度", async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-zone-order-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "zones.kicad_pcb");
  const hqpcbxPath = path.join(tmp, "zones.hqpcbx");
  // 外环先出现，优先级缺省。内环必须先铺，否则外环的 BASE 会覆盖整个内环。
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup)
    (net 1 "GND") (net 2 "VCC")
    (zone (net 1) (net_name "GND") (layer "F.Cu")
      (polygon (pts (xy 0 0) (xy 10 0) (xy 10 10) (xy 0 10))))
    (zone (net 2) (net_name "VCC") (layer "F.Cu") (priority 5) (min_thickness 0.1)
      (polygon (pts (xy 2 2) (xy 8 2) (xy 8 2.16) (xy 2 2.16)))))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const opened = openHqpcbxText(fs.readFileSync(hqpcbxPath, "utf8"));
  assert.ok(opened.ok && opened.database, opened.detail);
  const db = opened.database;
  t.after(() => db.close());
  await ClipperRuntime.load();
  const batch = new CopperBatch();
  const zones = batch.list(db);
  const results = batch.run(db, zones.map(z => z.id));
  // 0.16 mm 宽的内环小于默认 0.2 mm。只恢复优先级仍会被最小宽度过滤掉。
  assert.deepEqual(results.map(x => x.islands), [1, 1]);
  assert.equal(results[0].pourId, zones[1].id);
  assert.deepEqual(zones.map(z => z.minWidthMm), [0.2, 0.1]);
  assert.equal(results[1].holes, 1);
  assert.equal(runDrcDiffNet(db).rows.length, 0);
});

// 新版 KiCad 可只在对象上给出网名，不能把缺少编号的导体全部并入网络 0。
test("纯名称走线、过孔和铜区共享网络，独立名称与无网络导体保持隔离", t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-zone-nets-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "named.kicad_pcb");
  const hqpcbxPath = path.join(tmp, "named.hqpcbx");
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20260101) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup)
    (zone (net "POWER") (layer "F.Cu")
      (polygon (pts (xy 0 0) (xy 10 0) (xy 10 10) (xy 0 10))))
    (via (at 2 2) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net "POWER"))
    (segment (start 2 2) (end 4 2) (width 0.2) (layer "F.Cu") (net "POWER"))
    (segment (start 3 1) (end 3 3) (width 0.2) (layer "F.Cu") (net "SIGNAL"))
    (segment (start 6 6) (end 7 7) (width 0.2) (layer "F.Cu")))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const opened = openHqpcbxText(fs.readFileSync(hqpcbxPath, "utf8"));
  assert.ok(opened.ok && opened.database, opened.detail);
  const db = opened.database;
  t.after(() => db.close());
  const net = Number(db.prepare("SELECT net_id FROM copper_pour").get()?.net_id);
  assert.ok(net > 0);
  assert.equal(Number(db.prepare("SELECT net_id FROM via").get()?.net_id), net);
  const ids = db.prepare("SELECT net_id FROM trace_path").all().map(row => Number(row.net_id));
  assert.ok(ids.includes(0) && ids.includes(net) && new Set(ids).size === 3);
  // 两条有名异网线相交，必须由 DRC 报出，不能因零网络被过滤。
  assert.ok(runDrcDiffNet(db).rows.some(row => row.objectTypeA === "Track" && row.objectTypeB === "Track"));
});

test("纯网名同网走线不切空窄铜区，圆弧和独立过孔也保留网络", async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-named-repour-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "strip.kicad_pcb");
  const hqpcbxPath = path.join(tmp, "strip.hqpcbx");
  // 0.4 mm 走线加两侧 0.2 mm 避让足以切空 0.8 mm 铜条，误判异网必然失败。
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20260101) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup)
    (net "UNUSED") (net "POWER")
    (zone (net "POWER") (layer "F.Cu") (min_thickness 0.1)
      (polygon (pts (xy 0 0) (xy 10 0) (xy 10 0.8) (xy 0 0.8))))
    (segment (start 1 0.4) (end 9 0.4) (width 0.4) (layer "F.Cu") (net "POWER"))
    (via (at 5 0.4) (size 0.4) (drill 0.2) (layers "F.Cu" "B.Cu") (net "POWER"))
    (arc (start 20 0) (mid 21 1) (end 22 0) (width 0.2) (layer "F.Cu") (net "ARC_ONLY"))
    (via (at 30 0) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net "VIA_ONLY"))
    (via (at 40 0) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu")))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const opened = openHqpcbxText(fs.readFileSync(hqpcbxPath, "utf8"));
  assert.ok(opened.ok && opened.database, opened.detail);
  const db = opened.database;
  t.after(() => db.close());
  await ClipperRuntime.load();
  const batch = new CopperBatch();
  const [zone] = batch.list(db);
  const prepared = new CopperFillSvc().prepare(db, zone.id);
  assert.equal(prepared.plan.tracks.length, 1); // 仅远处异网圆弧是走线障碍。
  assert.ok(prepared.plan.contacts.some(item => item.kind === "track" && item.net === prepared.net));
  const result = batch.run(db, [zone.id]);
  assert.equal(result[0].islands, 1);
  assert.equal(result[0].holes, 0);
  // 独立圆弧、独立过孔都要建网；无网过孔不能继承板级纯网名表的末项。
  const tracks = db.prepare("SELECT net_id FROM trace_path").all().map(row => Number(row.net_id));
  assert.equal(new Set(tracks).size, 2);
  assert.ok(tracks.every(id => id > 0));
  const vias = db.prepare("SELECT net_id FROM via ORDER BY x_mm").all().map(row => Number(row.net_id));
  assert.equal(vias[0], prepared.net);
  assert.ok(vias[1] > 0 && vias[1] !== prepared.net);
  assert.equal(vias[2], 0);
  assert.equal(runDrcDiffNet(db).rows.length, 0);
});

test("纯网名走线按层展开，合并铜端帽时保留更宽的阻焊开窗", t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-trace-mask-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "mask.kicad_pcb");
  const hqpcbxPath = path.join(tmp, "mask.hqpcbx");
  // 零长段的铜完全落在直线端帽内，但开窗直径 0.6 mm 超过直线开窗的 0.4 mm。
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20260101) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (39 "F.Mask" user)) (setup)
    (segment (start 1 1) (end 2 1) (width 0.3) (layers "F.Cu" "F.Mask")
      (solder_mask_margin 0.05) (net "POWER"))
    (segment (start 1 1) (end 1 1) (width 0.2) (layers "F.Cu" "F.Mask")
      (solder_mask_margin 0.2) (net "POWER"))
    (arc (start 2 1) (mid 3 2) (end 4 1) (width 0.2) (layers "F.Cu" "F.Mask")
      (solder_mask_margin 0.05) (net "POWER")))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const opened = openHqpcbxText(fs.readFileSync(hqpcbxPath, "utf8"));
  assert.ok(opened.ok && opened.database, opened.detail);
  const db = opened.database;
  t.after(() => db.close());
  // 铜宽不受阻焊外扩影响，直线和圆弧的两层副本仍属于同一非零网络。
  const paths = db.prepare("SELECT net_id, layer_id, width_mm FROM trace_path ORDER BY layer_id, width_mm").all();
  const net = Number(paths[0]?.net_id);
  assert.ok(net > 0 && paths.every(row => Number(row.net_id) === net));
  assert.deepEqual(paths.map(row => [Number(row.layer_id), Number(row.width_mm)]), [
    [0, 200_000], [0, 300_000], [1000, 300_000], [1000, 400_000], [1000, 600_000],
  ]);
});
