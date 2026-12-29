import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { before, test, type TestContext } from "node:test";
import { getTableMeta } from "../orm/generated/tableMeta";
import { openHqpcbxText } from "../orm/openHqpcbxProject";
import { SqliteBoard } from "../src/board/sqliteBoard";
import { CopperCurveCodec } from "../src/board/copper/curveCodec";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";
import { CopperBatch } from "../src/service/copper/batch";
import { CopperSource } from "../src/service/copper/source";
import { createSolidCopper } from "../src/service/copper/create";
import { ObjectService } from "../src/service/ObjectService";

before(() => ClipperRuntime.load());

test("all bundled boards and templates use the five generated copper tables", () => {
  for (const path of ["src/kicad/assets/empty_2layer.hqpcbx", "src/kicad/assets/headers_only.hqpcbx",
    "samples/copper_solid_compare.hqpcbx", "samples/04_all_basics.hqpcbx"]) {
    const headers = readFileSync(path, "utf8").split(/\r?\n/).filter(line => line.startsWith("begin:copper_pour"));
    assert.equal(headers.length, 5);
    let total = 0;
    for (const header of headers) {
      const [name, ...columns] = header.slice(6).split("|");
      assert.deepEqual(columns.map(s => s.split(":")[0]), getTableMeta(name).columns.map(c => c.name), path);
      total += columns.length;
    }
    assert.equal(total, 46);
  }
});

test("copper null handling leaves unrelated table values and defaults unchanged", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const text = "begin:other_table|id:INTEGER:-1|cx:TEXT:NULL|precision_data:BLOB:\n1||\nend:other_table";
  const board = new SqliteBoard(db, text);
  db.exec("INSERT INTO other_table(id) VALUES(2)");
  const rows = db.prepare("SELECT cx,typeof(precision_data) AS kind FROM other_table").all();
  assert.deepEqual(rows.map(r => [r.cx, r.kind]), [["NULL", "blob"], ["NULL", "blob"]]);
  assert.ok(board.exportText().includes("1||"));
});

const properties = { version: 1, schema: "pcb.copper.base.v1", source_kind: 5, fill_mode: 1,
  priority: 3, pour_order: 20, update_mode: 0, rule_keys: "", extensions: { legacy: { marker: "preserve" } },
  fill_options_json: JSON.stringify({ min_width_mm: 0.2, custom: 91 }) };

function seed(db: DatabaseSync) {
  db.prepare("INSERT INTO copper_pour(id,net_id,layer_id,properties_json) VALUES(21,1,0,?)").run(JSON.stringify(properties));
  db.exec(`INSERT INTO object_node(id,object_id,parent_node_id) VALUES(101,21,0);
    INSERT INTO copper_pour_geometry(id,pour_id,geom_role,source_rev,fill_state) VALUES(31,21,'BASE',7,1);
    INSERT INTO copper_pour_region(id,geometry_id) VALUES(41,31);
    INSERT INTO copper_pour_contour(id,region_id,contour_type,seq_no) VALUES(51,41,1,0),(52,41,2,1);
    INSERT INTO copper_pour_segment(id,contour_id,segment_type,seq_no,x1,y1,x2,y2,cx,cy,radius,sweep_angle_deg)
      VALUES(61,51,3,0,5000000,0,5000000,0,0,0,5000000,360),
      (62,52,3,0,1000000,0,1000000,0,0,0,1000000,-360)`);
}

function database(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync("orm/generated/HQPCBLite_Table_Initialization.sql", "utf8"));
  seed(db);
  return db;
}

test("current 46-column dictionary reads embedded rules, writes ordered segments and verifies rollback", t => {
  const db = database(t);
  const batch = new CopperBatch();
  assert.equal(batch.list(db)[0].minWidthMm, 0.2);
  const [result] = batch.run(db, ["21"], 0.25);
  assert.equal(result.sourceRevision, 7);
  assert.equal(result.holes, 1);
  const attrs = JSON.parse(String(db.prepare("SELECT properties_json FROM copper_pour").get()!.properties_json));
  assert.deepEqual(attrs, { ...properties, fill_options_json: attrs.fill_options_json });
  assert.equal(JSON.parse(attrs.fill_options_json).custom, 91);
  assert.equal(JSON.parse(attrs.fill_options_json).min_width_mm, 0.25);
  assert.equal(new CopperSource().read(db, "21", "ACTUAL").curves[0].holes.length, 1);
  assert.equal(new ObjectService({ db }).getPtOfCopperId(21, db)[0].vecHoles.length, 1);
  assert.ok(!db.prepare("SELECT 1 FROM copper_pour_segment WHERE segment_type=1 AND coalesce(cx,cy,radius,sweep_angle_deg) IS NOT NULL").get());
  db.exec(`CREATE TRIGGER damage AFTER INSERT ON copper_pour_segment
    BEGIN UPDATE copper_pour_segment SET x2=x2+1 WHERE id=NEW.id; END`);
  assert.throws(() => batch.run(db, ["21"]), /dto_value_changed/);
  assert.equal(db.prepare("SELECT CAST(id AS TEXT) AS id FROM copper_pour_geometry WHERE geom_role='ACTUAL'").get()!.id, result.geometryId);
});

