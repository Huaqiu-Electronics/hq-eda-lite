import { before } from "node:test";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";
before(() => ClipperRuntime.load());
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { CopperFillSvc } from "../src/service/copper/fillService";
import type { CopperPlan } from "../src/board/copper/nativeRun";
import { CopperBatch } from "../src/service/copper/batch";
import { CopperSource } from "../src/service/copper/source";
import { CopperRingCodec } from "../src/board/copper/ringCodec";
import { CurveMath } from "../src/geometry/curveMath";
import type { CurveRing } from "../src/geometry/curveTypes";
import { ObjectService } from "../src/service/ObjectService";
import { createSolidCopper, copperCreateOptions } from "../src/service/copper/create";
import { CopperBatchReads } from "../src/service/copper/batchReads";
import { cutBodyNecks } from "../src/board/copper/bodyNecks";
import { ClipRegionBool } from "../src/geometry/clipRegionBool";
import { createCopperInputCache, prepareCopperInput } from "../src/service/copper/input";

const math = new CurveMath();
const box = (x = 0, y = 0, w = 10000000, h = 10000000) =>
  math.lines([{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }]);

function database() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync("orm/generated/HQPCBLite_Table_Initialization.sql", "utf8"));
  return db;
}

test("whole-board repour preserves AD split planes and repours ordinary zones", () => {
  const db = database();
  try {
    for (const id of [1, 2, 3, 4]) zone(db, id, box(), {}, 1, id === 3 ? 0 : 1);
    db.exec(`INSERT INTO project_meta(key,value) VALUES('altium_plane_slots','1=3;4=1');
      UPDATE copper_pour_geometry SET origin='altium' WHERE pour_id IN (2,3);
      UPDATE copper_pour SET figure_name='altium_split_plane_4' WHERE id=4;`);
    const batch = new CopperBatch();
    batch.run(db, ["1", "2"]);
    db.exec(`UPDATE copper_pour_geometry SET origin=CASE pour_id WHEN 1 THEN 'altium_split_plane'
      ELSE 'altium_island' END WHERE geom_role='ACTUAL'`);
    const planes = () => db.prepare("SELECT CAST(id AS TEXT),generation,origin FROM copper_pour_geometry WHERE pour_id IN (1,2) AND geom_role='ACTUAL' ORDER BY pour_id").all();
    const before = planes();
    assert.equal(before.length, 2);
    assert.equal(batch.list(db, { includeSplitPlanes: true }).length, 4);
    const ids = batch.list(db).map(z => z.id);
    assert.deepEqual(ids, ["3", "4"]);
    assert.equal(batch.run(db, ids).length, 2);
    assert.deepEqual(planes(), before);
  } finally { db.close(); }
});

test("batch source reuse preserves dependency plans and refreshes on the next batch", () => {
  const db = database();
  try {
    zone(db, 1, box(), { priority: 10 }, 1);
    zone(db, 2, box(2000000), { priority: 5 }, 2);
    zone(db, 3, box(4000000), {}, 3);
    const plain = new CopperFillSvc();
    const reads = new CopperBatchReads(db), cached = new CopperFillSvc(reads);
    for (const id of ["1", "2", "3"]) {
      const original = plain.prepare(db, id), reused = cached.prepare(db, id);
      const { prepareTiming: ignoredA, ...a } = original;
      const { prepareTiming: ignoredB, ...b } = reused;
      assert.deepEqual(b, a);
    }
    assert.strictEqual(reads.base("1"), reads.base("1"));
    db.prepare("UPDATE copper_pour_geometry SET source_rev=4 WHERE pour_id=1").run();
    assert.equal(Number(new CopperBatchReads(db).base("1").slot.source_rev), 4);
  } finally { db.close(); }
});
function zone(db: DatabaseSync, id: number, ring: CurveRing = box(), options = {}, net = 1, layer = 0) {
  db.prepare("INSERT INTO copper_pour(id,layer_id,net_id,raw_geom_json) VALUES(?,?,?,?)")
    .run(id, layer, net, JSON.stringify({ min_width: 0, clearance: 200000, ...options }));
  db.prepare("INSERT INTO object_node(id,object_id,parent_node_id) VALUES(?,?,0)").run(id, id);
  db.prepare("INSERT INTO copper_pour_geometry(id,pour_id,geom_role,source_rev) VALUES(?,?,'BASE',3)").run(id, id);
  db.prepare("INSERT INTO copper_pour_region(id,geometry_id) VALUES(?,?)").run(id, id);
  db.prepare("INSERT INTO copper_pour_contour(id,region_id,is_closed,ring_data) VALUES(?,?,1,?)")
    .run(id, id, ring.every(e => !e.center) ? new CopperRingCodec().encode(ring.map(e => e.a)) : null);
  if (ring.some(e => e.center)) {
    const insert = db.prepare(`INSERT INTO copper_pour_segment(id,contour_id,seq_no,segment_type,x1,y1,x2,y2,cx,cy,radius,clockwise)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`);
    ring.forEach((e, i) => insert.run(id * 100 + i, id, i, e.center ? 2 : 1, e.a.x, e.a.y, e.b.x, e.b.y,
      e.center?.x ?? 0, e.center?.y ?? 0, e.radius ?? 0, Number(!!e.clockwise)));
  }
}
function actual(db: DatabaseSync, id: number) { return new CopperSource().read(db, String(id), "ACTUAL"); }

