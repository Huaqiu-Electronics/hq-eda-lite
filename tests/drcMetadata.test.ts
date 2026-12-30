import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { openHqpcbxText } from "../orm/openHqpcbxProject";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";
import { convertKicadPcbToHqpcbx } from "../src/kicad";
import { CopperBatch } from "../src/service/copper/batch";
import {
  arcDistance,
  compileAdSpacing,
  drcCatalog,
  runDrc,
  runDrcAll,
  runDrcDiffNet,
} from "../src/service";
import { Board } from "../src/service/drc/drcBoard";
import * as drcHighlight from "../src/service/drc/drcHighlight";
import { arcFromThreePoints } from "../src/service/drc/drcGeometry";
import { trackShape } from "../src/service/drc/drcShapes";
import { LiteServer } from "../src/http/server";
import { SessionHub } from "../src/session/hub";
import { resolvePluginsRoot } from "../src/infra/paths";

import { loadConductors } from "../src/service/drc/DrcDiffCheck";
import { initDefault, Names } from "../src/service/drc/DrcSettingsService";
import { resolveCopperTraceArc } from "../src/board/copper/traceArc";
import { prepareCopperTrackInput } from "../src/service/copper/input";
import { emptyAltiumBoard, type AltiumRule } from "../src/altium/types";
import { pushAltiumToBoard } from "../src/altium/write/push";
import { buildEmptyHqpcbx } from "../src/kicad/skeleton";
import { BoardEdit } from "../src/board/boardEdit";
import { SqliteBoard } from "../src/board/sqliteBoard";

const MM = 1_000_000;

function openKicadDb(t: test.TestContext, body: string): DatabaseSync {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lite-unified-drc-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const kicadPath = path.join(dir, "board.kicad_pcb");
  const hqpcbxPath = path.join(dir, "board.hqpcbx");
  fs.writeFileSync(kicadPath, body, "utf8");
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const opened = openHqpcbxText(fs.readFileSync(hqpcbxPath, "utf8"));
  assert.ok(opened.ok && opened.database, opened.detail);
  const db = opened.database;
  t.after(() => db.close());
  return db;
}