test("current draft round-trips through both project readers without using legacy columns", t => {
  const template = readFileSync("src/kicad/assets/empty_2layer.hqpcbx", "utf8")
    // Only keep the two conductive layers. The template repeats IDs for auxiliary layers.
    .replace(/(^begin:layer\|[^\n]*\n(?:[^\n]*\n){2})[\s\S]*?(?=^end:layer$)/m, "$1");
  const draft = new SqliteBoard(new DatabaseSync(":memory:"), template);
  t.after(() => draft.close());
  const batch = new CopperBatch();
  draft.editDatabase(db => { seed(db); batch.run(db, ["21"]); });
  const text = draft.exportText();
  const check = (db: DatabaseSync) => {
    assert.equal(batch.list(db)[0].minWidthMm, 0.2);
    assert.equal(batch.run(db, ["21"])[0].holes, 1);
  };
  const reopened = new SqliteBoard(new DatabaseSync(":memory:"), text);
  t.after(() => reopened.close());
  reopened.editDatabase(check);
  const formal = openHqpcbxText(text);
  assert.ok(formal.database, formal.detail);
  t.after(() => formal.database!.close());
  check(formal.database);
});

test("fixed/teardrop excluded, precision data and malformed boundaries never overwritten", t => {
  const db = database(t), batch = new CopperBatch();
  for (const kind of [1, 3]) {
    db.prepare("UPDATE copper_pour SET properties_json=json_set(properties_json,'$.source_kind',?)").run(kind);
    assert.deepEqual(batch.list(db), []);
  }
  db.prepare("UPDATE copper_pour SET properties_json=?").run(JSON.stringify(properties));
  db.exec("UPDATE copper_pour_geometry SET precision_data=x'0102'");
  assert.throws(() => batch.run(db, ["21"]), /precision_codec_required/);
  db.exec("UPDATE copper_pour_geometry SET precision_data=NULL; UPDATE copper_pour_segment SET x2=x2+1 WHERE id=61");
  assert.throws(() => batch.run(db, ["21"]), /open_contour/);
  assert.equal(db.prepare("SELECT count(*) n FROM copper_pour_geometry").get()!.n, 1);
});

test("public arcs respect negative major sweep; invalid sweeps and reserved curves fail", () => {
  const codec = new CopperCurveCodec();
  const segment = { segment_type: 2, x1: 1000000, y1: 0, x2: 0, y2: 1000000, cx: 0, cy: 0,
    radius: 1000000, sweep_angle_deg: -270 };
  assert.equal(codec.edge(segment).clockwise, true);
  assert.throws(() => codec.edge({ ...segment, sweep_angle_deg: -90 }), /arc_mismatch/);
  assert.throws(() => codec.edge({ ...segment, segment_type: 4 }), /unsupported/);
});

test("ACTUAL-only fixed material blocks another net and stale material cannot be reused", t => {
  const db = database(t), batch = new CopperBatch();
  db.prepare("INSERT INTO copper_pour(id,net_id,layer_id,properties_json) VALUES(22,2,0,?)")
    .run(JSON.stringify({ ...properties, source_kind: 1 }));
  db.exec(`INSERT INTO copper_pour_geometry(id,pour_id,geom_role,source_rev,fill_state) VALUES(32,22,'ACTUAL',1,2);
    INSERT INTO copper_pour_region(id,geometry_id) VALUES(42,32);
    INSERT INTO copper_pour_contour(id,region_id,contour_type,seq_no) VALUES(53,42,1,0);
    INSERT INTO copper_pour_segment(id,contour_id,segment_type,seq_no,x1,y1,x2,y2,cx,cy,radius,sweep_angle_deg)
      VALUES(63,53,3,0,3500000,0,3500000,0,3000000,0,500000,360)`);
  assert.equal(batch.run(db, ["21"])[0].holes, 2);
  db.exec("UPDATE copper_pour_geometry SET fill_state=1 WHERE pour_id=22");
  assert.throws(() => batch.run(db, ["21"]), /fixed_actual_stale/);
  assert.equal(new CopperSource().read(db, "21", "ACTUAL").curves[0].holes.length, 2);
});

test("teardrop flag, suppressed output, failed precision decoding and property versions", t => {
  const db = database(t), batch = new CopperBatch();
  db.exec("UPDATE copper_pour SET is_teardrop=1");
  assert.deepEqual(batch.list(db), []);
  db.exec("UPDATE copper_pour SET is_teardrop=0,properties_json=json_set(properties_json,'$.fill_mode',0)");
  assert.equal(batch.run(db, ["21"])[0].fillState, 4);
  db.exec("UPDATE copper_pour_geometry SET precision_data=x'010203' WHERE geom_role='ACTUAL'");
  assert.throws(() => batch.run(db, ["21"]), /precision_codec_required/);
  assert.equal(db.prepare("SELECT hex(precision_data) AS data FROM copper_pour_geometry WHERE geom_role='ACTUAL'").get()!.data, "010203");
  db.exec("UPDATE copper_pour SET properties_json=json_set(properties_json,'$.version',2)");
  assert.throws(() => batch.list(db), /properties_version_unsupported/);
  db.prepare("UPDATE copper_pour SET properties_json=?").run(JSON.stringify({ ...properties, fill_options_json: {} }));
  assert.throws(() => batch.list(db), /invalid_fill_options_json/);
});

test("new zones on the current dictionary retain versioned options", t => {
  const db = database(t);
  db.exec("INSERT INTO layer(id,layer_id,is_conductor,conductor_index) VALUES(1,0,1,0)");
  const r = createSolidCopper(db, { layer: 0, netId: "0", outline: [{x:10,y:0},{x:14,y:0},{x:14,y:4}] });
  assert.equal(r.fillState, 2);
  const json = db.prepare("SELECT properties_json FROM copper_pour WHERE id=?").get(r.pourId)!;
  assert.equal(JSON.parse(String(json.properties_json)).source_kind, 5);
});
