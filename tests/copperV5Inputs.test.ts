import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { writePoints } from "./copperFixture";
import { copperProperties } from "../src/board/copper/fields";
import { ClipRegionBool } from "../src/geometry/clipRegionBool";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";
import { CurveMath } from "../src/geometry/curveMath";
import { CopperBatch } from "../src/service/copper/batch";
import { CopperFillSvc } from "../src/service/copper/fillService";
import { computeCopperLayers } from "../src/service/copper/layerParallel";
import { CopperSource } from "../src/service/copper/source";
import { packCopperTrackPaths } from "../src/service/copper/trackPaths";
import { runDrcDiffNet } from "../src/service/drc/DrcDiffCheck";

/** 用正式表直接造工程输入，测试不依赖转换或显示。 */
function board(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync("orm/generated/HQPCBLite_Table_Initialization.sql", "utf8"));
  db.exec(`INSERT INTO layer(id,layer_id,is_conductor,conductor_index) VALUES (1,0,1,0),(2,1,1,1);
    INSERT INTO constraint_net(id,netname) VALUES (1,'GND'),(2,'VCC');
    INSERT INTO copper_pour(id,layer_id,net_id) VALUES (21,0,1),(22,1,1);
    INSERT INTO object_node(id,object_id,parent_node_id) VALUES (201,21,0),(202,22,0);
    INSERT INTO copper_pour_geometry(id,pour_id,geom_role,source_rev) VALUES (31,21,'BASE',1),(32,22,'BASE',1);
    INSERT INTO copper_pour_region(id,geometry_id) VALUES (41,31),(42,32);
    INSERT INTO copper_pour_contour(id,region_id) VALUES (51,41),(52,42);`);
  db.prepare("UPDATE copper_pour SET properties_json=?").run(copperProperties({ clearance: 200000, min_width: 0 }));
  for (const id of [51, 52]) writePoints(db, id, [
    { x: 0, y: 0 }, { x: 12e6, y: 0 }, { x: 12e6, y: 12e6 }, { x: 0, y: 12e6 },
  ]);
  return db;
}

test("global graphic keepouts retain arcs, hollow circles and line width across copper layers", async t => {
  const db = board(t);
  await ClipperRuntime.load();
  db.exec(`INSERT INTO graphic_path(id,layer_id,source_shape_type,line_width_mm,origin_x_mm,origin_y_mm,width_mm,height_mm,usage_raw)
    VALUES(71,5000,2,200000,0,0,0,0,''),(72,5001,3,200000,0,0,0,0,''),
      (73,5999,4,200000,9000000,9000000,3000001,3000001,''),
      (74,0,2,200000,0,0,0,0,'DIVIDE_LINE'),(75,5000,2,200000,0,0,0,0,'');
    INSERT INTO graphic_path_segment(id,graphic_path_id,x1_mm,y1_mm,x2_mm,y2_mm,segment_type,cx_mm,cy_mm,radius_mm)
    VALUES(81,71,2000000,-1000000,2000000,13000000,1,0,0,0),
      (82,72,7000000,4000000,3000000,4000000,2,5000000,4000000,2000000),
      (84,74,6000000,8000000,6000000,11000000,1,0,0,0);
    INSERT INTO object_node(id,object_id,parent_node_id) VALUES (203,75,201);
    INSERT INTO trace_segment(id,layer_id,x1_mm,y1_mm,x2_mm,y2_mm,width_mm,raw_geom_json)
      VALUES(61,5000,8000000,2000000,10000000,2000000,200000,'{"netId":"1"}')`);
  const batch = new CopperBatch(), math = new CurveMath();
  const {sources, completed} = batch.prepare(db, ["21", "22"]);
  const circle = sources[0].plan.tracks.find(t => t.edge.radius === 1500000.5);
  assert.equal(circle?.edge.a.x, 10500001);
  const outputs = await computeCopperLayers(sources, completed);
  for (const id of ["21", "22"]) {
    const at = (x: number, y: number) => math.contains(outputs.get(id)!.curves, {x:x*1e6, y:y*1e6});
    assert.ok(!at(2.25, 3) && at(2.4, 3));
    assert.ok(!at(5, 6) && at(5, 4) && at(5, 2));
    assert.ok(!at(10.5, 9) && at(9, 9));
    assert.ok(!at(9, 2), "keepout ignores the source net");
    assert.equal(at(6, 9), id === "22");
    assert.ok(at(6.15, 9), "divider uses its width without extra clearance");
  }
  db.exec("UPDATE object_node SET parent_node_id=0 WHERE object_id=75");
  assert.throws(() => batch.run(db, ["21"]), /missing_segments/);
});

