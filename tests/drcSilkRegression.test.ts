import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { runDrc } from "../src/service";
import { sweep } from "../src/service/drc/drcSweep";

const MM = 1_000_000;

function makeSilkDb(t: test.TestContext): DatabaseSync {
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
    CREATE TABLE graphic_label(id INTEGER, layer_id INTEGER, text TEXT, origin_x_mm REAL, origin_y_mm REAL, font_size_mm REAL, text_width_mm REAL, text_height_mm REAL, box_left_mm REAL, box_bottom_mm REAL, box_width_mm REAL, box_height_mm REAL, rotation_deg REAL, is_designator INTEGER);
    CREATE TABLE object_catalog(id INTEGER, row_id INTEGER, layer_row_id INTEGER, net_row_id INTEGER);
    INSERT INTO layer VALUES
      (1, 0, 'Top', 'Top', 1, 1),
      (2, 1, 'Bottom', 'Bottom', 1, 1),
      (1004, -1, 'TopSilk', 'F.SilkS', 0, 2),
      (1005, -1, 'BottomSilk', 'B.SilkS', 0, 2);
  `);
  return db;
}

function pairIds(rows: any[]): string[] {
  return rows
    .map((r) => [String(r.objectIdA), String(r.objectIdB)].sort().join("-"))
    .sort();
}

test("1. 独立同宽叠线：完全重合与部分共线重叠在显式 minMm 和缺省接触检查下均必须报违例", (t) => {
  const db = makeSilkDb(t);
  db.exec(`
    INSERT INTO graphic_path VALUES
      (10, 1004, 2, 'altium', 0, 0, ${5 * MM}, 0, ${0.15 * MM}, 0, ''),
      (11, 1004, 2, 'altium', 0, 0, ${5 * MM}, 0, ${0.15 * MM}, 0, ''),
      (20, 1004, 2, 'altium', ${10 * MM}, 0, ${5 * MM}, 0, ${0.15 * MM}, 0, ''),
      (21, 1004, 2, 'altium', ${12 * MM}, 0, ${5 * MM}, 0, ${0.15 * MM}, 0, '');
    INSERT INTO graphic_path_segment VALUES
      (100, 10, 0, 1, 0, 0, ${5 * MM}, 0, 0, 0, 0, 0),
      (101, 11, 0, 1, 0, 0, ${5 * MM}, 0, 0, 0, 0, 0),
      (200, 20, 0, 1, ${10 * MM}, 0, ${15 * MM}, 0, 0, 0, 0, 0),
      (201, 21, 0, 1, ${12 * MM}, 0, ${17 * MM}, 0, 0, 0, 0, 0);
  `);

  const withMin = runDrc(db, {
    rules: ["silkscreenSilkscreen"],
    params: { silkscreenSilkscreen: { minMm: 0.15 } },
  });
  assert.deepEqual(pairIds(withMin.rows), ["10-11", "20-21"]);
  assert.ok(withMin.rows.every((r: any) => r.actualValue === "0.0000"));

  const contactOnly = runDrc(db, { rules: ["silkscreenSilkscreen"] });
  assert.deepEqual(pairIds(contactOnly.rows), ["10-11", "20-21"]);
  assert.ok(contactOnly.warnings.some((w: string) => w.includes("仅检查接触")));
});

test("2. 不同器件跨线：同宽交叉与近距未交叉均必须报违例", (t) => {
  const db = makeSilkDb(t);
  db.exec(`
    INSERT INTO component_instance VALUES
      (100, 'U1', 1, 0, 0, 0, 0, 0, ''),
      (200, 'U2', 1, 0, 0, 0, 0, 0, '');
    INSERT INTO object_node VALUES
      (1, 100, 0),
      (2, 200, 0),
      (3, 10, 1),
      (4, 11, 2),
      (5, 20, 1),
      (6, 21, 2);
    INSERT INTO graphic_path VALUES
      (10, 1004, 2, 'altium', 0, 0, ${4 * MM}, 0, ${0.15 * MM}, 0, ''),
      (11, 1004, 2, 'altium', ${2 * MM}, ${-2 * MM}, 0, ${4 * MM}, ${0.15 * MM}, 0, ''),
      (20, 1004, 2, 'altium', ${10 * MM}, 0, ${4 * MM}, 0, ${0.15 * MM}, 0, ''),
      (21, 1004, 2, 'altium', ${10 * MM}, ${0.23 * MM}, ${4 * MM}, 0, ${0.15 * MM}, 0, '');
    INSERT INTO graphic_path_segment VALUES
      (100, 10, 0, 1, 0, 0, ${4 * MM}, 0, 0, 0, 0, 0),
      (101, 11, 0, 1, ${2 * MM}, ${-2 * MM}, ${2 * MM}, ${2 * MM}, 0, 0, 0, 0),
      (200, 20, 0, 1, ${10 * MM}, 0, ${14 * MM}, 0, 0, 0, 0, 0),
      (201, 21, 0, 1, ${10 * MM}, ${0.23 * MM}, ${14 * MM}, ${0.23 * MM}, 0, 0, 0, 0);
  `);

  const res = runDrc(db, {
    rules: ["silkscreenSilkscreen"],
    params: { silkscreenSilkscreen: { minMm: 0.15 } },
  });
  assert.deepEqual(pairIds(res.rows), ["10-11", "20-21"]);
  const byPair = new Map(res.rows.map((r: any) => [[r.objectIdA, r.objectIdB].sort().join("-"), r.actualValue]));
  assert.equal(byPair.get("10-11"), "0.0000");
  assert.equal(byPair.get("20-21"), "0.0800");
});

test("3. 同层间距不足：顶面与底面不足阈值报精确净距，达标不报", (t) => {
  const db = makeSilkDb(t);
  // 线宽 0.12mm (半宽 0.06mm)；中心距 0.20mm -> 净距 0.08mm；中心距 0.32mm -> 净距 0.20mm
  // 底面中心距 0.18mm -> 净距 0.06mm
  db.exec(`
    INSERT INTO graphic_path VALUES
      (1, 1004, 2, 'altium', 0, 0, ${4 * MM}, 0, ${0.12 * MM}, 0, ''),
      (2, 1004, 2, 'altium', 0, ${0.2 * MM}, ${4 * MM}, 0, ${0.12 * MM}, 0, ''),
      (3, 1004, 2, 'altium', 0, ${5 * MM}, ${4 * MM}, 0, ${0.12 * MM}, 0, ''),
      (4, 1004, 2, 'altium', 0, ${5.32 * MM}, ${4 * MM}, 0, ${0.12 * MM}, 0, ''),
      (5, 1005, 2, 'altium', 0, 0, ${4 * MM}, 0, ${0.12 * MM}, 0, ''),
      (6, 1005, 2, 'altium', 0, ${0.18 * MM}, ${4 * MM}, 0, ${0.12 * MM}, 0, '');
    INSERT INTO graphic_path_segment VALUES
      (10, 1, 0, 1, 0, 0, ${4 * MM}, 0, 0, 0, 0, 0),
      (20, 2, 0, 1, 0, ${0.2 * MM}, ${4 * MM}, ${0.2 * MM}, 0, 0, 0, 0),
      (30, 3, 0, 1, 0, ${5 * MM}, ${4 * MM}, ${5 * MM}, 0, 0, 0, 0),
      (40, 4, 0, 1, 0, ${5.32 * MM}, ${4 * MM}, ${5.32 * MM}, 0, 0, 0, 0),
      (50, 5, 0, 1, 0, 0, ${4 * MM}, 0, 0, 0, 0, 0),
      (60, 6, 0, 1, 0, ${0.18 * MM}, ${4 * MM}, ${0.18 * MM}, 0, 0, 0, 0);
  `);

  const res = runDrc(db, {
    rules: ["silkscreenSilkscreen"],
    params: { silkscreenSilkscreen: { minMm: 0.15 } },
  });
  assert.deepEqual(pairIds(res.rows), ["1-2", "5-6"]);
  const top = res.rows.find((r: any) => r.layerId === 1004);
  const bot = res.rows.find((r: any) => r.layerId === 1005);
  assert.equal(top.actualValue, "0.0800");
  assert.equal(bot.actualValue, "0.0600");
});

test("4. 不同层：顶底丝印线与文字完全重合不得报违例", (t) => {
  const db = makeSilkDb(t);
  db.exec(`
    INSERT INTO graphic_path VALUES
      (1, 1004, 2, 'altium', 0, 0, ${5 * MM}, 0, ${0.15 * MM}, 0, ''),
      (2, 1005, 2, 'altium', 0, 0, ${5 * MM}, 0, ${0.15 * MM}, 0, ''),
      (3, 1005, 2, 'altium', ${20 * MM}, 0, ${4 * MM}, 0, ${0.15 * MM}, 0, '');
    INSERT INTO graphic_path_segment VALUES
      (10, 1, 0, 1, 0, 0, ${5 * MM}, 0, 0, 0, 0, 0),
      (20, 2, 0, 1, 0, 0, ${5 * MM}, 0, 0, 0, 0, 0),
      (30, 3, 0, 1, ${20 * MM}, 0, ${24 * MM}, 0, 0, 0, 0, 0);
    INSERT INTO graphic_label VALUES
      (40, 1004, 'U1', ${20 * MM}, 0, ${1 * MM}, ${2 * MM}, ${1 * MM}, ${20 * MM}, ${-0.5 * MM}, ${2 * MM}, ${1 * MM}, 0, 1);
  `);

  const res = runDrc(db, {
    rules: ["silkscreenSilkscreen"],
    params: { silkscreenSilkscreen: { minMm: 0.2 } },
  });
  assert.equal(res.rows.length, 0);
});

test("5. 文字：同器件位号压外框必须报告，位号互压同时命中 refDesCrossing，远离文字不误报", (t) => {
  const db = makeSilkDb(t);
  db.exec(`
    INSERT INTO component_instance VALUES
      (100, 'U1', 1, 0, 0, 0, 0, 0, ''),
      (200, 'U2', 1, 0, ${1 * MM}, 0, 0, 0, '');
    INSERT INTO object_node VALUES
      (1, 100, 0),
      (2, 200, 0),
      (3, 10, 1),
      (4, 20, 1),
      (5, 21, 2);
    INSERT INTO graphic_path VALUES
      (10, 1004, 2, 'altium', 0, 0, ${4 * MM}, 0, ${0.15 * MM}, 0, '');
    INSERT INTO graphic_path_segment VALUES
      (100, 10, 0, 1, 0, 0, ${4 * MM}, 0, 0, 0, 0, 0);
    INSERT INTO graphic_label VALUES
      (20, 1004, 'U1', 0, 0, ${1 * MM}, ${2 * MM}, ${1 * MM}, 0, ${-0.5 * MM}, ${2 * MM}, ${1 * MM}, 0, 1),
      (21, 1004, 'U2', ${1 * MM}, 0, ${1 * MM}, ${2 * MM}, ${1 * MM}, ${1 * MM}, ${-0.5 * MM}, ${2 * MM}, ${1 * MM}, 0, 1),
      (22, 1004, 'OK', ${30 * MM}, ${30 * MM}, ${1 * MM}, ${2 * MM}, ${1 * MM}, ${30 * MM}, ${30 * MM}, ${2 * MM}, ${1 * MM}, 0, 1);
  `);

  const silk = runDrc(db, {
    rules: ["silkscreenSilkscreen"],
    params: { silkscreenSilkscreen: { minMm: 0.15 } },
  });
  assert.deepEqual(pairIds(silk.rows), ["10-20", "10-21", "20-21"]);
  assert.ok(silk.warnings.some((w: string) => w.includes("包围框估算")));

  const cross = runDrc(db, { rules: ["refDesCrossing"] });
  assert.deepEqual(pairIds(cross.rows), ["20-21"]);
});

test("6. 弧线：圆心弧净距、CW/CCW 半圆方向隔离与整圆 source_shape_type=4 空心环", (t) => {
  const db = makeSilkDb(t);
  // 弧 1（CCW 上半圆，圆心 (0,0), R=5, w=0.2）；弧 2（CW 下半圆，圆心 (0,0), R=5, w=0.2）
  // 使用两个不同圆心避免共享端点自碰：弧 1 圆心 (0,0), 弧 2 圆心 (0, 10.3) 走下半圆（顶/底极点差 0.30mm，减半宽各 0.10mm = 0.1000mm）
  // 探针 3 位于 (0, -5.3) 在弧 1 对侧，距弧 1 极远不应误报
  // 整圆 4 圆心 (30,0), R=5, w=0.2（KiCad 原生圆心）
  //   探针 5 在圆心 (30,0) -> 空心内部，0 误报
  //   探针 6 穿过圆边 x=35 -> 0.0000 违例
  //   探针 7 在外侧底部 (x=29.5..30.5, y=-5.3) -> 0.1000 违例（远离探针 6）
  db.exec(`
    INSERT INTO graphic_path VALUES
      (1, 1004, 3, 'arc_ccw', 0, 0, 0, 0, ${0.2 * MM}, 0, ''),
      (2, 1004, 3, 'arc_cw',  0, 0, 0, 0, ${0.2 * MM}, 0, ''),
      (3, 1004, 2, 'probe_opp', 0, 0, 0, 0, ${0.2 * MM}, 0, ''),
      (4, 1004, 4, 'F.SilkS', ${30 * MM}, 0, ${10 * MM}, ${10 * MM}, ${0.2 * MM}, 1, ''),
      (5, 1004, 2, 'probe_center', 0, 0, 0, 0, ${0.2 * MM}, 0, ''),
      (6, 1004, 2, 'probe_cross', 0, 0, 0, 0, ${0.2 * MM}, 0, ''),
      (7, 1004, 2, 'probe_outer', 0, 0, 0, 0, ${0.2 * MM}, 0, '');
    INSERT INTO graphic_path_segment VALUES
      (10, 1, 0, 2, ${5 * MM}, 0, ${-5 * MM}, 0, 0, 0, ${5 * MM}, 0),
      (20, 2, 0, 2, ${5 * MM}, ${10.3 * MM}, ${-5 * MM}, ${10.3 * MM}, 0, ${10.3 * MM}, ${5 * MM}, 1),
      (30, 3, 0, 1, ${-1 * MM}, ${-5.3 * MM}, ${1 * MM}, ${-5.3 * MM}, 0, 0, 0, 0),
      (50, 5, 0, 1, ${30 * MM}, 0, ${30 * MM}, 0, 0, 0, 0, 0),
      (60, 6, 0, 1, ${34 * MM}, 0, ${36 * MM}, 0, 0, 0, 0, 0),
      (70, 7, 0, 1, ${29.5 * MM}, ${-5.3 * MM}, ${30.5 * MM}, ${-5.3 * MM}, 0, 0, 0, 0);
  `);

  const res = runDrc(db, {
    rules: ["silkscreenSilkscreen"],
    params: { silkscreenSilkscreen: { minMm: 0.2 } },
  });
  assert.deepEqual(pairIds(res.rows), ["1-2", "4-6", "4-7"]);
  const byPair = new Map(res.rows.map((r: any) => [[r.objectIdA, r.objectIdB].sort().join("-"), r.actualValue]));
  assert.equal(byPair.get("1-2"), "0.1000");
  assert.equal(byPair.get("4-6"), "0.0000");
  assert.equal(byPair.get("4-7"), "0.1000");
});

test("7. 独立图案间真实碰撞、单 graphic_path 多段不自碰及 sweep 候选唯一性", (t) => {
  const db = makeSilkDb(t);
  // 矩形 1（单 graphic_path 4 段）：[0,2]×[0,2], w=0.12 -> 自身内部 0 碰撞
  // 矩形 2（单 graphic_path 4 段）：[2.2,4.2]×[0,2], w=0.12 -> 与矩形 1 净距 0.2 - 0.12 = 0.0800mm
  // 填充丝印 area_figure 3：[10,12]×[0,2] 与独立线 4：[11,13] y=1 重叠 -> 0.0000mm
  db.exec(`
    INSERT INTO graphic_path VALUES
      (1, 1004, 3, 'kicad_rect1', 0, 0, ${2 * MM}, ${2 * MM}, ${0.12 * MM}, 1, ''),
      (2, 1004, 3, 'kicad_rect2', ${2.2 * MM}, 0, ${2 * MM}, ${2 * MM}, ${0.12 * MM}, 1, ''),
      (4, 1004, 2, 'stroke_on_area', ${11 * MM}, ${1 * MM}, ${2 * MM}, 0, ${0.15 * MM}, 0, '');
    INSERT INTO graphic_path_segment VALUES
      (10, 1, 0, 1, 0, 0, ${2 * MM}, 0, 0, 0, 0, 0),
      (11, 1, 1, 1, ${2 * MM}, 0, ${2 * MM}, ${2 * MM}, 0, 0, 0, 0),
      (12, 1, 2, 1, ${2 * MM}, ${2 * MM}, 0, ${2 * MM}, 0, 0, 0, 0),
      (13, 1, 3, 1, 0, ${2 * MM}, 0, 0, 0, 0, 0, 0),
      (20, 2, 0, 1, ${2.2 * MM}, 0, ${4.2 * MM}, 0, 0, 0, 0, 0),
      (21, 2, 1, 1, ${4.2 * MM}, 0, ${4.2 * MM}, ${2 * MM}, 0, 0, 0, 0),
      (22, 2, 2, 1, ${4.2 * MM}, ${2 * MM}, ${2.2 * MM}, ${2 * MM}, 0, 0, 0, 0),
      (23, 2, 3, 1, ${2.2 * MM}, ${2 * MM}, ${2.2 * MM}, 0, 0, 0, 0, 0),
      (40, 4, 0, 1, ${11 * MM}, ${1 * MM}, ${13 * MM}, ${1 * MM}, 0, 0, 0, 0);
    INSERT INTO area_figure VALUES
      (3, 0, 1004, 'silk_fill', ${10 * MM}, 0, ${2 * MM}, ${2 * MM}, 0, 0, '', '');
  `);

  const res = runDrc(db, {
    rules: ["silkscreenSilkscreen"],
    params: { silkscreenSilkscreen: { minMm: 0.15 } },
  });
  assert.deepEqual(pairIds(res.rows), ["1-2", "3-4"]);
  const byPair = new Map(res.rows.map((r: any) => [[r.objectIdA, r.objectIdB].sort().join("-"), r.actualValue]));
  assert.equal(byPair.get("1-2"), "0.0800");
  assert.equal(byPair.get("3-4"), "0.0000");

  // 直接核查 sweep 空间索引在大量重叠丝印对象上无重复候选对
  const items = Array.from({ length: 60 }, (_, i) => ({
    kind: "Silk",
    id: String(i + 1),
    owner: "",
    minX: (i % 10) * 100_000,
    maxX: (i % 10) * 100_000 + 2_000_000,
    minY: Math.floor(i / 10) * 100_000,
    maxY: Math.floor(i / 10) * 100_000 + 2_000_000,
  }));
  const seen = new Set<string>();
  let total = 0;
  for (const [a, b] of sweep(items, 0.2 * MM)) {
    const k = [a.id, b.id].sort().join("-");
    assert.equal(seen.has(k), false, `sweep 产生重复候选对: ${k}`);
    seen.add(k);
    total++;
  }
  assert.equal(total, (60 * 59) / 2);
});

test("8. scope 过滤：bbox、layers/layerNames、refDesPattern 与未匹配告警", (t) => {
  const db = makeSilkDb(t);
  db.exec(`
    INSERT INTO component_instance VALUES
      (100, 'U1', 1, 0, 0, 0, 0, 0, ''),
      (200, 'U2', 1, 0, 0, 0, 0, 0, '');
    INSERT INTO graphic_path VALUES
      (1, 1004, 2, 'top_near_a', 0, 0, ${4 * MM}, 0, ${0.15 * MM}, 0, ''),
      (2, 1004, 2, 'top_near_b', 0, ${0.23 * MM}, ${4 * MM}, 0, ${0.15 * MM}, 0, ''),
      (3, 1004, 2, 'top_far_a', ${50 * MM}, ${50 * MM}, ${4 * MM}, 0, ${0.15 * MM}, 0, ''),
      (4, 1004, 2, 'top_far_b', ${50 * MM}, ${50.23 * MM}, ${4 * MM}, 0, ${0.15 * MM}, 0, ''),
      (5, 1005, 2, 'bot_a', 0, 0, ${4 * MM}, 0, ${0.15 * MM}, 0, ''),
      (6, 1005, 2, 'bot_b', 0, ${0.23 * MM}, ${4 * MM}, 0, ${0.15 * MM}, 0, '');
    INSERT INTO graphic_path_segment VALUES
      (10, 1, 0, 1, 0, 0, ${4 * MM}, 0, 0, 0, 0, 0),
      (20, 2, 0, 1, 0, ${0.23 * MM}, ${4 * MM}, ${0.23 * MM}, 0, 0, 0, 0),
      (30, 3, 0, 1, ${50 * MM}, ${50 * MM}, ${54 * MM}, ${50 * MM}, 0, 0, 0, 0),
      (40, 4, 0, 1, ${50 * MM}, ${50.23 * MM}, ${54 * MM}, ${50.23 * MM}, 0, 0, 0, 0),
      (50, 5, 0, 1, 0, 0, ${4 * MM}, 0, 0, 0, 0, 0),
      (60, 6, 0, 1, 0, ${0.23 * MM}, ${4 * MM}, ${0.23 * MM}, 0, 0, 0, 0);
    INSERT INTO graphic_label VALUES
      (70, 1004, 'U1', ${20 * MM}, ${20 * MM}, ${1 * MM}, ${2 * MM}, ${1 * MM}, ${20 * MM}, ${20 * MM}, ${2 * MM}, ${1 * MM}, 0, 1),
      (71, 1004, 'U2', ${21 * MM}, ${20 * MM}, ${1 * MM}, ${2 * MM}, ${1 * MM}, ${21 * MM}, ${20 * MM}, ${2 * MM}, ${1 * MM}, 0, 1);
  `);

  const byBbox = runDrc(db, {
    rules: ["silkscreenSilkscreen"],
    scope: { bbox: [-1, -1, 10, 10] },
    params: { silkscreenSilkscreen: { minMm: 0.15 } },
  });
  assert.deepEqual(pairIds(byBbox.rows), ["1-2", "5-6"]);

  const byLayerId = runDrc(db, {
    rules: ["silkscreenSilkscreen"],
    scope: { layers: [1004], bbox: [-1, -1, 10, 10] },
    params: { silkscreenSilkscreen: { minMm: 0.15 } },
  });
  assert.deepEqual(pairIds(byLayerId.rows), ["1-2"]);

  const byLayerName = runDrc(db, {
    rules: ["silkscreenSilkscreen"],
    scope: { layerNames: ["TopSilk"], bbox: [-1, -1, 10, 10] },
    params: { silkscreenSilkscreen: { minMm: 0.15 } },
  });
  assert.deepEqual(pairIds(byLayerName.rows), ["1-2"]);

  const byRef = runDrc(db, {
    rules: ["refDesCrossing"],
    scope: { refDesPattern: "U1" },
  });
  assert.deepEqual(pairIds(byRef.rows), ["70-71"]);

  const missLayer = runDrc(db, {
    rules: ["silkscreenSilkscreen"],
    scope: { layerNames: ["NoSuchSilk"] },
    params: { silkscreenSilkscreen: { minMm: 0.15 } },
  });
  assert.equal(missLayer.summary.passed, false);
  assert.ok(missLayer.warnings.some((w: string) => w.includes("未找到指定层")));

  const missRef = runDrc(db, {
    rules: ["refDesCrossing"],
    scope: { refDesPattern: "U99*" },
  });
  assert.equal(missRef.summary.passed, false);
  assert.ok(missRef.warnings.some((w: string) => w.includes("未找到匹配的器件位号")));
});
