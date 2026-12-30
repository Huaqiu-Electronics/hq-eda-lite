import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Board } from "../src/service/drc/drcBoard";

const MM = 1_000_000;

interface BoardDbOptions {
  withPrecisionColumn?: boolean;
  withGeometryTable?: boolean;
  uniqueRole?: boolean;
}

function makeBoardDb(t: test.TestContext, opts: BoardDbOptions = {}): DatabaseSync {
  const {
    withPrecisionColumn = true,
    withGeometryTable = true,
    uniqueRole = true,
  } = opts;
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
    CREATE TABLE copper_pour(id INTEGER PRIMARY KEY, layer_id INTEGER, net_id INTEGER, figure_name TEXT, properties_json TEXT, raw_geom_json TEXT);
    CREATE TABLE copper_pour_region(id INTEGER PRIMARY KEY, geometry_id INTEGER, seq_no INTEGER);
    CREATE TABLE copper_pour_contour(id INTEGER PRIMARY KEY, region_id INTEGER, contour_type INTEGER, seq_no INTEGER);
    CREATE TABLE copper_pour_segment(id INTEGER PRIMARY KEY, contour_id INTEGER, seq_no INTEGER, segment_type INTEGER, x1 REAL, y1 REAL, x2 REAL, y2 REAL, cx REAL, cy REAL, radius REAL, sweep_angle_deg REAL, extra_json TEXT);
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

  if (withGeometryTable) {
    const precisionDef = withPrecisionColumn ? ", precision_data BLOB DEFAULT NULL" : "";
    db.exec(`
      CREATE TABLE copper_pour_geometry(
        id INTEGER PRIMARY KEY,
        pour_id INTEGER,
        geom_role TEXT,
        source_rev INTEGER,
        generation INTEGER,
        fill_state INTEGER,
        diagnostic TEXT,
        origin TEXT${precisionDef}
      );
    `);
    if (uniqueRole) {
      db.exec(`CREATE UNIQUE INDEX uq_copper_geom_role ON copper_pour_geometry(pour_id, geom_role);`);
    }
  }

  return db;
}

function insertSquareRegion(
  db: DatabaseSync,
  geomId: bigint | number,
  regionId: number,
  contourId: number,
  segStartId: number,
  x0Mm = 0,
  y0Mm = 0,
  sizeMm = 10,
) {
  const x0 = x0Mm * MM;
  const y0 = y0Mm * MM;
  const x1 = (x0Mm + sizeMm) * MM;
  const y1 = (y0Mm + sizeMm) * MM;
  db.prepare(`INSERT INTO copper_pour_region(id, geometry_id, seq_no) VALUES (?, ?, 0)`).run(regionId, geomId);
  db.prepare(`INSERT INTO copper_pour_contour(id, region_id, contour_type, seq_no) VALUES (?, ?, 1, 0)`).run(contourId, regionId);
  const seg = db.prepare(
    `INSERT INTO copper_pour_segment(id, contour_id, seq_no, segment_type, x1, y1, x2, y2, cx, cy, radius, sweep_angle_deg, extra_json)
     VALUES (?, ?, ?, 1, ?, ?, ?, ?, 0, 0, 0, 0, '')`,
  );
  seg.run(segStartId, contourId, 0, x0, y0, x1, y0);
  seg.run(segStartId + 1, contourId, 1, x1, y0, x1, y1);
  seg.run(segStartId + 2, contourId, 2, x1, y1, x0, y1);
  seg.run(segStartId + 3, contourId, 3, x0, y1, x0, y0);
}