test("corner options persist through creation and repour without editing BASE", () => {
  const db = database();
  try {
    db.exec("INSERT INTO layer(id,layer_id,is_conductor) VALUES(1,0,1)");
    const batch = new CopperBatch(), source = new CopperSource();
    const { pourId } = createSolidCopper(db, { layer: 0, netId: "0", minWidthMm: 0,
      outline: [{x:0,y:0},{x:10,y:0},{x:10,y:10},{x:0,y:10}],
      smooth_mode: "fillet", smooth_radius_mm: 1, sharp_radius_mm: 0.1 });
    const original = source.read(db, pourId).curves;
    const rounded = source.read(db, pourId, "ACTUAL").curves;
    assert.equal(original[0].outer.length, 4);
    assert.ok(rounded[0].outer.length > 8);
    batch.run(db, [pourId]);
    assert.deepEqual(source.read(db, pourId, "ACTUAL").curves, rounded);
    const { sources } = batch.prepare(db, [pourId], undefined, { smooth_mode: "none", sharp_radius: 0 });
    batch.publish(db, sources, new Map([[pourId, new CopperFillSvc().fill(sources[0])]]));
    assert.deepEqual(source.read(db, pourId).curves, original);
    assert.equal(source.read(db, pourId, "ACTUAL").curves[0].outer.length, 4);
    assert.equal(batch.prepare(db, [pourId]).sources[0].plan.smoothMode, undefined);
  } finally { db.close(); }
});
function snapshot(db: DatabaseSync) {
  return ["copper_pour", "copper_pour_geometry", "copper_pour_region", "copper_pour_contour", "copper_pour_segment", "object_node"]
    .map(table => {
      const stmt = db.prepare(`SELECT * FROM ${table} ORDER BY id`);
      stmt.setReadBigInts(true);
      return stmt.all();
    });
}

test("AD REMOVEDEAD only uses earlier same-net ACTUAL with a current revision", () => {
  const db = database();
  try {
    const policy = { island_policy: "remove_unconnected" };
    zone(db, 1, box(), { ...policy, pour_order: 1 });
    zone(db, 2, box(9000000), { ...policy, pour_order: 2 });
    zone(db, 3, box(30000000), policy);
    zone(db, 4, box(8000000), policy, 1, 1);
    zone(db, 5, box(8000000), { island_policy: "keep_all" });
    db.exec("UPDATE copper_pour_geometry SET origin='altium'");
    const batch = new CopperBatch(), service = new CopperFillSvc();
    const { sources } = batch.prepare(db, ["2", "1"]);
    assert.equal(sources[0].sameNet, undefined);
    assert.deepEqual(sources[1].sameNet, ["1"]);
    assert.throws(() => service.fill(sources[1]), /missing_same_net_actual/);
    const first = sources[0];
    first.plan.anchors = [{ outer: box(1000000, 1000000, 500000, 500000), holes: [] }];
    const output = service.fill(first);
    assert.equal(output.curves.length, 1);
    batch.publish(db, [first], new Map([["1", output]]));
    assert.equal(service.preview(db, "2").curves.length, 1);
    db.exec("UPDATE copper_pour_geometry SET source_rev=4 WHERE pour_id=1 AND geom_role='BASE'");
    assert.equal(service.preview(db, "2").curves.length, 0);
    batch.run(db, ["1", "2"]);
    assert.equal(actual(db, 1).curves.length, 0);
    assert.equal(actual(db, 2).curves.length, 0);
  } finally { db.close(); }
});