test("positive-width dots act as foreign disks or same-net island anchors", async t => {
  const db = board(t);
  await ClipperRuntime.load();
  db.exec(`INSERT INTO trace_segment(id,layer_id,x1_mm,y1_mm,x2_mm,y2_mm,width_mm,raw_geom_json)
    VALUES (60,0,4000000,4000000,4000000,4000000,400001,'{"netId":"2"}'),
           (61,0,8000000,4000000,8000000,4000000,200000,'{"netId":"1"}');
    UPDATE copper_pour SET properties_json=json_set(properties_json,'$.fill_options_json','{"clearance":200000,"island_policy":"remove_unconnected"}') WHERE id=21`);
  const fill = new CopperFillSvc(), math = new CurveMath();
  const {curves} = fill.preview(db, "21");
  assert.equal(curves.length, 1);
  assert.equal(curves[0].holes.length, 1);
  assert.ok(!math.contains(curves, {x:4390000, y:4000000}));
  assert.ok(math.contains(curves, {x:4420000, y:4000000}));
  db.exec("UPDATE trace_segment SET layer_id=1 WHERE id=61");
  assert.equal(fill.preview(db, "21").curves.length, 0);
});

test("KiCad explicit clearance keeps the opposing net's larger rule and passes DRC", async t => {
  const db = board(t);
  await ClipperRuntime.load();
  db.exec(`UPDATE constraint_net SET diffnetspace='high' WHERE id=2;
    INSERT INTO designrule_space(id,object1,object2,space,layer,rulename) VALUES (1,1,2,0.5,0,'high');
    INSERT INTO trace_segment(id,layer_id,x1_mm,y1_mm,x2_mm,y2_mm,width_mm,raw_geom_json)
    VALUES(61,0,3000000,5000000,7000000,5000000,200000,'{"netId":"2"}')`);
  for (const clearance of [200000, 600000]) {
    db.prepare("UPDATE copper_pour SET properties_json=json_set(properties_json,'$.fill_options_json',?) WHERE id=21")
      .run(JSON.stringify({ source_kicad: {}, clearance, min_width:0 }));
    new CopperBatch().run(db, ["21"]);
    const hole = new CopperSource().read(db, "21", "ACTUAL").curves[0].holes[0];
    const edge = hole.find(e => Math.min(e.a.x,e.b.x) <= 5e6 && Math.max(e.a.x,e.b.x) >= 5e6)!;
    assert.equal(Math.abs(edge.a.y - 5e6) - 100000, Math.max(clearance, 500000) + 6032);
    assert.equal(runDrcDiffNet(db).rows.length, 0);
  }
  db.exec(`UPDATE copper_pour SET properties_json=json_set(properties_json,'$.fill_options_json','{"clearance":200000}') WHERE id=21`);
  assert.equal(new CopperFillSvc().prepare(db, "21").plan.tracks[0].radius, 300000);
});