test("1. BASE/ACTUAL 槽位、0 长 BLOB 及 roles 去重顺序（BASE 在前）", (t) => {
  const db = makeBoardDb(t, { uniqueRole: false });
  const insertPour = db.prepare(
    `INSERT INTO copper_pour(id, layer_id, net_id, figure_name, properties_json, raw_geom_json) VALUES (?, ?, ?, ?, '', '')`,
  );
  const insertGeom = db.prepare(
    `INSERT INTO copper_pour_geometry(id, pour_id, geom_role, source_rev, generation, fill_state, diagnostic, origin, precision_data)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'test', ?)`,
  );

  // 101: 仅 BASE 非空，尽管 ACTUAL 有合法普通区域，也不应进入 conductors，无 warning
  insertPour.run(101, 1, 1, "base_only");
  insertGeom.run(1001, 101, "BASE", 1, 0, 0, "", new Uint8Array([1, 2, 3]));
  insertGeom.run(1002, 101, "ACTUAL", 1, 1, 2, "", null);
  insertSquareRegion(db, 1002, 10, 100, 1000, 0, 0, 5);

  // 102: 仅 ACTUAL 非空，无 region，不应归为普通空铜面（无 warning）
  insertPour.run(102, 2, 2, "actual_only");
  insertGeom.run(1003, 102, "BASE", 1, 0, 0, "", null);
  insertGeom.run(1004, 102, "ACTUAL", 1, 1, 2, "", new Uint8Array([9]));

  // 103: BASE 与选中的 ACTUAL 均非空 -> roles: ["BASE", "ACTUAL"]
  insertPour.run(103, 1, 3, "both_slots");
  insertGeom.run(1005, 103, "BASE", 2, 0, 0, "", new Uint8Array([4]));
  insertGeom.run(1006, 103, "ACTUAL", 2, 5, 2, "", new Uint8Array([5]));

  // 104: 0 长 BLOB 在 BASE（无 ACTUAL）
  insertPour.run(104, 2, 4, "zero_blob_base");
  insertGeom.run(1007, 104, "BASE", 1, 0, 0, "", new Uint8Array(0));

  // 105: 0 长 BLOB 在 ACTUAL
  insertPour.run(105, 1, 5, "zero_blob_actual");
  insertGeom.run(1008, 105, "BASE", 1, 0, 0, "", null);
  insertGeom.run(1009, 105, "ACTUAL", 1, 1, 2, "", new Uint8Array(0));

  // 106: 多条 BASE 非空 + ACTUAL 非空 -> 去重后 ["BASE", "ACTUAL"]
  insertPour.run(106, 2, 6, "dedup_base");
  insertGeom.run(1010, 106, "BASE", 1, 0, 0, "", new Uint8Array([7]));
  insertGeom.run(1011, 106, "BASE", 1, 0, 0, "", new Uint8Array([8]));
  insertGeom.run(1012, 106, "ACTUAL", 1, 1, 2, "", new Uint8Array([9]));

  const board = new Board(db, ["differentNet"]);
  assert.deepEqual(board.precisionPours, [
    { id: "101", roles: ["BASE"], layer: 1, net: 1 },
    { id: "102", roles: ["ACTUAL"], layer: 2, net: 2 },
    { id: "103", roles: ["BASE", "ACTUAL"], layer: 1, net: 3 },
    { id: "104", roles: ["BASE"], layer: 2, net: 4 },
    { id: "105", roles: ["ACTUAL"], layer: 1, net: 5 },
    { id: "106", roles: ["BASE", "ACTUAL"], layer: 2, net: 6 },
  ]);
  assert.equal(board.conductors.filter((c: any) => c.kind === "Copper").length, 0);
  assert.equal(board.warnings.size, 0);
});

test("2. 64 位整数 ID 精度保持与同 generation 下选中 ACTUAL 的精度标志", (t) => {
  const db = makeBoardDb(t, { uniqueRole: false });
  const pourA = 9007199254740993n; // MAX_SAFE_INTEGER + 2
  const pourB = 9007199254740995n; // MAX_SAFE_INTEGER + 4
  const maxId = 9223372036854775807n; // INT64_MAX
  const lowerId = 9223372036854775806n;

  const insertPour = db.prepare(
    `INSERT INTO copper_pour(id, layer_id, net_id, figure_name, properties_json, raw_geom_json) VALUES (?, ?, ?, ?, '', '')`,
  );
  const insertGeom = db.prepare(
    `INSERT INTO copper_pour_geometry(id, pour_id, geom_role, source_rev, generation, fill_state, diagnostic, origin, precision_data)
     VALUES (?, ?, ?, ?, ?, ?, '', 'test', ?)`,
  );

  // pourA: 同 generation，较高 64 位 ID 的 ACTUAL 含 precision_data -> 应被选中并记录
  insertPour.run(pourA, 1, 10, "p64_win_precision");
  insertGeom.run(9007199254741001n, pourA, "BASE", 1, 0, 0, null);
  insertGeom.run(lowerId, pourA, "ACTUAL", 1, 3, 2, null);
  insertGeom.run(maxId, pourA, "ACTUAL", 1, 3, 2, new Uint8Array([1]));

  // pourB: 同 generation，较高 64 位 ID 的 ACTUAL 为 NULL -> 应选中普通铜面，不记录
  insertPour.run(pourB, 2, 11, "p64_win_normal");
  insertGeom.run(9007199254741010n, pourB, "BASE", 1, 0, 0, null);
  insertGeom.run(9007199254741011n, pourB, "ACTUAL", 1, 4, 2, new Uint8Array([2]));
  insertGeom.run(9007199254741012n, pourB, "ACTUAL", 1, 4, 2, null);
  insertSquareRegion(db, 9007199254741012n, 20, 200, 2000, 10, 10, 5);

  const board = new Board(db, ["differentNet"]);
  assert.deepEqual(board.precisionPours, [
    { id: "9007199254740993", roles: ["ACTUAL"], layer: 1, net: 10 },
  ]);
  const coppers = board.conductors.filter((c: any) => c.kind === "Copper");
  assert.equal(coppers.length, 1);
  assert.equal(coppers[0].id, "9007199254740995");
  assert.equal(board.warnings.size, 0);
});