function makeMinimalDb(t: test.TestContext): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE project_meta(key TEXT, value TEXT);
    CREATE TABLE layer(layer_id INTEGER, conductor_index INTEGER, logical_layer_name TEXT, cad_layer_name TEXT, is_conductor INTEGER, layer_type INTEGER);
    CREATE TABLE constraint_net(id INTEGER, netname TEXT, netclass TEXT, diffpair TEXT, samenetspace TEXT, diffnetspace TEXT, minpropdelay REAL, maxpropdelay REAL);
    CREATE TABLE designrule_space(id INTEGER, object1 INTEGER, object2 INTEGER, layer TEXT, space REAL, rulename TEXT);
    CREATE TABLE designrule_diff_track_width(id INTEGER, widthrulename TEXT, layer INTEGER, mingap REAL, defaultgap REAL, minwidth REAL, maxwidth REAL);
    CREATE TABLE designrule_track_width(id INTEGER, widthrulename TEXT, layer INTEGER, minwidth REAL, maxwidth REAL);
    CREATE TABLE designrule_via_space(id INTEGER, padstack1 TEXT, padstack2 TEXT, clearance REAL);
    CREATE TABLE global(key INTEGER, value TEXT);
    CREATE TABLE object_node(id INTEGER, object_id INTEGER, parent_node_id INTEGER);
    CREATE TABLE trace_path(id INTEGER, net_id INTEGER);
    CREATE TABLE trace_segment(id INTEGER, layer_id INTEGER, segment_type INTEGER, x1_mm REAL, y1_mm REAL, x2_mm REAL, y2_mm REAL, width_mm REAL, cx_mm REAL, cy_mm REAL, radius_mm REAL, clockwise INTEGER, raw_geom_json TEXT);
    CREATE TABLE padstack_def(id INTEGER, padstack_name TEXT, padstack_object_type INTEGER, is_mechanical INTEGER, hole_rotation_deg REAL, object_type INTEGER, usage_raw TEXT, definition_key TEXT);
    CREATE TABLE pad_geometry(id INTEGER, layer_id INTEGER, layer_scope TEXT, pad_use_type INTEGER, geometry_type INTEGER, shape_class TEXT, width_mm REAL, height_mm REAL, diameter_mm REAL, offset_x_mm REAL, offset_y_mm REAL, rotation_deg REAL, corner_radius_mm REAL, polygon_side_count INTEGER, figure_name TEXT, raw_vx_item TEXT);
    CREATE TABLE drill_geometry(id INTEGER, diameter_mm REAL, diameter REAL, slot_width_mm REAL, slot_height_mm REAL, shape_name TEXT);
    CREATE TABLE via(id INTEGER, net_id INTEGER, layer_from_id INTEGER, layer_to_id INTEGER, x_mm REAL, y_mm REAL, bbox_min_x REAL, bbox_min_y REAL, bbox_max_x REAL, bbox_max_y REAL, rotation_deg REAL, mirror_type INTEGER, is_mechanical INTEGER, is_blind_buried INTEGER, is_test_point INTEGER, ismicro INTEGER, via_name TEXT, padstackdef_id INTEGER);
    CREATE TABLE component_instance(id INTEGER, refdes TEXT, placed_flag INTEGER, symbol_def_id INTEGER, x_mm REAL, y_mm REAL, angle_deg REAL, is_mirrored INTEGER, custom_attr_raw TEXT);
    CREATE TABLE component_pin(id INTEGER, net_id INTEGER, is_mechanical INTEGER, is_test_point INTEGER, padstackdef_id INTEGER, symbol_pin_def_id INTEGER, layer_from_id INTEGER, layer_to_id INTEGER, abs_x_mm REAL, abs_y_mm REAL, rotation_deg REAL);
    CREATE TABLE symbol_def(id INTEGER, bbox_min_x REAL, bbox_min_y REAL, bbox_max_x REAL, bbox_max_y REAL);
    CREATE TABLE copper_pour(id INTEGER, layer_id INTEGER, net_id INTEGER, figure_name TEXT, properties_json TEXT, raw_geom_json TEXT);
    CREATE TABLE copper_pour_geometry(id INTEGER, pour_id INTEGER, geom_role TEXT, source_rev INTEGER, generation INTEGER, fill_state INTEGER, origin TEXT);
    CREATE TABLE copper_pour_region(id INTEGER, geometry_id INTEGER, seq_no INTEGER);
    CREATE TABLE copper_pour_contour(id INTEGER, region_id INTEGER, contour_type INTEGER, seq_no INTEGER);
    CREATE TABLE copper_pour_segment(id INTEGER, contour_id INTEGER, seq_no INTEGER, segment_type INTEGER, x1 REAL, y1 REAL, x2 REAL, y2 REAL, cx REAL, cy REAL, radius REAL, sweep_angle_deg REAL, extra_json TEXT);
    CREATE TABLE area_figure(id INTEGER, figure_type INTEGER, layer_id INTEGER, figure_name TEXT, origin_x_mm REAL, origin_y_mm REAL, width_mm REAL, height_mm REAL, diameter_mm REAL, rotation_deg REAL, usage_raw TEXT, raw_geom_json TEXT);
    CREATE TABLE area_figure_contour(id INTEGER, area_figure_id INTEGER, contour_type INTEGER, seq_no INTEGER);
    CREATE TABLE area_figure_segment(id INTEGER, contour_id INTEGER, seq_no INTEGER, segment_type INTEGER, x1 REAL, y1 REAL, x2 REAL, y2 REAL, cx REAL, cy REAL, radius REAL, clockwise INTEGER);
    CREATE TABLE free_pad(id INTEGER, padstackdef_id INTEGER, layer_id INTEGER, layer_scope TEXT, net_id INTEGER, x_mm REAL, y_mm REAL, width_mm REAL, height_mm REAL, rotation_deg REAL);
    CREATE TABLE object_catalog(id INTEGER, row_id INTEGER, layer_row_id INTEGER, net_row_id INTEGER);
    INSERT INTO layer VALUES (1, 0, 'Top', 'Top', 1, 1), (2, 1, 'Bottom', 'Bottom', 1, 1);
  `);
  return db;
}

test("按 Lite 设置调度时遵守开关，显式规则可临时覆盖，空检查不判为通过", t => {
  const db = makeMinimalDb(t);
  const defaults = runDrc(db, { rules: "settings" });
  assert.equal(defaults.selection.source, "liteDefaults");
  assert.deepEqual(defaults.results.map(r => r.id), ["differentNet"]);
  assert.equal(defaults.selection.disabled.length, 32);
  const drcSettings = initDefault();
  drcSettings.m_vecConductorsInfos.find(x => x.strName === Names.DiffNet)!.bEnable = false;
  const off = runDrcAll(db, { rules: "settings", drcSettings, highlight: true });
  assert.deepEqual(off.results, []);
  assert.equal(off.selection.disabled.length, 33);
  assert.equal(off.summary.passed, false);
  assert.equal(off.summary.complete, false);
  assert.ok(off.warnings.length);
  assert.throws(() => runDrc(db, { rules: "settings", params: { differentNet: { minMm: 0.2 } } }, { drcSettings }));
  const all = runDrc(db, { rules: "all" }, { drcSettings });
  assert.deepEqual(all.selection, { mode: "all", source: "request" });
  assert.equal(all.results.length, 33);
  const requested = runDrc(db, { rules: ["solderSilkscreen"] }, { drcSettings });
  assert.deepEqual(requested.selection, { mode: "explicit", source: "request" });
  assert.deepEqual(requested.results[0].clearance, { source: "contactOnly", minMm: null });
  const explicitZero = runDrc(db, {
    rules: ["solderSilkscreen"], params: { solderSilkscreen: { minMm: 0 } },
  }, { drcSettings });
  assert.deepEqual(explicitZero.results[0].clearance, { source: "request", minMm: 0 });
  assert.equal(runDrc(db, { rules: "settings" }, { drcSettings }).results.length, 0);
});

test("AI 路由：catalog 返回全部 33 条规则，USB* scope 配对后过滤且不污染工程规则", (t) => {
  const db = makeMinimalDb(t);
  const cat = runDrc(db, { action: "catalog" });
  assert.equal(cat.ok, true);
  assert.equal(cat.rules.length, 33);
  assert.equal(drcCatalog.length, 33);

  db.exec(`
    INSERT INTO constraint_net VALUES (1, 'USB_DP', 'USB', '', '', '', 0, 0),
                                      (2, 'GND', 'POWER', '', '', '', 0, 0),
                                      (3, 'CLK', 'SIG', '', '', '', 0, 0);
    INSERT INTO trace_segment VALUES
      (101, 1, 1, 0, 0, ${5 * MM}, 0, ${0.2 * MM}, 0, 0, 0, 0, '{"netId":1}'),
      (102, 1, 1, 0, ${0.3 * MM}, ${5 * MM}, ${0.3 * MM}, ${0.2 * MM}, 0, 0, 0, 0, '{"netId":2}'),
      (103, 1, 1, 0, ${10 * MM}, ${5 * MM}, ${10 * MM}, ${0.2 * MM}, 0, 0, 0, 0, '{"netId":3}'),
      (104, 1, 1, 0, ${10.3 * MM}, ${5 * MM}, ${10.3 * MM}, ${0.2 * MM}, 0, 0, 0, 0, '{"netId":2}');
  `);

  // USB_DP ↔ GND 实际边净距为 0.3 - 0.2 = 0.10 mm；CLK ↔ GND 也为 0.10 mm。
  // AI 只检查 USB* 与其他网络的间距是否 >= 0.15 mm，必须报 USB_DP/GND 且过滤 CLK/GND。
  const res = runDrc(db, {
    rules: ["differentNet"],
    scope: { netPattern: "USB*" },
    params: { differentNet: { minMm: 0.15 } },
    highlight: true,
  });
  assert.equal(res.ok, true);
  assert.equal(res.rows.length, 1);
  assert.equal(res.rows[0].actualValue, "0.1000");
  assert.equal(res.rows[0].ruleValue, "0.1500");
  assert.deepEqual([res.rows[0].netA, res.rows[0].netB].sort(), ["GND", "USB_DP"]);

  // 验证参数校验：未知规则、未知字段、负间距都抛 400
  assert.throws(() => runDrc(db, { rules: ["noSuchRule"] }), (e: any) => e.status === 400);
  assert.throws(() => runDrc(db, { rules: ["differentNet"], bogus: 1 }), (e: any) => e.status === 400);
  assert.throws(() => runDrc(db, { rules: ["differentNet"], params: { differentNet: { minMm: -0.1 } } }), (e: any) => e.status === 400);
});

test("AD 间距规则优先级与作用域匹配（InNet / InNetClass / InNamedPolygon / OnLayer）", (t) => {
  const db = makeMinimalDb(t);
  db.exec(`
    INSERT INTO constraint_net VALUES (1, 'HV', 'POWER', '', '', '', 0, 0),
                                      (2, 'SIG', 'LOW', '', '', '', 0, 0),
                                      (3, 'LV1', 'LOW', '', '', '', 0, 0),
                                      (4, 'LV2', 'LOW', '', '', '', 0, 0);
    INSERT INTO trace_segment VALUES
      (201, 1, 1, 0, 0, ${4 * MM}, 0, ${0.2 * MM}, 0, 0, 0, 0, '{"netId":1}'),
      (202, 1, 1, 0, ${0.5 * MM}, ${4 * MM}, ${0.5 * MM}, ${0.2 * MM}, 0, 0, 0, 0, '{"netId":2}'),
      (203, 1, 1, 0, ${10 * MM}, ${4 * MM}, ${10 * MM}, ${0.2 * MM}, 0, 0, 0, 0, '{"netId":3}'),
      (204, 1, 1, 0, ${10.5 * MM}, ${4 * MM}, ${10.5 * MM}, ${0.2 * MM}, 0, 0, 0, 0, '{"netId":4}');
  `);
  const adRules = [
    { priority: 1, scope1: "InNet('HV')", scope2: "All", gapMm: 0.5 },
    { priority: 2, scope1: "All", scope2: "All", gapMm: 0.2 },
  ];
  const compiled = compileAdSpacing(adRules);
  assert.equal(compiled.match({ net: "HV", layer: "Top", polygon: "", classes: ["POWER"] }, { net: "SIG", layer: "Top", polygon: "", classes: ["LOW"] }), 0.5);
  assert.equal(compiled.match({ net: "LV1", layer: "Top", polygon: "", classes: ["LOW"] }, { net: "LV2", layer: "Top", polygon: "", classes: ["LOW"] }), 0.2);

  const res = runDrc(db, { rules: ["differentNet"], params: { differentNet: { adRules } } });
  // HV↔SIG 实距 0.30 mm < 0.50 mm → 违例；LV1↔LV2 实距 0.30 mm >= 0.20 mm → 合规
  assert.equal(res.rows.length, 1);
  assert.deepEqual([res.rows[0].netA, res.rows[0].netB].sort(), ["HV", "SIG"]);
  assert.equal(res.rows[0].ruleValue, "0.5000");
  assert.equal(res.rows[0].actualValue, "0.3000");
});

test("几何一致性：零长正宽走线按圆盘检查，不再被 DRC 静默丢弃", (t) => {
  const db = makeMinimalDb(t);
  db.exec(`
    INSERT INTO constraint_net VALUES (1, 'A', '', '', '', '', 0, 0), (2, 'B', '', '', '', '', 0, 0);
    INSERT INTO trace_segment VALUES
      (301, 1, 1, 0, 0, 0, 0, ${0.4 * MM}, 0, 0, 0, 0, '{"netId":1}'),
      (302, 1, 1, ${0.25 * MM}, 0, ${2 * MM}, 0, ${0.2 * MM}, 0, 0, 0, 0, '{"netId":2}');
  `);
  // 零长圆盘半径 0.20 mm + 走线半宽 0.10 mm = 0.30 mm > 中心距 0.25 mm → 重叠 (0.0000 mm)
  const unified = runDrc(db, { rules: ["differentNet"], params: { differentNet: { minMm: 0.2 } } });
  assert.equal(unified.rows.length, 1);
  assert.equal(unified.rows[0].actualValue, "0.0000");

  const legacy = runDrcDiffNet(db);
  assert.equal(legacy.rows.length, 1);
  assert.equal(legacy.rows[0].actualValue, "0.0000");
});

test("几何一致性：解析圆弧净距与退化微弧稳健降级", () => {
  // 半径 10 mm 的 90° 圆弧，线宽 0.2 mm（r=0.1），与 x=10.5 mm 竖直走线（r=0.1）精确净距 = 0.3000 mm
  const arc = {
    t: "arc" as const,
    cx: 0,
    cy: 0,
    radius: 10 * MM,
    start: -Math.PI / 4,
    sweep: Math.PI / 2,
    r: 0.1 * MM,
  };
  const cap = {
    t: "cap" as const,
    ax: 10.5 * MM,
    ay: -5 * MM,
    bx: 10.5 * MM,
    by: 5 * MM,
    r: 0.1 * MM,
  };
  const d = arcDistance(arc, cap);
  assert.ok(Math.abs(d.d - 0.3 * MM) < 1, `期望精确 0.3mm，实测 ${d.d / MM}`);

  // 整数化后几乎共线的极短弧：不得抛出或产生超大伪圆半径
  assert.equal(arcFromThreePoints(0, 0, 500, 0, 1000, 0), null);
  assert.equal(arcFromThreePoints(0, 0, 50000, 0, 100000, 1), null);
  const degraded = trackShape({
    segment_type: 2,
    x1_mm: 0,
    y1_mm: 0,
    cx_mm: 50000,
    cy_mm: 0,
    x2_mm: 100000,
    y2_mm: 1,
    radius_mm: 1000000,
    width_mm: 200000,
  });
  assert.ok(degraded && degraded.parts.every((p: any) => p.t === "cap"));
});

test("几何一致性：槽孔（oval 胶囊）按真实轮廓检查，短轴通过、长轴违例", (t) => {
  const db = makeMinimalDb(t);
  // 水平 oval 槽孔：长 4 mm（x ∈ [-2,2]），宽 1 mm（y ∈ [-0.5,0.5]），中心 (0,0)
  // 若错误用最大外径 4 mm 圆估算，(0, 1.2) 会误报重叠；用精确胶囊，(0, 1.2) 距槽边 0.70 mm 应通过！
  // 而长轴端附近的 (2.1, 0) 距槽边仅 0.10 mm < 0.20 mm，必须报违例。
  db.exec(`
    INSERT INTO constraint_net VALUES (1, 'SIG', '', '', '', '', 0, 0);
    INSERT INTO padstack_def VALUES (50, 'slot_via', 2, 0, 0, 2, 'VIA', 'slot_via');
    INSERT INTO drill_geometry VALUES (60, 0, 0, ${4 * MM}, ${1 * MM}, 'oval');
    INSERT INTO object_node VALUES (1, 50, 0), (2, 60, 1);
    INSERT INTO via VALUES (70, 1, 1, 2, 0, 0, ${-2.5 * MM}, ${-1 * MM}, ${2.5 * MM}, ${1 * MM}, 0, 0, 0, 0, 0, 0, 'slot_via', 50);
    INSERT INTO copper_pour VALUES
      (80, 1, 0, 'MINOR_SIDE', '', ''),
      (81, 1, 0, 'MAJOR_SIDE', '', '');
    INSERT INTO copper_pour_geometry VALUES
      (800, 80, 'BASE', 1, 0, 1, 'altium'),
      (801, 80, 'ACTUAL', 1, 1, 2, 'lite_native_ts'),
      (810, 81, 'BASE', 1, 0, 1, 'altium'),
      (811, 81, 'ACTUAL', 1, 1, 2, 'lite_native_ts');
    INSERT INTO copper_pour_region VALUES (901, 801, 0), (902, 811, 0);
    INSERT INTO copper_pour_contour VALUES (911, 901, 1, 0), (912, 902, 1, 0);
    INSERT INTO copper_pour_segment VALUES
      (1, 911, 0, 1, ${-1 * MM}, ${1.2 * MM}, ${1 * MM}, ${1.2 * MM}, NULL, NULL, NULL, NULL, NULL),
      (2, 911, 1, 1, ${1 * MM}, ${1.2 * MM}, ${1 * MM}, ${2.2 * MM}, NULL, NULL, NULL, NULL, NULL),
      (3, 911, 2, 1, ${1 * MM}, ${2.2 * MM}, ${-1 * MM}, ${2.2 * MM}, NULL, NULL, NULL, NULL, NULL),
      (4, 911, 3, 1, ${-1 * MM}, ${2.2 * MM}, ${-1 * MM}, ${1.2 * MM}, NULL, NULL, NULL, NULL, NULL),
      (5, 912, 0, 1, ${2.1 * MM}, ${-0.3 * MM}, ${3.1 * MM}, ${-0.3 * MM}, NULL, NULL, NULL, NULL, NULL),
      (6, 912, 1, 1, ${3.1 * MM}, ${-0.3 * MM}, ${3.1 * MM}, ${0.3 * MM}, NULL, NULL, NULL, NULL, NULL),
      (7, 912, 2, 1, ${3.1 * MM}, ${0.3 * MM}, ${2.1 * MM}, ${0.3 * MM}, NULL, NULL, NULL, NULL, NULL),
      (8, 912, 3, 1, ${2.1 * MM}, ${0.3 * MM}, ${2.1 * MM}, ${-0.3 * MM}, NULL, NULL, NULL, NULL, NULL);
  `);
  const res = runDrc(db, { rules: ["hole"], params: { hole: { minMm: 0.2 } } });
  assert.equal(res.rows.length, 1, "只有长轴侧铜面 (81) 应报槽孔间距违例");
  assert.equal(res.rows[0].objectIdB, "81");
  assert.equal(res.rows[0].actualValue, "0.1000");
});

test("几何一致性：重铺铜面过期/未就绪不参与检查，有效重铺与 DRC 同阈值无误报", async (t) => {
  const db = openKicadDb(
    t,
    `(kicad_pcb (version 20240108) (generator pcbnew)
      (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup)
      (net 1 "GND") (net 2 "SIG")
      (segment (start 10 5) (end 14 5) (width 0.4) (layer "F.Cu") (net 2 "SIG"))
      (zone (net 1) (net_name "GND") (layer "F.Cu")
        (connect_pads (clearance 0.2)) (min_thickness 0.1)
        (fill yes (thermal_gap 0.2) (thermal_bridge_width 0.2))
        (polygon (pts (xy 0 0) (xy 20 0) (xy 20 10) (xy 0 10)))))`,
  );
  await ClipperRuntime.load();
  const batch = new CopperBatch();
  const ids = batch.list(db).map((z) => z.id);
  const [published] = batch.run(db, ids);
  assert.equal(published!.fillState, 2);

  // 同规则 0.20 mm 重铺后立即执行 0.20 mm 异网检查，应 0 误报
  const ok = runDrc(db, { rules: ["differentNet"], params: { differentNet: { minMm: 0.2 } } });
  assert.equal(ok.rows.length, 0, "按 0.20mm 重铺后同阈值 DRC 不应误报");

  // 把 BASE source_rev + 1，使 ACTUAL 过期 → DRC 不应再加载过期铜面
  db.prepare("UPDATE copper_pour_geometry SET source_rev = 99 WHERE geom_role = 'BASE'").run();
  const board = new Board(db, ["differentNet"]);
  assert.equal(board.conductors.filter((c) => c.kind === "Copper").length, 0);
});

test("几何一致性：独立焊盘 free_pad 被 DRC 加载并参与间距检查", (t) => {
  const db = makeMinimalDb(t);
  db.exec(`
    INSERT INTO constraint_net VALUES (1, 'A', '', '', '', '', 0, 0), (2, 'B', '', '', '', '', 0, 0);
    INSERT INTO padstack_def VALUES (10, 'fp_stack', 1, 0, 0, 1, 'SMD_PIN', 'fp_stack');
    INSERT INTO pad_geometry VALUES (11, 1, 'top', 1, 1, 'rect', ${1 * MM}, ${1 * MM}, 0, 0, 0, 0, 0, 0, 'fp', '');
    INSERT INTO object_node VALUES (1, 10, 0), (2, 11, 1);
    INSERT INTO free_pad VALUES (90, 10, 1, 'top', 1, 0, 0, ${1 * MM}, ${1 * MM}, 0);
    INSERT INTO trace_segment VALUES (91, 1, 1, ${0.65 * MM}, 0, ${3 * MM}, 0, ${0.2 * MM}, 0, 0, 0, 0, '{"netId":2}');
  `);
  // free_pad 右边 x=0.5 mm，走线左缘 x=0.55 mm，净距 0.05 mm < 0.20 mm
  const res = runDrc(db, { rules: ["differentNet"], params: { differentNet: { minMm: 0.2 } } });
  assert.equal(res.rows.length, 1);
  assert.equal(res.rows[0].actualValue, "0.0500");

  const drcSettings = initDefault();
  const antenna = drcSettings.m_vecConductorsInfos.find(row => row.strName === Names.Antenna)!;
  for (const enabled of [false, true]) {
    antenna.bEnable = enabled;
    const result = runDrcAll(db, { drcSettings });
    assert.equal(result.rows.filter(row => row.actualValue === "0.0500").length, 1);
  }
});

test("统一高亮与 HTTP AI 路由：临时参数不写回 settings，且圆弧与非导体均支持高亮", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lite-drc-http-"));
  const file = path.join(dir, "board.hqpcbx");
  convertKicadPcbToHqpcbx({
    kicadPath: (() => {
      const k = path.join(dir, "b.kicad_pcb");
      fs.writeFileSync(
        k,
        `(kicad_pcb (version 20240108) (generator pcbnew)
          (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup)
          (net 1 "USB_DP") (net 2 "GND") (net 3 "CLK")
          (segment (start 0 0) (end 5 0) (width 0.2) (layer "F.Cu") (net 1 "USB_DP"))
          (segment (start 0 0.3) (end 5 0.3) (width 0.2) (layer "F.Cu") (net 2 "GND"))
          (segment (start 0 5) (end 5 5) (width 0.2) (layer "F.Cu") (net 3 "CLK"))
          (segment (start 0 5.3) (end 5 5.3) (width 0.2) (layer "F.Cu") (net 2 "GND")))`,
      );
      return k;
    })(),
    hqpcbxPath: file,
  });

  const sessions = new SessionHub({ mode: "multi", baseUrl: "http://127.0.0.1" });
  const lite = new LiteServer({ assets: path.resolve("pcbview"), plugins: resolvePluginsRoot(), sessions });
  const server = http.createServer((req, res) => {
    lite.dispatch(req, res).catch((err) => {
      res.statusCode = 500;
      res.end(String(err));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    sessions.documents.discard(file);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const opened = await (
    await fetch(`${base}/api/pcb/open`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: file }),
    })
  ).json();
  assert.equal(opened.ok, true);
  const sid = opened.session.id;

  const beforeSettings = await (await fetch(`${base}/api/pcb/drc/settings?session=${sid}`)).json();
  const cat = await (await fetch(`${base}/api/pcb/drc/run?session=${sid}&action=catalog`)).json();
  assert.equal(cat.ok, true);
  assert.equal(cat.rules.length, 33);

  const aiRun = await (
    await fetch(`${base}/api/pcb/drc/run?session=${sid}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        rules: ["differentNet"],
        scope: { netPattern: "USB*" },
        params: { differentNet: { minMm: 0.15 } },
        highlight: true,
      }),
    })
  ).json();
  assert.equal(aiRun.ok, true);
  assert.equal(aiRun.rows.length, 1);
  assert.ok(aiRun.highlightId);

  const hl = await (
    await fetch(`${base}/api/pcb/drc/highlight?session=${sid}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ highlightId: aiRun.highlightId, row: aiRun.rows[0] }),
    })
  ).json();
  assert.equal(hl.ok, true);
  assert.equal(hl.objects.length, 2);
  assert.ok(hl.objects.every((o: any) => o.parts.length > 0));

  // 用户原有 DRC 设置必须原封未动
  const afterSettings = await (await fetch(`${base}/api/pcb/drc/settings?session=${sid}`)).json();
  assert.deepEqual(afterSettings.settings, beforeSettings.settings);

  // 同一接口按会话开关运行时，也应保留 AI 的 scope、临时间距与高亮。
  const post = async (path: string, body: object) => {
    const response = await fetch(`${base}/api/pcb/drc/${path}?session=${sid}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.deepEqual(cat.settings.enabled, ["differentNet"]);
  const initial = await post("run", { rules: "settings" });
  assert.deepEqual(initial.selection, cat.settings);
  assert.equal(initial.selection.source, "liteDefaults");
  const config = beforeSettings.settings;
  const diff = config.m_vecConductorsInfos.find((x: any) => x.strName === Names.DiffNet);
  diff.bEnable = false;
  await post("settings", { settings: config });
  const disabled = await post("run", { rules: "settings", highlight: true });
  assert.equal(disabled.selection.source, "session");
  assert.deepEqual((await post("run", { action: "catalog" })).settings, disabled.selection);
  assert.equal(disabled.selection.disabled.length, 33);
  assert.equal(disabled.summary.passed, false);
  assert.equal(disabled.highlightId, undefined);
  const forced = await post("run", { rules: ["differentNet"], params: { differentNet: { minMm: 0.15 } } });
  assert.equal(forced.selection.mode, "explicit");
  assert.equal(forced.rows[0].id, aiRun.rows[0].id);
  assert.deepEqual((await post("run", { rules: "settings" })).results, []);
  diff.bEnable = true;
  await post("settings", { settings: config });
  const scoped = await post("run", {
    rules: "settings", scope: { netPattern: "USB*" }, params: { differentNet: { minMm: 0.15 } }, highlight: true,
  });
  assert.ok(scoped.highlightId);
  assert.equal(scoped.rows[0].id, aiRun.rows[0].id);
  assert.equal(scoped.selection.source, "session");
  await post("settings", { reset: true });
  assert.equal((await post("run", { rules: "settings" })).selection.source, "liteDefaults");

  // 验证圆弧部件高亮序列化输出 cap 线段
  const arcSnap = drcHighlight.createBoardSnapshot(
    {
      conductors: [
        {
          kind: "Track",
          id: "arc1",
          layers: [1],
          shape: { parts: [{ t: "arc", cx: 0, cy: 0, radius: 5 * MM, start: 0, sweep: Math.PI / 2, r: 0.1 * MM }] },
        },
      ],
    },
    [{ objectTypeA: "Track", objectIdA: "arc1" }],
  );
  const arcHl = drcHighlight.highlightObjects(arcSnap, null, { objectTypeA: "Track", objectIdA: "arc1" });
  assert.equal(arcHl.length, 1);
  assert.ok(arcHl[0].parts.length >= 2);
  assert.ok(arcHl[0].parts.every((p: any) => p.t === "cap"));

  // runDrcAll 兼容 AI 路由入口
  const db = makeMinimalDb(t);
  const viaRunner = runDrcAll(db, { action: "catalog" });
  assert.equal(viaRunner.rules.length, 33);
});

