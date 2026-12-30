import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { runDrc } from "../src/service";
import { Board } from "../src/service/drc/drcBoard";
import { trackShape } from "../src/service/drc/drcShapes";

const MM = 1_000_000;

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
    CREATE TABLE global(id INTEGER, value TEXT);
    CREATE TABLE object_node(id INTEGER, object_id INTEGER, parent_node_id INTEGER);
    CREATE TABLE trace_path(id INTEGER, net_id INTEGER, layer_id INTEGER, width_mm INTEGER);
    CREATE TABLE trace_segment(id INTEGER, layer_id INTEGER, segment_type INTEGER, x1_mm REAL, y1_mm REAL, x2_mm REAL, y2_mm REAL, width_mm REAL, cx_mm REAL, cy_mm REAL, radius_mm REAL, clockwise INTEGER, raw_geom_json TEXT);
    CREATE TABLE padstack_def(id INTEGER, padstack_name TEXT, padstack_object_type INTEGER, is_mechanical INTEGER, hole_rotation_deg REAL, object_type INTEGER, usage_raw TEXT, definition_key TEXT);
    CREATE TABLE pad_geometry(id INTEGER, layer_id INTEGER, layer_scope TEXT, pad_use_type INTEGER, geometry_type INTEGER, shape_class TEXT, width_mm REAL, height_mm REAL, diameter_mm REAL, offset_x_mm REAL, offset_y_mm REAL, rotation_deg REAL, corner_radius_mm REAL, polygon_side_count INTEGER, figure_name TEXT, raw_vx_item TEXT);
    CREATE TABLE drill_geometry(id INTEGER, diameter_mm REAL, diameter REAL, slot_width_mm REAL, slot_height_mm REAL, shape_name TEXT);
    CREATE TABLE via(id INTEGER, net_id INTEGER, layer_from_id INTEGER, layer_to_id INTEGER, x_mm REAL, y_mm REAL, bbox_min_x REAL, bbox_min_y REAL, bbox_max_x REAL, bbox_max_y REAL, rotation_deg REAL, mirror_type INTEGER, is_mechanical INTEGER, is_blind_buried INTEGER, is_test_point INTEGER, ismicro INTEGER, via_name TEXT, padstackdef_id INTEGER);
    CREATE TABLE component_instance(id INTEGER, refdes TEXT, placed_flag INTEGER, symbol_def_id INTEGER, x_mm REAL, y_mm REAL, angle_deg REAL, is_mirrored INTEGER, custom_attr_raw TEXT);
    CREATE TABLE component_pin(id INTEGER, net_id INTEGER, is_mechanical INTEGER, is_test_point INTEGER, padstackdef_id INTEGER, symbol_pin_def_id INTEGER, layer_from_id INTEGER, layer_to_id INTEGER, abs_x_mm REAL, abs_y_mm REAL, rotation_deg REAL);
    CREATE TABLE symbol_def(id INTEGER, bbox_min_x REAL, bbox_min_y REAL, bbox_max_x REAL, bbox_max_y REAL);
    CREATE TABLE copper_pour(id INTEGER, layer_id INTEGER, net_id INTEGER, figure_name TEXT, properties_json TEXT, raw_geom_json TEXT);
    CREATE TABLE copper_pour_geometry(id INTEGER, pour_id INTEGER, geom_role TEXT, source_rev INTEGER, generation INTEGER, fill_state INTEGER, diagnostic TEXT, origin TEXT);
    CREATE TABLE copper_pour_region(id INTEGER, geometry_id INTEGER, seq_no INTEGER);
    CREATE TABLE copper_pour_contour(id INTEGER, region_id INTEGER, contour_type INTEGER, seq_no INTEGER);
    CREATE TABLE copper_pour_segment(id INTEGER, contour_id INTEGER, seq_no INTEGER, segment_type INTEGER, x1 REAL, y1 REAL, x2 REAL, y2 REAL, cx REAL, cy REAL, radius REAL, sweep_angle_deg REAL, extra_json TEXT);
    CREATE TABLE area_figure(id INTEGER, figure_type INTEGER, layer_id INTEGER, figure_name TEXT, origin_x_mm REAL, origin_y_mm REAL, width_mm REAL, height_mm REAL, diameter_mm REAL, rotation_deg REAL, usage_raw TEXT, raw_geom_json TEXT);
    CREATE TABLE area_figure_contour(id INTEGER, area_figure_id INTEGER, contour_type INTEGER, seq_no INTEGER);
    CREATE TABLE area_figure_segment(id INTEGER, contour_id INTEGER, seq_no INTEGER, segment_type INTEGER, x1 REAL, y1 REAL, x2 REAL, y2 REAL, cx REAL, cy REAL, radius REAL, clockwise INTEGER);
    CREATE TABLE free_pad(id INTEGER, padstackdef_id INTEGER, layer_id INTEGER, layer_scope TEXT, net_id INTEGER, x_mm REAL, y_mm REAL, width_mm REAL, height_mm REAL, rotation_deg REAL);
    CREATE TABLE graphic_path(id INTEGER, layer_id INTEGER, source_shape_type INTEGER, usage_raw TEXT, origin_x_mm REAL, origin_y_mm REAL, width_mm REAL, height_mm REAL, line_width_mm REAL, is_closed INTEGER, raw_geom_json TEXT);
    CREATE TABLE graphic_path_segment(id INTEGER, graphic_path_id INTEGER, seq_no INTEGER, segment_type INTEGER, x1_mm REAL, y1_mm REAL, x2_mm REAL, y2_mm REAL, cx_mm REAL, cy_mm REAL, radius_mm REAL, clockwise INTEGER);
    CREATE TABLE line_figure(id INTEGER, layer_id INTEGER, line_width_mm REAL);
    CREATE TABLE line_figure_segment(id INTEGER, line_figure_id INTEGER, seq_no INTEGER, segment_type INTEGER, x1_mm REAL, y1_mm REAL, x2_mm REAL, y2_mm REAL, cx_mm REAL, cy_mm REAL, radius_mm REAL, clockwise INTEGER);
    CREATE TABLE object_catalog(id INTEGER, row_id INTEGER, layer_row_id INTEGER, net_row_id INTEGER);
    INSERT INTO layer VALUES (1, 0, 'Top', 'Top', 1, 1), (2, 1, 'Bottom', 'Bottom', 1, 1);
  `);
  return db;
}

test("1a. 丝印 graphic_path_segment 半圆按圆心和 clockwise 解析，不改变 trace 语义", (t) => {
  const db = makeMinimalDb(t);
  // 两个半圆分别以 (0,0) 与 (20,0) 为圆心，半径 5mm，线宽 0.2mm (r=0.1mm)
  // clockwise=0 (CCW) 走上半圆 (y=+5)；clockwise=1 (CW) 走下半圆 (y=-5)。
  // 每个圆心两侧各放一根探针（y=+5.3 与 y=-5.3），只有真实弧侧报 0.1000mm 违例，对侧 0 误报。
  db.exec(`
    INSERT INTO graphic_path VALUES
      (10, 1004, 2, 'silk_ccw', 0, 0, 0, 0, ${0.2 * MM}, 0, ''),
      (11, 1004, 2, 'silk_cw',  0, 0, 0, 0, ${0.2 * MM}, 0, ''),
      (20, 1004, 1, 'probe_ccw_top', 0, 0, 0, 0, ${0.2 * MM}, 0, ''),
      (21, 1004, 1, 'probe_ccw_bot', 0, 0, 0, 0, ${0.2 * MM}, 0, ''),
      (22, 1004, 1, 'probe_cw_top',  0, 0, 0, 0, ${0.2 * MM}, 0, ''),
      (23, 1004, 1, 'probe_cw_bot',  0, 0, 0, 0, ${0.2 * MM}, 0, '');
    INSERT INTO graphic_path_segment VALUES
      (100, 10, 0, 2, ${5 * MM}, 0, ${-5 * MM}, 0, 0, 0, ${5 * MM}, 0),
      (101, 11, 0, 2, ${25 * MM}, 0, ${15 * MM}, 0, ${20 * MM}, 0, ${5 * MM}, 1),
      (200, 20, 0, 1, ${-1 * MM}, ${5.3 * MM}, ${1 * MM}, ${5.3 * MM}, 0, 0, 0, 0),
      (201, 21, 0, 1, ${-1 * MM}, ${-5.3 * MM}, ${1 * MM}, ${-5.3 * MM}, 0, 0, 0, 0),
      (202, 22, 0, 1, ${19 * MM}, ${5.3 * MM}, ${21 * MM}, ${5.3 * MM}, 0, 0, 0, 0),
      (203, 23, 0, 1, ${19 * MM}, ${-5.3 * MM}, ${21 * MM}, ${-5.3 * MM}, 0, 0, 0, 0);
  `);

  const res = runDrc(db, {
    rules: ["silkscreenSilkscreen"],
    params: { silkscreenSilkscreen: { minMm: 0.25 } },
  });
  const pairs = res.rows
    .map((r: any) => [r.objectIdA, r.objectIdB].sort().join("-"))
    .sort();
  assert.deepEqual(pairs, ["10-20", "11-23"]);
  for (const row of res.rows) {
    assert.equal(row.actualValue, "0.1000");
  }

  // 验证 90° 弧（圆心不在弧上）：CCW 劣弧经过第一象限，CW 优弧经过二/三/四象限
  const db90 = makeMinimalDb(t);
  db90.exec(`
    INSERT INTO graphic_path VALUES
      (30, 1004, 2, 'arc_ccw', 0, 0, 0, 0, ${0.2 * MM}, 0, ''),
      (31, 1004, 2, 'arc_cw',  0, 0, 0, 0, ${0.2 * MM}, 0, ''),
      (40, 1004, 1, 'probe_ccw_q3', 0, 0, 0, 0, ${0.2 * MM}, 0, ''),
      (41, 1004, 1, 'probe_cw_q3',  0, 0, 0, 0, ${0.2 * MM}, 0, '');
    INSERT INTO graphic_path_segment VALUES
      (300, 30, 0, 2, ${5 * MM}, 0, 0, ${5 * MM}, 0, 0, ${5 * MM}, 0),
      (301, 31, 0, 2, ${25 * MM}, 0, ${20 * MM}, ${5 * MM}, ${20 * MM}, 0, ${5 * MM}, 1),
      (400, 40, 0, 1, ${-5.3 * MM}, ${-0.5 * MM}, ${-5.3 * MM}, ${0.5 * MM}, 0, 0, 0, 0),
      (401, 41, 0, 1, ${14.7 * MM}, ${-0.5 * MM}, ${14.7 * MM}, ${0.5 * MM}, 0, 0, 0, 0);
  `);
  const res90 = runDrc(db90, {
    rules: ["silkscreenSilkscreen"],
    params: { silkscreenSilkscreen: { minMm: 0.25 } },
  });
  assert.equal(res90.rows.length, 1);
  assert.deepEqual([res90.rows[0].objectIdA, res90.rows[0].objectIdB].sort(), ["31", "41"]);
  assert.equal(res90.rows[0].actualValue, "0.1000");

  // 验证 trace_segment 的三点中点语义完全未变（cx/cy 是弧上中点而非圆心）
  const traceArc = trackShape({
    segment_type: 2,
    x1_mm: 5 * MM,
    y1_mm: 0,
    cx_mm: Math.round(5 * MM * Math.SQRT1_2),
    cy_mm: Math.round(5 * MM * Math.SQRT1_2),
    x2_mm: 0,
    y2_mm: 5 * MM,
    radius_mm: 5 * MM,
    width_mm: 0.2 * MM,
  });
  assert.ok(traceArc && traceArc.parts.length === 1 && traceArc.parts[0].t === "arc");
  assert.ok(Math.abs(traceArc.parts[0].cx) < 10 && Math.abs(traceArc.parts[0].cy) < 10);
  assert.ok(Math.abs(traceArc.parts[0].radius - 5 * MM) < 10);
});

test("1b. 丝印 graphic_path source_shape_type=4 整圆（KiCad 原生圆心与 Altium 左下角原点）空心环间距", (t) => {
  const db = makeMinimalDb(t);
  // KiCad 整圆：圆心 (0,0)，直径 10mm (R=5mm)，线宽 0.2mm (r=0.1mm)，无子段
  // Altium 整圆：origin=(10, -5) (左下角)，宽高 10mm -> 圆心 (15,0)，R=5mm，线宽 0.2mm，带 segment_type=2 子段
  // 探针 A：位于 KiCad 圆心 (0,0)，距环内壁 4.9mm (> 0.5mm，不应误报为实心圆重叠)
  // 探针 B：位于 KiCad 圆外侧 x=5.3mm，距环外壁 0.1mm (< 0.25mm，应违例)
  // 探针 C：位于 Altium 圆外侧 x=20.3mm，距环外壁 0.1mm (< 0.25mm，应违例)
  // 探针 D：位于 KiCad 圆无子段同构的纯 segment_type=3 图形上，验证 segment_type=3 路径
  db.exec(`
    INSERT INTO graphic_path VALUES
      (1, 1004, 4, 'F.SilkS', 0, 0, ${10 * MM}, ${10 * MM}, ${0.2 * MM}, 1, ''),
      (2, 1004, 4, 'altium_arc', ${10 * MM}, ${-5 * MM}, ${10 * MM}, ${10 * MM}, ${0.2 * MM}, 1, ''),
      (3, 1004, 4, 'F.SilkS', ${40 * MM}, 0, 0, 0, ${0.2 * MM}, 1, ''),
      (10, 1004, 1, 'probe_inside', 0, 0, 0, 0, ${0.2 * MM}, 0, ''),
      (11, 1004, 1, 'probe_outer_kicad', 0, 0, 0, 0, ${0.2 * MM}, 0, ''),
      (12, 1004, 1, 'probe_outer_altium', 0, 0, 0, 0, ${0.2 * MM}, 0, ''),
      (13, 1004, 1, 'probe_outer_seg3', 0, 0, 0, 0, ${0.2 * MM}, 0, '');
    INSERT INTO graphic_path_segment VALUES
      (20, 2, 0, 2, ${20 * MM}, 0, ${20 * MM}, 0, ${15 * MM}, 0, ${5 * MM}, 0),
      (30, 3, 0, 3, ${45 * MM}, 0, ${45 * MM}, 0, ${40 * MM}, 0, ${5 * MM}, 0),
      (100, 10, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0),
      (101, 11, 0, 1, ${5.3 * MM}, ${-0.5 * MM}, ${5.3 * MM}, ${0.5 * MM}, 0, 0, 0, 0),
      (102, 12, 0, 1, ${20.3 * MM}, ${-0.5 * MM}, ${20.3 * MM}, ${0.5 * MM}, 0, 0, 0, 0),
      (103, 13, 0, 1, ${45.3 * MM}, ${-0.5 * MM}, ${45.3 * MM}, ${0.5 * MM}, 0, 0, 0, 0);
  `);

  const res = runDrc(db, {
    rules: ["silkscreenSilkscreen"],
    params: { silkscreenSilkscreen: { minMm: 0.25 } },
  });
  const pairs = res.rows
    .map((r: any) => [r.objectIdA, r.objectIdB].sort().join("-"))
    .sort();
  assert.deepEqual(pairs, ["1-11", "12-2", "13-3"]);
  for (const row of res.rows) {
    assert.equal(row.actualValue, "0.1000");
  }
});

test("2. 单规则超 20 万违例不令 all 整单 409：明确 partial/complete=false/passed=false/下限并继续其它规则", (t) => {
  const db = makeMinimalDb(t);
  // 640 个彼此重叠且各属不同网络的短走线 -> 640 * 639 / 2 = 204,480 > 200,000 违例
  // 另加一个 45° 器件以触发 componentAngle 规则，验证其它规则仍继续运行。
  db.exec("BEGIN");
  const insertNet = db.prepare("INSERT INTO constraint_net VALUES (?, ?, '', '', '', '', 0, 0)");
  const insertSeg = db.prepare(
    "INSERT INTO trace_segment VALUES (?, 1, 1, 0, 0, 100000, 0, 200000, 0, 0, 0, 0, ?)",
  );
  for (let i = 1; i <= 640; i++) {
    insertNet.run(i, `N${i}`);
    insertSeg.run(i, `{"netId":${i}}`);
  }
  db.exec("INSERT INTO component_instance VALUES (9001, 'U1', 1, 0, 5000000, 5000000, 45, 0, '')");
  db.exec("COMMIT");

  const allRes = runDrc(db, {
    rules: "all",
    params: { differentNet: { minMm: 0.2 } },
  });
  assert.equal(allRes.ok, true);
  assert.equal(allRes.partial, true);
  assert.equal(allRes.truncated, true);
  assert.equal(allRes.summary.partial, true);
  assert.equal(allRes.summary.truncated, true);
  assert.equal(allRes.summary.complete, false);
  assert.equal(allRes.summary.passed, false);
  assert.equal(allRes.summary.errorsLowerBound, true);
  assert.equal(allRes.summary.minErrors, allRes.summary.errors);
  assert.ok(allRes.summary.errors >= 200_001);
  assert.equal(allRes.rows.length, 1000, "默认 limit 下应完整保留已收集的前 1000 条有效违例");
  assert.ok(allRes.warnings.some((w: string) => w.includes("differentNet") && w.includes("下限")));

  const diffStat = allRes.results.find((r: any) => r.id === "differentNet");
  assert.ok(diffStat);
  assert.equal(diffStat.count, 200_000);
  assert.equal(diffStat.minCount, 200_000);
  assert.equal(diffStat.countLowerBound, true);
  assert.equal(diffStat.partial, true);
  assert.equal(diffStat.truncated, true);

  const angleStat = allRes.results.find((r: any) => r.id === "componentAngle");
  assert.ok(angleStat);
  assert.equal(angleStat.count, 1);
  assert.equal(angleStat.partial, false);
  assert.equal(angleStat.countLowerBound, false);

  // 单项接口兼容：不抛 409，返回相同 partial/truncated/下限字段
  const singleRes = runDrc(db, {
    rules: ["differentNet"],
    params: { differentNet: { minMm: 0.2 } },
  });
  assert.equal(singleRes.ok, true);
  assert.equal(singleRes.partial, true);
  assert.equal(singleRes.truncated, true);
  assert.equal(singleRes.summary.complete, false);
  assert.equal(singleRes.summary.passed, false);
  assert.equal(singleRes.results[0].count, 200_000);
  assert.equal(singleRes.results[0].countLowerBound, true);
});

test("3. 当前修订 Ready 且明确 rule_removed 的空铜面不告警；其余空/失效/未铺状态仍告警", (t) => {
  const mkBoardWithPour = (
    actualRow: string | null,
    baseRev = 2,
  ) => {
    const db = makeMinimalDb(t);
    db.exec(`
      INSERT INTO constraint_net VALUES (1, 'GND', '', '', '', '', 0, 0);
      INSERT INTO copper_pour VALUES (50, 1, 1, 'P1', '', '');
      INSERT INTO copper_pour_geometry VALUES (500, 50, 'BASE', ${baseRev}, 0, 1, '', 'lite_native_ts');
      ${actualRow ?? ""}
    `);
    return db;
  };

  // 合法 rule_removed 空铜面：fill_state=2、当前修订、0 region、diagnostic.empty_cause === "rule_removed"
  const okDb = mkBoardWithPour(
    `INSERT INTO copper_pour_geometry VALUES (501, 50, 'ACTUAL', 2, 1, 2, '${JSON.stringify({ ok: true, empty_cause: "rule_removed" })}', 'lite_native_ts');`,
    2,
  );
  const okBoard = new Board(okDb, ["isolatedCopper"]);
  assert.equal(okBoard.warnings.size, 0);
  const okRes = runDrc(okDb, { rules: ["isolatedCopper"] });
  assert.equal(okRes.summary.complete, true);
  assert.equal(okRes.summary.passed, true);
  assert.equal(okRes.warnings.length, 0);

  // 以下场景全部必须告警且不得 complete/passed
  const badCases: Array<[string, string | null, number]> = [
    [
      "blocker_cover",
      `INSERT INTO copper_pour_geometry VALUES (501, 50, 'ACTUAL', 2, 1, 2, '${JSON.stringify({ ok: true, empty_cause: "blocker_cover" })}', 'lite_native_ts');`,
      2,
    ],
    [
      "not_empty",
      `INSERT INTO copper_pour_geometry VALUES (501, 50, 'ACTUAL', 2, 1, 2, '${JSON.stringify({ ok: true, empty_cause: "not_empty" })}', 'lite_native_ts');`,
      2,
    ],
    [
      "ok_false",
      `INSERT INTO copper_pour_geometry VALUES (501, 50, 'ACTUAL', 2, 1, 2, '${JSON.stringify({ ok: false, empty_cause: "rule_removed" })}', 'lite_native_ts');`,
      2,
    ],
    [
      "empty_diagnostic",
      `INSERT INTO copper_pour_geometry VALUES (501, 50, 'ACTUAL', 2, 1, 2, '', 'lite_native_ts');`,
      2,
    ],
    [
      "malformed_diagnostic",
      `INSERT INTO copper_pour_geometry VALUES (501, 50, 'ACTUAL', 2, 1, 2, '{bad json', 'lite_native_ts');`,
      2,
    ],
    [
      "stale_source_rev",
      `INSERT INTO copper_pour_geometry VALUES (501, 50, 'ACTUAL', 1, 1, 2, '${JSON.stringify({ ok: true, empty_cause: "rule_removed" })}', 'lite_native_ts');`,
      2,
    ],
    [
      "not_ready_fill_state_1",
      `INSERT INTO copper_pour_geometry VALUES (501, 50, 'ACTUAL', 2, 1, 1, '${JSON.stringify({ ok: true, empty_cause: "rule_removed" })}', 'lite_native_ts');`,
      2,
    ],
    [
      "not_ready_fill_state_4",
      `INSERT INTO copper_pour_geometry VALUES (501, 50, 'ACTUAL', 2, 1, 4, '${JSON.stringify({ ok: true, empty_cause: "rule_removed" })}', 'lite_native_ts');`,
      2,
    ],
    [
      "missing_actual",
      null,
      2,
    ],
  ];

  for (const [label, actualRow, baseRev] of badCases) {
    const db = mkBoardWithPour(actualRow, baseRev);
    const res = runDrc(db, { rules: ["isolatedCopper"] });
    assert.equal(res.summary.complete, false, `${label} 不应 complete`);
    assert.equal(res.summary.passed, false, `${label} 不应 passed`);
    assert.ok(
      res.warnings.some((w: string) => w.includes("部分铺铜缺少有效填充")),
      `${label} 应告警缺少有效填充`,
    );
  }
});

test("超过 20 万个唯一丝印对仍精确计数并限制明细",t=>{
  const db=makeMinimalDb(t);
  db.exec(`WITH RECURSIVE ids(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM ids WHERE i<635)
    INSERT INTO graphic_path(id,layer_id,source_shape_type,line_width_mm) SELECT i,1004,1,20000 FROM ids;
    INSERT INTO graphic_path_segment(id,graphic_path_id,seq_no,segment_type,x1_mm,y1_mm,x2_mm,y2_mm)
       SELECT id,id,0,1,0,0,10000,0 FROM graphic_path;`);
  const result=runDrc(db,{rules:["silkscreenSilkscreen"],limit:10});
  assert.equal(result.summary.errors,635*634/2);
  assert.equal(result.partial,false);
  assert.equal(result.rows.length,10);
});