test("3. 混合普通铜区、精度铜区、rule_removed 空铜区与普通缺填充铜区", (t) => {
  const db = makeBoardDb(t);
  const insertPour = db.prepare(
    `INSERT INTO copper_pour(id, layer_id, net_id, figure_name, properties_json, raw_geom_json) VALUES (?, ?, ?, ?, '', '')`,
  );
  const insertGeom = db.prepare(
    `INSERT INTO copper_pour_geometry(id, pour_id, geom_role, source_rev, generation, fill_state, diagnostic, origin, precision_data)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'test', ?)`,
  );

  // 1: 普通有效铜区
  insertPour.run(1, 1, 1, "normal_copper");
  insertGeom.run(11, 1, "BASE", 1, 0, 0, "", null);
  insertGeom.run(12, 1, "ACTUAL", 1, 1, 2, "", null);
  insertSquareRegion(db, 12, 1, 1, 1, 0, 0, 10);

  // 2: 精度铜区
  insertPour.run(2, 1, 2, "precision_copper");
  insertGeom.run(21, 2, "BASE", 1, 0, 0, "", new Uint8Array([0xaa]));
  insertGeom.run(22, 2, "ACTUAL", 1, 1, 2, "", new Uint8Array([0xbb]));

  // 3: rule_removed 空铜区
  insertPour.run(3, 2, 3, "rule_removed_empty");
  insertGeom.run(31, 3, "BASE", 1, 0, 0, "", null);
  insertGeom.run(32, 3, "ACTUAL", 1, 1, 2, '{"empty_cause":"rule_removed","ok":true}', null);

  // 4: 普通缺填充空铜区（无 ACTUAL）
  insertPour.run(4, 2, 4, "normal_empty");
  insertGeom.run(41, 4, "BASE", 1, 0, 0, "", null);

  const board = new Board(db, ["differentNet"]);
  const coppers = board.conductors.filter((c: any) => c.kind === "Copper");
  assert.deepEqual(coppers.map((c: any) => c.id), ["1"]);
  assert.deepEqual(board.precisionPours, [
    { id: "2", roles: ["BASE", "ACTUAL"], layer: 1, net: 2 },
  ]);
  assert.deepEqual([...board.warnings], ["部分铺铜缺少有效填充，需重新铺铜"]);
});