function adPair(t: test.TestContext, overrides: Partial<AltiumRule>[] = []) {
  const source = emptyAltiumBoard();
  const line = { x1Mm: 0, y1Mm: 0, x2Mm: 5, y2Mm: 0, widthMm: 0.2, netName: "HV", layerIndex: 0 };
  source.segs.push(line, { ...line, y1Mm: 0.5, y2Mm: 0.5, netName: "SIG" });
  const base = {
    kind: "Clearance", scopeAll: true, scope1: "All", scope2: "All", gapMm: 0.2,
    priority: 10, enabled: true, name: "default",
  } as AltiumRule;
  source.rules.push(base, ...overrides.map(rule => ({ ...base, scopeAll: false, priority: 1, ...rule })));
  const edit = new BoardEdit(buildEmptyHqpcbx(source.copperCount));
  pushAltiumToBoard(source, edit);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  new SqliteBoard(db, edit.serialize());
  // Simulate a project with the serialized rules present, independent of importer support.
  db.prepare("INSERT OR REPLACE INTO project_meta(key,value) VALUES(?,?)")
    .run("altium_clearance_rules",JSON.stringify(source.rules));
  return db;
}

const hvSig = { scope1: "InNet('SIG')", scope2: "InNet('HV')", gapMm: 0.5, name: "SIG-HV" };
const clearance = { rules: ["differentNet"] };