test("KiCad clearance inherits only the opposing network's layer and object class, with conflict checks", async t => {
  const db = board(t);
  await ClipperRuntime.load();
  db.exec(`UPDATE copper_pour SET properties_json=json_set(properties_json,'$.fill_options_json','{"source_kicad":{},"avoid_mm":0.2}') WHERE id=21;
    UPDATE constraint_net SET diffnetspace='default', netclass='power' WHERE id=2;
    INSERT INTO constraint_net_class(id,name,diffnetspace) VALUES (1,'power','high');
    INSERT INTO designrule_space(id,object1,object2,space,layer,rulename) VALUES
      (1,2,1,0.5,0,'high'),(2,1,2,0.7,1,'high'),(3,2,2,0.9,0,'high');
    INSERT INTO trace_segment(id,layer_id,x1_mm,y1_mm,x2_mm,y2_mm,width_mm,raw_geom_json)
      VALUES(61,0,3000000,5000000,7000000,5000000,200000,'{"netId":"2"}')`);
  const radius = () => new CopperFillSvc().prepare(db, "21").plan.tracks[0].radius;
  assert.equal(radius(), 600000);
  db.exec("INSERT INTO designrule_space(id,object1,object2,space,layer,rulename) VALUES(4,1,2,0.4,0,'high')");
  assert.throws(radius, /间距无效或冲突/);
  db.exec("DROP TABLE designrule_space");
  assert.equal(radius(), 300000);
});

test("V5 keepoutRect cuts copper only on its numeric layer, with the zone gap and explicit holes", async t => {
  const db = board(t);
  db.exec(`INSERT INTO area_figure(id,figure_type,layer_id,usage_raw,raw_geom_json) VALUES
    (100,2,5000,'B.Cu','{"keepoutRect":{"version":1,"layer":0,"copper":true,"route":false}}'),
    (101,2,5001,'','{"keepoutRect":{"version":1,"layer":0,"copper":false,"route":true,"via":true}}'),
    (102,2,5002,'','{"keepoutRect":{"version":1,"layer":"0","copper":true}}');
    INSERT INTO area_figure_contour(id,area_figure_id,contour_type) VALUES (110,100,1),(111,100,2);`);
  const insert = db.prepare(`INSERT INTO area_figure_segment(id,contour_id,seq_no,x1,y1,x2,y2) VALUES(?,?,?,?,?,?,?)`);
  for (const [ring, lo, hi] of [[110, 3e6, 9e6], [111, 5e6, 7e6]]) {
    const box = [[lo, lo], [hi, lo], [hi, hi], [lo, hi]];
    box.forEach(([x, y], i) => insert.run(ring * 10 + i, ring, i, x, y, ...box[(i + 1) % 4]));
  }
  await ClipperRuntime.load();
  const fill = new CopperFillSvc(), batch = new CopperBatch(), source = new CopperSource(), math = new CurveMath();
  const top = fill.prepare(db, "21").plan, bottom = fill.prepare(db, "22").plan;
  assert.deepEqual(top.obstacles.map(o => [o.clearance, o.curves[0].holes.length]), [[200000, 1]]);
  assert.deepEqual(top.limits!.routeOut, []);
  assert.deepEqual(bottom.obstacles, []);
  batch.run(db, ["21", "22"]);
  const point = (x: number, y: number) => ({ x: x * 1e6, y: y * 1e6 });
  const copper = source.read(db, "21", "ACTUAL").curves;
  assert.ok(!math.contains(copper, point(2.9, 6)), "zone gap expands the native keepout");
  assert.ok(!math.contains(copper, point(5.1, 6)), "zone gap shrinks the hole");
  assert.ok(math.contains(copper, point(6, 6)), "the hole is not a copper obstacle");
  assert.ok(math.contains(source.read(db, "22", "ACTUAL").curves, point(3.5, 6)));
  db.exec("UPDATE copper_pour SET properties_json=json_set(properties_json,'$.fill_options_json','{\"avoid_enabled\":false}') WHERE id=21");
  assert.deepEqual(fill.prepare(db, "21").plan.obstacles, [], "native keepouts share V5's obstacle switch");
});