test("4. 未选中 ACTUAL、非法 fill_state、非 BASE/ACTUAL 角色与孤儿记录不触发 precisionPours", (t) => {
  const db = makeBoardDb(t, { uniqueRole: false });
  const insertPour = db.prepare(
    `INSERT INTO copper_pour(id, layer_id, net_id, figure_name, properties_json, raw_geom_json) VALUES (?, ?, ?, ?, '', '')`,
  );
  const insertGeom = db.prepare(
    `INSERT INTO copper_pour_geometry(id, pour_id, geom_role, source_rev, generation, fill_state, diagnostic, origin, precision_data)
     VALUES (?, ?, ?, ?, ?, ?, '', 'test', ?)`,
  );

  // 201: 过期 source_rev 的 ACTUAL 含 BLOB，当前有效 ACTUAL 为 NULL
  insertPour.run(201, 1, 1, "stale_rev");
  insertGeom.run(2011, 201, "BASE", 2, 0, 0, null);
  insertGeom.run(2012, 201, "ACTUAL", 1, 9, 2, new Uint8Array([1]));
  insertGeom.run(2013, 201, "ACTUAL", 2, 1, 2, null);
  insertSquareRegion(db, 2013, 201, 201, 20100, 0, 0, 4);

  // 202: 低 generation 的 ACTUAL 含 BLOB，高 generation 的 ACTUAL 为 NULL
  insertPour.run(202, 1, 2, "lower_gen");
  insertGeom.run(2021, 202, "BASE", 1, 0, 0, null);
  insertGeom.run(2022, 202, "ACTUAL", 1, 1, 2, new Uint8Array([2]));
  insertGeom.run(2023, 202, "ACTUAL", 1, 2, 2, null);
  insertSquareRegion(db, 2023, 202, 202, 20200, 10, 0, 4);

  // 203: 同 generation 较小 id 的 ACTUAL 含 BLOB，较大 id 的 ACTUAL 为 NULL
  insertPour.run(203, 1, 3, "lower_id");
  insertGeom.run(2031, 203, "BASE", 1, 0, 0, null);
  insertGeom.run(2032, 203, "ACTUAL", 1, 3, 2, new Uint8Array([3]));
  insertGeom.run(2033, 203, "ACTUAL", 1, 3, 2, null);
  insertSquareRegion(db, 2033, 203, 203, 20300, 20, 0, 4);

  // 204: fill_state=1 的无效 ACTUAL 含 BLOB，且无有效 ACTUAL -> 普通缺填充 warning
  insertPour.run(204, 2, 4, "invalid_state");
  insertGeom.run(2041, 204, "BASE", 1, 0, 0, null);
  insertGeom.run(2042, 204, "ACTUAL", 1, 1, 1, new Uint8Array([4]));

  // 205: DRAFT 角色含 BLOB，有效 ACTUAL 为 NULL
  insertPour.run(205, 2, 5, "draft_role");
  insertGeom.run(2051, 205, "BASE", 1, 0, 0, null);
  insertGeom.run(2052, 205, "DRAFT", 1, 9, 2, new Uint8Array([5]));
  insertGeom.run(2053, 205, "ACTUAL", 1, 1, 2, null);
  insertSquareRegion(db, 2053, 205, 205, 20500, 30, 0, 4);

  // 999: 孤儿 geometry 记录（pour_id 不在 copper_pour）
  insertGeom.run(9991, 999, "BASE", 1, 0, 0, new Uint8Array([6]));
  insertGeom.run(9992, 999, "ACTUAL", 1, 1, 2, new Uint8Array([6]));

  const board = new Board(db, ["differentNet"]);
  assert.deepEqual(board.precisionPours, []);
  const copperIds = board.conductors.filter((c: any) => c.kind === "Copper").map((c: any) => c.id).sort();
  assert.deepEqual(copperIds, ["201", "202", "203", "205"]);
  assert.deepEqual([...board.warnings], ["部分铺铜缺少有效填充，需重新铺铜"]);
});

test("5. 空表、缺 precision_data 旧表与无 copper_pour_geometry 极简旧表", (t) => {
  // 空表
  const emptyDb = makeBoardDb(t);
  const emptyBoard = new Board(emptyDb, ["differentNet"]);
  assert.deepEqual(emptyBoard.precisionPours, []);
  assert.deepEqual(emptyBoard.conductors, []);
  assert.equal(emptyBoard.warnings.size, 0);

  // 缺少 precision_data 列
  const oldColDb = makeBoardDb(t, { withPrecisionColumn: false });
  oldColDb.exec(`
    INSERT INTO copper_pour(id, layer_id, net_id, figure_name, properties_json, raw_geom_json) VALUES (1, 1, 1, 'old', '', '');
    INSERT INTO copper_pour_geometry(id, pour_id, geom_role, source_rev, generation, fill_state, diagnostic, origin)
      VALUES (10, 1, 'BASE', 1, 0, 0, '', 'old'), (11, 1, 'ACTUAL', 1, 1, 2, '', 'old');
  `);
  insertSquareRegion(oldColDb, 11, 1, 1, 1, 0, 0, 6);
  const oldColBoard = new Board(oldColDb, ["differentNet"]);
  assert.deepEqual(oldColBoard.precisionPours, []);
  assert.equal(oldColBoard.conductors.filter((c: any) => c.kind === "Copper").length, 1);
  assert.equal(oldColBoard.warnings.size, 0);

  // 无 copper_pour_geometry 表
  const legacyDb = makeBoardDb(t, { withGeometryTable: false });
  legacyDb.exec(`
    INSERT INTO copper_pour(id, layer_id, net_id, figure_name, properties_json, raw_geom_json) VALUES (1, 1, 1, 'legacy', '', '');
  `);
  const legacyBoard = new Board(legacyDb, ["differentNet"]);
  assert.deepEqual(legacyBoard.precisionPours, []);
  assert.deepEqual([...legacyBoard.warnings], ["部分铺铜缺少有效填充，需重新铺铜"]);
});