test("compact line rings preserve signed coordinates and verify the full stored value", () => {
  const codec = new CopperRingCodec();
  const ring = box(-2147483648, -1, 4294967295, 2147483648);
  const points = ring.map(e => e.a);
  const data = codec.encodeRing(ring);
  assert.deepEqual(data, codec.encode(points));
  assert.ok(codec.verifyRing(data, ring));
  assert.equal(codec.verifyRing(codec.encode([...points.slice(1), points[0]]), ring), false);
  const wide = points.map(p => ({ x: p.x + 2 ** 32, y: p.y }));
  assert.equal(codec.verifyRing(codec.encode(wide), ring), false);
  assert.throws(() => codec.encodeRing(math.lines(wide)), /coordinate_range/);
  data[24] ^= 1;
  assert.throws(() => codec.verifyRing(data, ring), /payload_checksum/);
});

test("batched track reads preserve inherited layer, ordering and per-zone spacing", () => {
  const db = database();
  try {
    zone(db, 21); zone(db, 22, box(), {}, 2, 1); zone(db, 23, box(), {}, 3, 2);
    db.exec(`INSERT INTO trace_path(id,layer_id,net_id,width_mm) VALUES(50,1,2,200000);
      INSERT INTO object_node(id,object_id,parent_node_id) VALUES(51,50,0),(52,72,51),(53,71,51);
      INSERT INTO trace_segment(id,layer_id,segment_type,x1_mm,y1_mm,x2_mm,y2_mm,width_mm)
        VALUES(73,0,1,1,1,1000000,1,200000),(72,-1,1,1,1,1000000,1,0),
              (71,0,1,1,1,2000000,1,0),(74,3,1,1,1,1000000,1,200000)`);
    const ids = ["21", "22", "23"], cache = createCopperInputCache(db, ids);
    for (const id of ids) assert.deepEqual(prepareCopperInput(db, id, {}, cache), prepareCopperInput(db, id));
    assert.deepEqual([...cache.tracksByLayer.keys()].sort(), [0, 1, 2]);
    assert.deepEqual(cache.tracksByLayer.get(0)!.map(t => t.id), ["71", "73"]);
    assert.deepEqual(prepareCopperInput(db, "22", {}, cache).trackAnchors.map(t => t.id), ["72"]);
    assert.deepEqual(prepareCopperInput(db, "21", { avoid: false }, cache).trackObstacles, []);
    for (const clearance of [0, 123000]) {
      const rows = prepareCopperInput(db, "21", { clearance }, cache).trackObstacles;
      assert.deepEqual(rows.map(r => r.clearanceDbu), [clearance, clearance]);
    }
    db.exec("UPDATE trace_segment SET x2_mm=3000000 WHERE id=71");
    assert.equal(prepareCopperInput(db, "21").trackObstacles[0].x2_mm, 3000000);
  } finally { db.close(); }
});

test("keepout geometry is shared within a layer and refreshed in the next batch", () => {
  const db = database();
  try {
    zone(db, 21); zone(db, 22); zone(db, 23, box(), {}, 2, 1);
    db.exec(`INSERT INTO area_figure(id,layer_id) VALUES(91,5000);
      INSERT INTO area_figure_contour(id,area_figure_id) VALUES(92,91)`);
    const insert = db.prepare("INSERT INTO area_figure_segment(id,contour_id,seq_no,x1,y1,x2,y2) VALUES(?,92,?,?,?,?,?)");
    box(1000000, 1000000, 500000, 500000).forEach(({ a, b }, i) => insert.run(100 + i, i, a.x, a.y, b.x, b.y));
    const batch = new CopperBatch();
    const [a, b, c] = batch.prepare(db, ["21", "22", "23"]).sources;
    assert.equal(a.plan.limits!.copperOut.length, 1);
    assert.strictEqual(a.plan.limits, b.plan.limits);
    assert.notStrictEqual(a.plan.limits, c.plan.limits);
    db.exec(`UPDATE area_figure SET raw_geom_json='{"keepoutRules":"copperpour=allowed"}' WHERE id=91`);
    const fresh = batch.prepare(db, ["21"]).sources[0];
    assert.equal(fresh.plan.limits!.copperOut.length, 0);
    assert.equal(a.plan.limits!.copperOut.length, 1);
  } finally { db.close(); }
});