test("a native package keepout uses world coordinates only when its owner is placed", async t => {
  const db = board(t);
  db.exec(`INSERT INTO component_instance(id,placed_flag) VALUES (91,1),(92,0);
    INSERT INTO object_node(id,object_id,parent_node_id) VALUES (2011,91,0),(2012,92,0),(2013,100,2011),(2014,101,2012);
    INSERT INTO area_figure(id,figure_type,layer_id,origin_x_mm,origin_y_mm,rotation_deg,raw_geom_json) VALUES
      (100,5,5000,5000000,5000000,90,'{"keepoutRect":{"version":1,"layer":0,"copper":true}}'),
      (101,5,5000,8000000,8000000,0,'{"keepoutRect":{"version":1,"layer":0,"copper":true}}');
    INSERT INTO area_figure_contour(id,area_figure_id,contour_type) VALUES (110,100,1);
    INSERT INTO area_figure_segment(id,contour_id,seq_no,x1,y1,x2,y2) VALUES
      (111,110,1,0,0,2000000,0),(112,110,2,2000000,0,2000000,1000000),
      (113,110,3,2000000,1000000,0,1000000),(114,110,4,0,1000000,0,0);
    UPDATE copper_pour SET properties_json=json_set(properties_json,'$.fill_options_json','{"min_width":0}') WHERE id=21;`);
  await ClipperRuntime.load();
  const { prepared, curves } = new CopperFillSvc().preview(db, "21"), math = new CurveMath();
  assert.equal(prepared.plan.obstacles.length, 1);
  assert.equal(prepared.plan.obstacles[0].clearance, 100000, "V5 default keepout gap");
  assert.ok(!math.contains(curves, { x: 4500000, y: 6000000 }));
  assert.ok(math.contains(curves, { x: 6000000, y: 4500000 }));
  db.exec(`UPDATE constraint_net SET diffnetspace='zone' WHERE id=1;
    INSERT INTO designrule_space(id,object1,object2,space,layer,rulename) VALUES
      (1,1,2,0.23,0,'zone'),(2,2,3,0.31,0,'zone'),(3,1,3,0.9,0,'zone'),(4,1,2,1.2,1,'zone');`);
  assert.equal(new CopperFillSvc().prepare(db, "21").plan.obstacles[0].clearance, 310000,
    "only the largest Copper-related cell on this layer supplies the fallback");
});

const mm = 1e6;
function part(id: string, x1: number, y1: number, x2: number, y2: number, pathGroup = "A") {
  return { net: 2, sameNet: false, row: { id, segment_type: 1, width_dbu: 400001, pathGroup,
    x1_mm: x1, y1_mm: y1, x2_mm: x2, y2_mm: y2, clearanceDbu: 200000, baseClearanceDbu: 100000 } };
}

test("path pack reverses arcs, folds same-direction lines and never crosses a branch or source group", () => {
  const a = part("1", 0, 0, mm, 0);
  const b = part("2", 2 * mm, 0, mm, 0);
  const arc = part("3", 3 * mm, mm, 2 * mm, 0);
  const rows = [a, b, { ...arc, row: { ...arc.row, segment_type: 2, cx_mm: 2 * mm, cy_mm: mm, radius_mm: mm, clockwise: 1 } },
    part("4", 3 * mm, mm, 4 * mm, mm, "B"), part("5", 3 * mm + 1, mm, 4 * mm, 2 * mm),
    part("6", 0, 4 * mm, mm, 4 * mm), part("7", mm, 4 * mm, 2 * mm, 4 * mm), part("8", mm, 4 * mm, mm, 5 * mm)];
  const paths = packCopperTrackPaths(0, rows);
  assert.deepEqual(paths.map(p => p.segmentIds), [["1", "2", "3"], ["5"], ["6"], ["7"], ["8"], ["4"]]);
  const path = paths[0].path;
  assert.equal(path.halfWidth, 200001);
  assert.deepEqual(path.edges, [
    { a: { x: 0, y: 0 }, b: { x: 2 * mm, y: 0 } },
    { a: { x: 2 * mm, y: 0 }, b: { x: 3 * mm, y: mm }, center: { x: 2 * mm, y: mm }, clockwise: false, radius: mm },
  ]);
  const differentNet = { ...b, net: 3 };
  const differentGap = { ...b, row: { ...b.row, baseClearanceDbu: 0 } };
  for (const other of [differentNet, differentGap, { ...b, sameNet: true }])
    assert.ok(packCopperTrackPaths(0, [a, other]).every(p => p.segmentIds.length === 1));
});