test("6. 非铜规则不加载精度铜区也不产生告警", (t) => {
  const db = makeBoardDb(t);
  db.exec(`
    INSERT INTO trace_path(id, net_id, layer_id, width_mm) VALUES (10, 1, 1, ${0.2 * MM});
    INSERT INTO trace_segment(id, layer_id, segment_type, x1_mm, y1_mm, x2_mm, y2_mm, width_mm, cx_mm, cy_mm, radius_mm, clockwise, raw_geom_json)
      VALUES (100, 1, 1, 0, 0, ${5 * MM}, 0, ${0.2 * MM}, 0, 0, 0, 0, '');
    INSERT INTO object_node(id, object_id, parent_node_id) VALUES (1, 10, 0), (2, 100, 1);
    INSERT INTO copper_pour(id, layer_id, net_id, figure_name, properties_json, raw_geom_json) VALUES (50, 1, 2, 'prec', '', '');
    INSERT INTO copper_pour_geometry(id, pour_id, geom_role, source_rev, generation, fill_state, diagnostic, origin, precision_data)
      VALUES (500, 50, 'BASE', 1, 0, 0, '', 'test', X'0102');
  `);

  const trackBoard = new Board(db, ["trackWidth"]);
  assert.deepEqual(trackBoard.precisionPours, []);
  assert.equal(trackBoard.warnings.size, 0);

  const silkBoard = new Board(db, ["silkscreenSilkscreen"]);
  assert.deepEqual(silkBoard.precisionPours, []);
  assert.equal(silkBoard.warnings.size, 0);

  const diffBoard = new Board(db, ["differentNet"]);
  assert.deepEqual(diffBoard.precisionPours, [
    { id: "50", roles: ["BASE"], layer: 1, net: 2 },
  ]);
  assert.equal(diffBoard.warnings.size, 0);
});

test("7. 不加载或序列化 BLOB、不逐行 SQL、不修改数据库", (t) => {
  const db = makeBoardDb(t);
  const insertPour = db.prepare(
    `INSERT INTO copper_pour(id, layer_id, net_id, figure_name, properties_json, raw_geom_json) VALUES (?, 1, ?, ?, '', '')`,
  );
  const insertBigGeom = db.prepare(
    `INSERT INTO copper_pour_geometry(id, pour_id, geom_role, source_rev, generation, fill_state, diagnostic, origin, precision_data)
     VALUES (?, ?, 'BASE', 1, 0, 0, '', 'test', zeroblob(262144))`,
  );
  const insertEmptyBlobGeom = db.prepare(
    `INSERT INTO copper_pour_geometry(id, pour_id, geom_role, source_rev, generation, fill_state, diagnostic, origin, precision_data)
     VALUES (?, ?, 'ACTUAL', 1, 1, 2, '', 'test', X'')`,
  );
  for (let i = 1; i <= 8; i++) {
    insertPour.run(i, i, `prec_${i}`);
    insertBigGeom.run(i * 10, i);
    insertEmptyBlobGeom.run(i * 10 + 1, i);
  }

  const queries: string[] = [];
  const origPrepare = db.prepare.bind(db);
  (db as any).prepare = (sql: string) => {
    queries.push(sql);
    return origPrepare(sql);
  };

  let board: Board;
  try {
    board = new Board(db, ["differentNet"]);
  } finally {
    (db as any).prepare = origPrepare;
  }

  assert.equal(board.precisionPours.length, 8);
  assert.deepEqual(board.precisionPours[0], {
    id: "1",
    roles: ["BASE", "ACTUAL"],
    layer: 1,
    net: 1,
  });
  assert.equal(board.warnings.size, 0);

  const geomSelects = queries.filter(
    (q) => /^\s*SELECT\b/i.test(q) && /\bcopper_pour_geometry\b/i.test(q),
  );
  assert.equal(geomSelects.length, 1, `Expected 1 bulk SELECT on copper_pour_geometry, got ${geomSelects.length}: ${geomSelects.join(" | ")}`);
  assert.doesNotMatch(geomSelects[0], /SELECT\s+\*/i);
  assert.match(geomSelects[0], /\("precision_data"\s+IS\s+NOT\s+NULL\)\s+AS\s+"/i);
  assert.doesNotMatch(geomSelects[0], /SELECT[^F]*,\s*"precision_data"\s*(,|\bFROM\b)/i);

  const writes = queries.filter((q) => /^\s*(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP|REPLACE)\b/i.test(q));
  assert.deepEqual(writes, []);

  const stats = db.prepare(
    `SELECT COUNT(*) AS cnt, SUM(LENGTH(precision_data)) AS totalLen FROM copper_pour_geometry`,
  ).get() as { cnt: number; totalLen: number };
  assert.equal(stats.cnt, 16);
  assert.equal(stats.totalLen, 8 * 262144);
});