test("batch publication verifies every target after the last write and rolls back on tampering", () => {
  const db = database();
  try {
    zone(db, 21); zone(db, 22, box(), {}, 1, 1);
    const batch = new CopperBatch(), ids = ["21", "22"];
    batch.run(db, ids);
    const stable = snapshot(db);
    const first = `SELECT c.id FROM copper_pour_contour c JOIN copper_pour_region r ON r.id=c.region_id
      JOIN copper_pour_geometry g ON g.id=r.geometry_id WHERE g.geom_role='ACTUAL' ORDER BY g.generation LIMIT 1`;
    for (const change of [
      `UPDATE copper_pour_contour SET is_closed=0 WHERE id=(${first})`,
      `UPDATE copper_pour_contour SET seq_no=4 WHERE id=(${first})`,
      `UPDATE copper_pour_contour SET ring_data=(SELECT ring_data FROM copper_pour_contour WHERE id=21) WHERE id=(${first})`,
      `INSERT INTO copper_pour_segment(id,contour_id) VALUES(88,(${first}))`,
    ]) {
      db.exec(`CREATE TRIGGER change_first AFTER UPDATE ON copper_pour
        WHEN (SELECT count(*) FROM copper_pour_geometry WHERE geom_role='ACTUAL')=2
        BEGIN ${change}; END`);
      assert.throws(() => batch.run(db, ids), /dto_value_changed|duplicate_material/);
      assert.deepEqual(snapshot(db), stable);
      db.exec("DROP TRIGGER change_first");
    }
    db.exec("INSERT INTO object_node(id,object_id,parent_node_id) VALUES(90,21,0)");
    const duplicate = snapshot(db);
    assert.throws(() => batch.run(db, ids), /唯一工程对象节点/);
    assert.deepEqual(snapshot(db), duplicate);
  } finally { db.close(); }
});

test("a missing root past the first 500 targets rolls back earlier deletes", () => {
  const db = database();
  try {
    const batch = new CopperBatch(), ids = Array.from({ length: 501 }, (_, i) => String(i + 1));
    for (const id of ids) zone(db, Number(id), box(), { fill_mode: 0 });
    const initial = batch.run(db, ids);
    const current = batch.run(db, ids);
    assert.equal(current.length, ids.length);
    assert.ok(current.every((r, i) => r.generation === initial.length + i + 1 && r.fillState === 4));
    db.prepare("DELETE FROM object_node WHERE object_id=?").run(current.at(-1)!.pourId);
    const stable = snapshot(db);
    assert.throws(() => batch.run(db, ids), /唯一工程对象节点/);
    assert.deepEqual(snapshot(db), stable);
  } finally { db.close(); }
});

test("repouring a subset keeps other ACTUAL records and original curved BASE material", () => {
  const db = database();
  try {
    const circle = math.circle({ x: 5000000, y: 5000000 }, 4000000);
    zone(db, 21, circle); zone(db, 22, box(), {}, 1, 1); zone(db, 23, box(), {}, 1, 2);
    const batch = new CopperBatch();
    batch.run(db, ["21", "22", "23"]);
    const saved = actual(db, 22), base = new CopperSource().read(db, "21");
    const nodes = () => db.prepare("SELECT CAST(id AS TEXT) AS id FROM object_node WHERE parent_node_id=22 ORDER BY id").all();
    const stable = nodes();
    batch.run(db, ["21", "23"], 0.25);
    assert.deepEqual(new CopperSource().read(db, "21"), base);
    assert.deepEqual(actual(db, 22), saved);
    assert.deepEqual(nodes(), stable);
    db.exec("UPDATE copper_pour_geometry SET geom_role='REF' WHERE pour_id=21 AND geom_role='ACTUAL'");
    db.exec("UPDATE copper_pour_geometry SET geom_role='ACTUAL' WHERE pour_id=21 AND geom_role='BASE'");
    assert.deepEqual(new CopperSource().read(db, "21", "ACTUAL", true).curves, base.curves);
  } finally { db.close(); }
});