test("已提供的 AD 双端规则在读取后生效，临时参数不覆盖原始规则", t => {
  const db = adPair(t, [hvSig]);
  for (const check of [() => runDrc(db, clearance), () => runDrcAll(db)]) {
    const result = check();
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0].actualValue, "0.3000");
    assert.equal(result.rows[0].ruleValue, "0.5000");
  }
  assert.equal(runDrc(db, { ...clearance, params: { differentNet: { minMm: 0.2 } } }).rows.length, 0);
  assert.equal(runDrc(db, clearance).rows.length, 1);
});

test("AD 专属规则与工程矩阵按优先级和适用对象生效", t => {
  for (const stronger of [
    { scope1: "IsTrack", scope2: "IsTrack", priority: 1, gapMm: 0.1 },
    { scope1: "All", scope2: "All", priority: 1, gapMm: 0.1 },
  ]) {
    const db = adPair(t, [stronger, { ...hvSig, priority: 3 }]);
    assert.equal(runDrc(db, clearance).rows.length, 0);
  }
  for (const rule of [{ ...hvSig, enabled: false }, { ...hvSig, netScope: "samenetonly" }]) {
    assert.equal(runDrc(adPair(t, [rule]), clearance).rows.length, 0);
  }
});

test("禁用 AD 规则不参与检查，未支持的作用域不能静默通过", t => {
  const db = adPair(t);
  const adRules = [{ ...hvSig, enabled: false }, { scope1: "All", scope2: "All", priority: 3, gapMm: 0.1 }];
  const ok = runDrc(db, { ...clearance, adRules });
  assert.equal(ok.summary.passed, true);
  const unknown = { ...hvSig, scope1: "InRoom('A')" };
  for (const result of [runDrc(db, { ...clearance, adRules: [unknown] }), runDrc(adPair(t, [unknown]), clearance)]) {
    assert.equal(result.summary.complete, false);
    assert.ok(result.warnings.length);
  }
});