test("round joints close a trace loop without filling its interior", async () => {
  const rows = [part("1", 0, 0, mm, 0), part("2", mm, mm, mm, 0),
    part("3", mm, mm, 0, mm), part("4", 0, 0, 0, mm)];
  const [track] = packCopperTrackPaths(0, rows);
  assert.deepEqual(track.segmentIds, ["1", "2", "3", "4"]);
  assert.equal(track.path.closed, true);
  await ClipperRuntime.load();
  const body = new ClipRegionBool().strokePath(track.path, track.path.halfWidth);
  assert.equal(body.length, 1);
  assert.equal(body[0].holes.length, 1);
  const math = new CurveMath();
  assert.ok(!math.contains(body, { x: 500000, y: 500000 }));
  assert.ok(math.contains(body, { x: -100000, y: -100000 }), "round join at the closing vertex");
});

test("butt caps require independently covered full and electrical radii; a nonzero gap expands the end face", async () => {
  const row = part("1", 0, 0, 2 * mm, 0);
  const via = { netId: 2, kind: "via", pad: { x: 0, y: 0, w: 650000, h: 650000, angle: 0, shape: "circle" },
    clearanceDbu: 100000, baseClearanceDbu: 0 };
  const cap = (hints: typeof via[], zoneNet = 1) => packCopperTrackPaths(0, [row], hints, zoneNet)[0].path;
  assert.equal(cap([via]).startCap, "butt");
  assert.equal(cap([via]).endCap, "round");
  assert.equal(cap([{ ...via, pad: { ...via.pad, w: 600000, h: 600000 } }]).startCap, "round", "electrical coverage too small");
  assert.equal(cap([{ ...via, clearanceDbu: 60000 }]).startCap, "round", "full coverage too small");
  assert.equal(cap([via], 2).startCap, "round", "same-zone-net via adds no clearance to the hint");
  for (const invalid of [{ ...via, netId: 0 }, { ...via, netId: 1 }, { ...via, kind: "through" },
    { ...via, pad: { ...via.pad, x: 1 } }, { ...via, pad: { ...via.pad, shape: "rect" } }])
    assert.equal(cap([invalid]).startCap, "round");
  const path = cap([via]);
  await ClipperRuntime.load();
  const clip = new ClipRegionBool(), math = new CurveMath();
  const stroke = (delta: number) => clip.strokePath(path, path.halfWidth + delta);
  assert.ok(!math.contains(stroke(0), { x: -50000, y: 0 }));
  const expanded = stroke(100000);
  assert.ok(math.contains(expanded, { x: -50000, y: 260000 }), "rounded corner of the displaced end face");
  assert.ok(!math.contains(expanded, { x: -150000, y: 0 }), "not a full-width round cap");
  assert.ok(math.contains(expanded, { x: 2200000, y: 0 }), "opposite end remains round");
});