test("create supports occupied layers and refreshes lower zones without changing peer widths", () => {
  const db = database();
  try {
    db.exec("INSERT INTO layer(id,layer_id,is_conductor) VALUES(1,0,1); INSERT INTO constraint_net(id,netname) VALUES(1,'GND'),(2,'VCC')");
    zone(db, 21, box(), { min_width: 100000 }, 0);
    zone(db, 22, box(), { min_width: 150000 }, 1, 1);
    new CopperBatch().run(db, ["21", "22"]);
    const otherLayer = actual(db, 22).slot;
    const generation = Number(actual(db, 21).slot.generation);
    assert.equal(copperCreateOptions(db).layers[0].occupied, true);
    const outline = [{ x: 2, y: 2 }, { x: 4, y: 2 }, { x: 4, y: 4 }, { x: 2, y: 4 }];
    const created = createSolidCopper(db, { layer: 0, netId: "1", outline, minWidthMm: 0.2 });
    assert.equal(created.fillState, 2);
    assert.equal(math.contains(new CopperSource().read(db, created.pourId, "ACTUAL").curves, { x: 3000000, y: 3000000 }), true);
    assert.equal(math.contains(actual(db, 21).curves, { x: 3000000, y: 3000000 }), false);
    assert.ok(Number(actual(db, 21).slot.generation) > generation);
    assert.deepEqual(actual(db, 22).slot, otherLayer);
    assert.deepEqual(new CopperBatch().list(db).filter(z => z.layer === "0").map(z => z.minWidthMm), [0.1, 0.2]);
    // 同网络允许重叠；异网络新区必须避让已存在的较高顺序铜区。
    const same = createSolidCopper(db, { layer: 0, netId: "1", outline });
    assert.equal(math.contains(new CopperSource().read(db, same.pourId, "ACTUAL").curves, { x: 3000000, y: 3000000 }), true);
    const different = createSolidCopper(db, { layer: 0, netId: "2", outline });
    assert.deepEqual(new CopperSource().read(db, different.pourId, "ACTUAL").curves, []);
    // 模拟草稿调用方事务：同层旧区非法时，新增 BASE 和旧 ACTUAL 必须一起回滚。
    db.prepare("UPDATE copper_pour_contour SET ring_data=NULL WHERE region_id=21").run();
    const stable = snapshot(db);
    db.exec("BEGIN");
    assert.throws(() => createSolidCopper(db, { layer: 0, netId: "1", outline }));
    db.exec("ROLLBACK");
    assert.deepEqual(snapshot(db), stable);
  } finally { db.close(); }
});

test("repour reads island policies and publishes empty ACTUAL only for eligible copper", () => {
  const db = database();
  try {
    const small = box(0, 0, 1000000, 1000000);
    zone(db, 21, small, { island_policy: "remove_small", remove_small_mm: 1.01 });
    // 构造guard会内收原边界；阈值按实际铜面积判定，不按BASE面积判定。
    zone(db, 22, small, { island_policy: "remove_small", remove_small_mm: 0.98 }, 1, 1);
    zone(db, 23, small, { remove_island: true }, 0, 2);
    zone(db, 24, small, { island_policy: "keep_all", remove_island: true }, 1, 3);
    const result = new CopperBatch().run(db, ["21", "22", "23", "24"]);
    assert.ok(result.every(row => row.fillState === 2));
    assert.deepEqual([21, 22, 23, 24].map(id => actual(db, id).curves.length), [0, 1, 1, 1]);
  } finally { db.close(); }
});