test("DRC 按父路径继承缺失层号和线宽，显式值优先", t => {
  const db = adPair(t, [hvSig]);
  const before = runDrc(db, clearance).rows[0];
  db.exec("UPDATE trace_segment SET layer_id=-1, width_mm=0 WHERE id=(SELECT min(id) FROM trace_segment)");
  const after = runDrc(db, clearance);
  assert.equal(after.rows.length, 1);
  assert.equal(after.rows[0].actualValue, "0.3000");
  assert.equal(after.rows[0].id, before.id);
  assert.equal(after.summary.complete, true);
  const legacyTracks = loadConductors(db).items.filter(item => item.objectType === "Track");
  assert.equal(legacyTracks.length, 2);
  assert.ok(legacyTracks.every(track => track.layerFrom === 0 && track.shape.parts[0].r === 100000));
  db.exec("UPDATE trace_segment SET layer_id=1 WHERE layer_id=-1");
  assert.equal(runDrc(db, clearance).rows.length, 0);
});

test("DRC 区分无匹配目标和目标存在但无间距候选对", t => {
  const db = adPair(t);
  for (const scope of [{ netPattern: "HXX*" }, { netNames: ["UNKNOWN"] }, { refDesPattern: "XYZ*" },
    { layerNames: ["unknown layer"] }, { layers: [998, 999] }, { netIds: ["998", "999"] }]) {
    const result = runDrc(db, { ...clearance, scope });
    assert.equal(result.summary.passed, false, JSON.stringify(scope));
    assert.ok(result.warnings.length, JSON.stringify(scope));
  }
  for (const scope of [{ netPattern: [] }, { netIds: [] }, { layers: [] }]) {
    assert.throws(() => runDrc(db, { ...clearance, scope }), (e: any) => e.status === 400);
  }
  const result = runDrc(db, { ...clearance, scope: { netPattern: "H*" } });
  assert.equal(result.results[0].checked, 0);
  assert.equal(result.summary.passed, true);
});

