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

const math = new CurveMath();
const box = (x = 0, y = 0, w = 10000000, h = 10000000) =>
  math.lines([{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }]);

function database() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync("orm/generated/HQPCBLite_Table_Initialization.sql", "utf8"));
  return db;
}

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
function snapshot(db: DatabaseSync) {
  return ["copper_pour", "copper_pour_geometry", "copper_pour_region", "copper_pour_contour", "copper_pour_segment", "object_node"]
    .map(table => {
      const stmt = db.prepare(`SELECT * FROM ${table} ORDER BY id`);
      stmt.setReadBigInts(true);
      return stmt.all();
    });
}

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