test("grouped turn and layer-qualified via caps reach persisted ACTUAL and same-net Full", async t => {
  const db = board(t);
  db.exec(`INSERT INTO trace_segment(id,layer_id,x1_mm,y1_mm,x2_mm,y2_mm,width_mm,raw_geom_json) VALUES
      (101,0,2000000,2000000,6000000,2000000,400001,'{"netId":2,"path_group":"A"}'),
      (102,0,6000000,8000000,6000000,2000000,400001,'{"netId":2,"path_group":"A"}'),
      (103,0,6000000,8000000,9000000,8000000,400001,'{"netId":2,"path_group":"B"}');
    INSERT INTO padstack_def(id,definition_key,object_type) VALUES (200,'native',2);
    INSERT INTO pad_geometry(id,layer_id,pad_use_type,shape_class,width_mm,height_mm) VALUES (201,0,1,'circle',900000,900000);
    INSERT INTO object_node(id,object_id,parent_node_id) VALUES (901,200,0),(902,201,901);
    INSERT INTO via(id,net_id,padstackdef_id,x_mm,y_mm,layer_from_id,layer_to_id) VALUES (120,2,200,2000000,2000000,0,0);
    UPDATE copper_pour SET properties_json=json_set(properties_json,'$.fill_options_json','{"clearance":200000,"min_width":160000}') WHERE id=21;`);
  await ClipperRuntime.load();
  const fill = new CopperFillSvc(), batch = new CopperBatch(), source = new CopperSource(), math = new CurveMath();
  const top = fill.prepare(db, "21").plan;
  assert.equal(top.tracks.length, 2, "path_group separates even coincident endpoints");
  assert.equal(top.tracks[0].path?.startCap, "butt");
  assert.equal(top.tracks[0].path?.edges.length, 2);
  const { sources, completed } = batch.prepare(db, ["21", "22"]);
  const parallel = await computeCopperLayers(sources, completed);
  for (const item of sources) assert.deepEqual(parallel.get(item.id)?.curves, fill.fill(item).curves);
  batch.run(db, ["21", "22"]);
  const copper = source.read(db, "21", "ACTUAL").curves;
  assert.ok(!math.contains(copper, { x: 6200000, y: 1800000 }), "round outer corner at the turn");
  assert.ok(!math.contains(copper, { x: 6250000, y: 7000000 }), "the entire second leg participates in repour");
  assert.ok(math.contains(copper, { x: 6570000, y: 7000000 }));
  assert.ok(math.contains(source.read(db, "22", "ACTUAL").curves, { x: 6000000, y: 7000000 }));
  db.exec("UPDATE via SET layer_from_id=1,layer_to_id=1");
  assert.equal(fill.prepare(db, "21").plan.tracks[0].path?.startCap, "round", "no via coverage from the wrong layer");
  db.exec("UPDATE copper_pour SET net_id=2 WHERE id=21; UPDATE via SET layer_from_id=0,layer_to_id=0");
  const same = fill.preview(db, "21");
  const anchor = same.prepared.plan.contacts!.find(o => o.id === "101")!;
  assert.deepEqual(anchor.segmentIds, ["101", "102"]);
  assert.equal(anchor.connection.pattern, "full");
  assert.equal(anchor.trackPath?.startCap, "butt", "same-net coverage uses the actual via copper radius");
  assert.equal(same.prepared.plan.tracks.length, 0);
  assert.ok(math.contains(anchor.body, { x: 6000000, y: 7000000 }));
  assert.ok(math.contains(same.curves, { x: 6000000, y: 7000000 }));
});

test("rejected Full expands the whole path with the electrical gap and doubled shaping extra", async t => {
  const db = board(t);
  db.exec(`INSERT INTO trace_segment(id,layer_id,x1_mm,y1_mm,x2_mm,y2_mm,width_mm,raw_geom_json) VALUES
      (101,0,2000000,2000000,6000000,2000000,400000,'{"netId":1}'),
      (102,0,6000000,2000000,6000000,8000000,400000,'{"netId":1}');`);
  writePoints(db, 51, [
    { x: 6300000, y: 6500000 }, { x: 8000000, y: 6500000 },
    { x: 8000000, y: 7500000 }, { x: 6300000, y: 7500000 },
  ]);
  await ClipperRuntime.load();
  const fill = new CopperFillSvc(), prepared = fill.prepare(db, "21"), math = new CurveMath();
  const [track] = prepared.plan.contacts!;
  assert.deepEqual(track.segmentIds, ["101", "102"]);
  track.clearance = 300000;
  track.baseClearance = 100000;
  const result = fill.fill(prepared);
  assert.ok("full_contact_rejected" in result.report && result.report.full_contact_rejected === 1);
  assert.ok(!math.contains(result.curves, { x: 6600000, y: 7000000 }),
    "physical half width 0.2 + electrical 0.1 + doubled 0.2 shaping");
  assert.ok(math.contains(result.curves, { x: 6800000, y: 7000000 }));
});