test("Settings 全关不产生违例，兼容显式 checks 和结果高亮", t => {
  const db = adPair(t, [hvSig]);
  const drcSettings = initDefault();
  for (const row of drcSettings.m_vecConductorsInfos) row.bEnable = false;
  assert.equal(runDrcAll(db, { drcSettings }).enabledCount, 0);
  let highlighted = 0;
  const result = runDrcAll(db, { drcSettings, checks: { differentNet: true },
    onGeometry: (items, rows) => { highlighted = drcHighlight.createSnapshot(items, rows).map.size; } });
  assert.equal(result.enabledCount, 1);
  assert.equal(result.rows.length, 1);
  assert.equal(highlighted, 2);
  assert.equal(result.summary[Names.DiffNet].count, 1);
  assert.equal(result.rows[0].type, Names.DiffNet);
  assert.equal(typeof result.rows[0].level, "string");
});

test("保留显式圆心定义的半圆和三点定义的整圆", () => {
  const half = resolveCopperTraceArc({
    a: { x: 0, y: 0 }, b: { x: 4 * MM, y: 0 }, center: { x: 2 * MM, y: 0 },
    radius: 2 * MM, clockwise: false,
  });
  assert.deepEqual(half.center, { x: 2 * MM, y: 0 });
  const full = trackShape({ segment_type: 2, x1_mm: 0, y1_mm: 0, x2_mm: 0, y2_mm: 0,
    cx_mm: 4 * MM, cy_mm: 0, radius_mm: 2 * MM, width_mm: 0.4 * MM });
  assert.equal(full.parts[0].t, "arc");
  assert.equal(full.parts[0].radius, 2 * MM);
  assert.equal(full.parts[0].sweep, Math.PI * 2);
});