test("Clipper2 WASM repour stores circular outlines and curved track clearance as compact line rings", () => {
  const db = database();
  try {
    zone(db, 21, math.circle({ x: 5000000, y: 5000000 }, 4000000));
    zone(db, 22, box(), { priority: 1, fixed_copper: true }, 1);
    // 弧形走线必须保留完整避让孔。
    db.exec(`INSERT INTO trace_segment(id,layer_id,segment_type,x1_mm,y1_mm,x2_mm,y2_mm,cx_mm,cy_mm,radius_mm,width_mm,raw_geom_json)
      VALUES(71,0,2,7000000,5000000,5000000,7000000,5000000,5000000,2000000,200000,'{"netId":"2"}')`);
    const result = new CopperBatch().run(db, ["21"])[0];
    const curves = actual(db, 21).curves;
    assert.equal(result.holes, 1);
    assert.ok(curves[0].outer.length > 4);
    assert.ok(curves[0].holes[0].length > 4);
    assert.ok([curves[0].outer, ...curves[0].holes].every(ring => ring.every(e => !e.center)));
    assert.equal(math.contains(curves, { x: 7000000, y: 5000000 }), false);
    assert.equal(math.contains(curves, { x: 5000000, y: 5000000 }), true);
    assert.equal(db.prepare(`SELECT count(*) AS n FROM copper_pour_segment s JOIN copper_pour_contour c ON c.id=s.contour_id
      JOIN copper_pour_region r ON r.id=c.region_id JOIN copper_pour_geometry g ON g.id=r.geometry_id WHERE g.geom_role='ACTUAL'`).get()?.n, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM object_node WHERE object_id IN (SELECT id FROM copper_pour_segment)").get()?.n, 0);
    assert.equal(result.report.offset_mode, "typescript_clipper2_wasm");
    db.exec("DELETE FROM trace_segment");
    // 第二层纯线 BASE 不受第一层影响，ACTUAL 应直接写 PCBRING1。
    zone(db, 23, box(), {}, 1, 1);
    new CopperBatch().run(db, ["23"]);
    const row = db.prepare(`SELECT ring_data FROM copper_pour_contour c JOIN copper_pour_region r ON r.id=c.region_id
      JOIN copper_pour_geometry g ON g.id=r.geometry_id WHERE g.pour_id=23 AND g.geom_role='ACTUAL'`).get();
    const points = new CopperRingCodec().decode(row?.ring_data);
    assert.equal(points.length, 4);
    assert.deepEqual(points.map(p => `${p.x},${p.y}`).sort(), box(6032, 6032, 9987936, 9987936).map(e => `${e.a.x},${e.a.y}`).sort());
    assert.equal(new ObjectService(db).getPtOfCopperId(23)[0].vecOutlines.length, 4);
  } finally { db.close(); }
});

test("batch repour orders same-layer zones and requires current external higher results", () => {
  const db = database();
  try {
    zone(db, 21, box(1000000, 1000000, 2000000, 2000000), { priority: 2 }, 1);
    zone(db, 22, box(), { priority: 1 }, 2);
    zone(db, 23, box(), { priority: 999 }, 0);
    assert.throws(() => new CopperBatch().run(db, ["22"]), /ACTUAL/);
    const batch = new CopperBatch();
    const result = batch.run(db, ["23", "22", "21"], 0.25);
    assert.deepEqual(result.map(r => r.pourId), ["21", "22", "23"]);
    assert.ok(result.every(r => r.report.min_width_dbu === 250000));
    assert.deepEqual(batch.list(db).map(row => row.minWidthMm), [0.25, 0.25, 0.25]);
    assert.equal(actual(db, 22).curves[0].holes.length, 1);
    assert.deepEqual(actual(db, 23).curves, []);
    assert.equal(db.prepare("SELECT is_filled FROM copper_pour WHERE id=23").get()?.is_filled, 1);
    const stable = snapshot(db);
    db.exec("UPDATE copper_pour_geometry SET source_rev=4 WHERE pour_id=21 AND geom_role='BASE'");
    assert.throws(() => new CopperBatch().run(db, ["22"]), /higher_actual_stale/);
    db.exec("UPDATE copper_pour_geometry SET source_rev=3 WHERE pour_id=21 AND geom_role='BASE'");
    assert.deepEqual(snapshot(db), stable);
  } finally { db.close(); }
});

test("local repour follows transitive clearance overlaps without copying option overrides", () => {
  const db = database();
  try {
    zone(db, 21, box(0,0,2e6,2e6), {priority:4}, 1);
    zone(db, 22, box(2.1e6,0,2e6,2e6), {priority:3}, 2);
    zone(db, 23, box(4e6,0,2e6,2e6), {priority:2}, 3);
    zone(db, 24, box(8e6,0,2e6,2e6), {}, 4);
    zone(db, 25, box(), {}, 2, 1);
    const batch = new CopperBatch();
    const prepared = batch.prepare(db, ["21"], 0.15, {minCopperSideMm:0.5});
    assert.deepEqual(prepared.related, ["22","23"]);
    assert.deepEqual(prepared.sources.map(z => z.plan.minWidth), [150000,0,0]);
    assert.deepEqual(prepared.sources.map(z => z.plan.minCopperArea), [250000000000,undefined,undefined]);
    assert.deepEqual(batch.run(db, ["21"]).map(z => z.pourId), ["21","22","23"]);
    db.exec("UPDATE copper_pour SET is_locked=1 WHERE id=23");
    const stable = snapshot(db);
    assert.throws(() => batch.run(db, ["21"]), /impact_locked: 23/);
    assert.throws(() => batch.run(db, ["21", "22", "23", "24"]), /impact_locked: 23/);
    assert.deepEqual(snapshot(db), stable);
  } finally { db.close(); }
});

test("local repour skips holes, tangency, same net and unrelated layers", () => {
  const db = database();
  try {
    zone(db, 21, box(), {priority:3}, 1);
    db.prepare("INSERT INTO copper_pour_contour(id,region_id,contour_type,seq_no,is_closed,ring_data) VALUES(99,21,2,1,1,?)")
      .run(new CopperRingCodec().encode(box(2e6,2e6,6e6,6e6).map(e=>e.a).reverse()));
    zone(db, 22, box(3e6,3e6,2e6,2e6), {}, 2);
    zone(db, 23, box(10.2e6,0,1e6,1e6), {}, 3);
    zone(db, 24, box(), {}, 1);
    zone(db, 25, box(), {}, 2, 1);
    assert.deepEqual(new CopperBatch().prepare(db, ["21"]).related, []);
  } finally { db.close(); }
});

test("V5 minimum copper area acts on the outer body and accepts an explicit zero", () => {
  const db = database();
  try {
    zone(db, 21, box(0,0,1e6,1e6), {min_copper_area:2e12}, 0);
    const batch = new CopperBatch();
    const first = batch.run(db, ["21"])[0];
    assert.equal(first.islands, 0);
    assert.deepEqual(first.report["body_filter"], { before: 1, removed: 1 });
    assert.equal(first.report["empty_cause"], "rule_removed");
    const {sources} = batch.prepare(db, ["21"], undefined, {minCopperSideMm:0});
    assert.equal(sources[0].rules.values.min_copper_area, 0);
    const output = new CopperFillSvc().fill(sources[0]);
    assert.equal(output.curves.length, 1);
    batch.publish(db, sources, new Map([["21", output]]));
    assert.equal(batch.prepare(db, ["21"]).sources[0].plan.minCopperArea, 0);
    assert.equal(actual(db, 21).curves.length, 1);
    assert.throws(() => batch.prepare(db, ["21"], undefined, {minCopperSideMm:-1}));
  } finally { db.close(); }
});

test("body area preserves holes and remains independent of the AD minimum polygon area", () => {
  const db = database();
  try {
    zone(db, 21, box(), {min_copper_area: 90e12}, 0);
    db.prepare("INSERT INTO copper_pour_contour(id,region_id,contour_type,seq_no,is_closed,ring_data) VALUES(99,21,2,1,1,?)")
      .run(new CopperRingCodec().encode(box(2e6,2e6,6e6,6e6).map(e=>e.a).reverse()));
    const batch = new CopperBatch();
    const base = () => new CopperSource().read(db, "21").curves;
    const original = base();
    assert.equal(batch.run(db, ["21"])[0].holes, 1);
    db.exec("UPDATE copper_pour SET raw_geom_json=json_set(raw_geom_json,'$.min_polygon_area_dbu2',110000000000000)");
    assert.equal(batch.run(db, ["21"])[0].islands, 0);
    assert.deepEqual(base(), original);
  } finally { db.close(); }
});

test("V5 body cut only splits facing edges strictly closer than 20 DBU", () => {
  const shape = (w: number) => [{ holes: [], outer: math.lines([[0,0],[2000,0],[2000,1000],[3000,1000],
    [3000,500],[4000,500],[4000,1500],[3000,1500],[3000,1000+w],[2000,1000+w],[2000,2000],[0,2000]]
    .map(([x,y]) => ({x,y}))) }];
  const clip = new ClipRegionBool();
  for (const w of [6, 18, 19, 20, 21]) {
    const source = shape(w), result = cutBodyNecks(source, clip);
    assert.equal(result.length, w < 20 ? 2 : 1, String(w));
    assert.equal(source[0].outer.length, 12);
    if (w >= 20) assert.strictEqual(result, source);
  }
});

test("batch publication rolls back all targets on SQL failure and invalid source rules", () => {
  const db = database();
  try {
    zone(db, 21); zone(db, 22, box(), {}, 1, 1);
    new CopperBatch().run(db, ["21", "22"]);
    const stable = snapshot(db);
    db.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON copper_pour_geometry
      WHEN NEW.pour_id=22 AND NEW.geom_role='ACTUAL' BEGIN SELECT RAISE(ABORT,'injected store failure'); END`);
    assert.throws(() => new CopperBatch().run(db, ["21", "22"], 0.25), /injected store failure/);
    assert.deepEqual(snapshot(db), stable);
    db.exec("DROP TRIGGER fail_second");
    db.prepare("UPDATE copper_pour SET raw_geom_json=? WHERE id=22").run('{"pad_connection":"thermal","thermal_spoke_count":3}');
    const unsupported = snapshot(db);
    assert.throws(() => new CopperBatch().run(db, ["21", "22"]), /热焊盘辐条数/);
    assert.deepEqual(snapshot(db), unsupported);
    db.prepare("UPDATE copper_pour SET raw_geom_json=? WHERE id=22").run('{"fill_mode":0}');
    const [suppressed] = new CopperBatch().run(db, ["22"]);
    assert.equal(suppressed.fillState, 4);
    assert.equal(db.prepare("SELECT is_filled FROM copper_pour WHERE id=22").get()?.is_filled, 0);
    assert.deepEqual(actual(db, 22).curves, []);
  } finally { db.close(); }
});

test("corrupt and duplicate compact material cannot overwrite existing ACTUAL", () => {
  const db = database();
  try {
    zone(db, 21);
    new CopperBatch().run(db, ["21"]);
    db.exec("INSERT INTO copper_pour_segment(id,contour_id,x1,y1,x2,y2) VALUES(1,21,0,0,10000000,0)");
    const duplicate = snapshot(db);
    assert.throws(() => new CopperBatch().run(db, ["21"]), /duplicate_material/);
    assert.deepEqual(snapshot(db), duplicate);
    db.exec("DELETE FROM copper_pour_segment WHERE id=1");
    db.prepare("UPDATE copper_pour_contour SET ring_data=? WHERE id=21").run(Buffer.from("bad"));
    const corrupt = snapshot(db);
    assert.throws(() => new CopperBatch().run(db, ["21"]), /ring_payload/);
    assert.deepEqual(snapshot(db), corrupt);
  } finally { db.close(); }
});


test("plan passes distinct higher BASE and empty ACTUAL to the calculation boundary", () => {
  const db = database();
  try {
    zone(db, 21, box(), { priority: 10 }, 2);
    zone(db, 22, box(), { priority: 0 }, 1);
    const service = new CopperFillSvc();
    const prepared = service.prepare(db, "22");
    let captured: CopperPlan | undefined;
    // 截获正式计算边界，确认空 ACTUAL 不会被 BASE 替代。
    (service as any).geometry.run = (plan: CopperPlan) => {
      captured = structuredClone(plan);
      return { curves: [], report: { ok: true } };
    };
    assert.throws(() => service.fill(prepared), /missing_higher_actual/);
    service.fill(prepared, new Map([["21", []]]));
    assert.equal(captured!.higherCopper![0].id, "21");
    assert.deepEqual(captured!.higherCopper![0].actual, []);
    assert.ok(captured!.higherCopper![0].base.length);
    assert.deepEqual(captured!.ruleSnapshot!.priority, 0);
    assert.deepEqual(captured!.obstacles.at(-1)!.curves, captured!.higherCopper![0].base);
  } finally { db.close(); }
});
