import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { writePoints } from "./copperFixture";
import { copperProperties } from "../src/board/copper/fields";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";
import { CurveMath } from "../src/geometry/curveMath";
import { CopperBatch } from "../src/service/copper/batch";
import { CopperFillSvc } from "../src/service/copper/fillService";
import { prepareCopperInput } from "../src/service/copper/input";
import { CopperSource } from "../src/service/copper/source";

/** 按正式工程表造夹具，绕过任何来源转换器，仅验证重铺。 */
function board(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync("orm/generated/HQPCBLite_Table_Initialization.sql", "utf8"));
  db.exec(`INSERT INTO layer(id,layer_id,is_conductor,conductor_index) VALUES (1,0,1,0),(2,1,1,1),(3,2,1,2);
    INSERT INTO constraint_net(id,netname) VALUES (1,'GND'),(2,'VCC');
    INSERT INTO copper_pour(id,layer_id,net_id) VALUES (21,0,1),(22,1,1),(23,2,1);
    INSERT INTO object_node(id,object_id,parent_node_id) VALUES (201,21,0),(202,22,0),(203,23,0);
    INSERT INTO copper_pour_geometry(id,pour_id,geom_role,source_rev) VALUES (31,21,'BASE',1),(32,22,'BASE',1),(33,23,'BASE',1);
    INSERT INTO copper_pour_region(id,geometry_id) VALUES (41,31),(42,32),(43,33);
    INSERT INTO copper_pour_contour(id,region_id) VALUES (51,41),(52,42),(53,43);`);
  db.prepare("UPDATE copper_pour SET properties_json=?").run(copperProperties({}));
  for (const id of [51, 52, 53]) writePoints(db, id, [
    { x: 0, y: 0 }, { x: 10e6, y: 0 }, { x: 10e6, y: 10e6 }, { x: 0, y: 10e6 },
  ]);
  return db;
}

test("pin AntiPad is layer-local, respects the V5 threshold, and excludes technology apertures", t => {
  const db = board(t);
  db.exec(`INSERT INTO padstack_def(id,definition_key) VALUES (100,'native');
    INSERT INTO symbol_pin_def(id,padstack_def_id) VALUES (110,100);
    INSERT INTO component_pin(id,symbol_pin_def_id,net_id,abs_x_mm,abs_y_mm,layer_from_id,layer_to_id)
      VALUES (120,110,2,5000000,5000000,0,2);
    INSERT INTO object_node(id,object_id,parent_node_id) VALUES (1,100,0),(2,131,1),(3,132,1),(4,133,1),(5,134,1),(6,135,1);
    INSERT INTO pad_geometry(id,layer_id,layer_scope,pad_use_type,shape_class,width_mm,height_mm,raw_vx_item) VALUES
      (131,0,'Begin',1,'rect',250000,200000,''),
      (132,0,'Begin',2,'rect',1000000,600000,''),
      (133,-1,'Internal',2,'oval',800000,500000,''),
      (134,0,'Begin',2,'rect',3000000,2000000,'<ThermalPad/>'),
      (135,0,'Solder_Top',2,'rect',4000000,3000000,'');`);
  const flash = (pour: string) => prepareCopperInput(db, pour).padObstacles.map(({ pad }) => [pad.shape, pad.w, pad.h]);
  assert.deepEqual(flash("21"), [["rect", 250000, 200000]], "4× exactly keeps Regular");
  assert.deepEqual(flash("22"), [["oval", 800000, 500000]], "scope-only native Internal slot");
  assert.deepEqual(flash("23"), [], "no borrowing from an adjacent layer");
  db.exec("UPDATE pad_geometry SET width_mm=249999 WHERE id=131");
  assert.deepEqual(flash("21"), [["rect", 1000000, 600000]]);
  db.exec("UPDATE padstack_def SET definition_key='kicad_abcd'");
  assert.deepEqual(flash("21"), [["rect", 249999, 200000]], "KiCad use 2 is not V5 AntiPad");
  assert.deepEqual(flash("22"), []);
  db.exec("UPDATE padstack_def SET definition_key='allegro_pin'; UPDATE pad_geometry SET pad_use_type=3 WHERE id=132");
  assert.deepEqual(flash("21"), [["rect", 1000000, 600000]], "Lite Allegro uses 3");
});

test("a rotated rectangular via and a drill-only layer reach ACTUAL with distinct axes", async t => {
  const db = board(t);
  db.exec(`INSERT INTO padstack_def(id,definition_key,object_type) VALUES (100,'native',2);
    INSERT INTO via(id,net_id,padstackdef_id,x_mm,y_mm,layer_from_id,layer_to_id,rotation_deg)
      VALUES (120,2,100,5000000,5000000,0,2,90);
    INSERT INTO object_node(id,object_id,parent_node_id) VALUES (1,100,0),(2,131,1),(3,132,1),(4,141,1);
    INSERT INTO pad_geometry(id,layer_id,pad_use_type,shape_class,width_mm,height_mm) VALUES
      (131,0,1,'rect',1400000,400000),(132,1,2,'rect',2000000,2000000);
    INSERT INTO drill_geometry(id,diameter_mm,slot_width_mm,slot_height_mm,shape_name)
      VALUES (141,300000,600000,300000,'oval');`);
  await ClipperRuntime.load();
  const fill = new CopperFillSvc(), math = new CurveMath();
  const top = fill.preview(db, "21");
  const contact = top.prepared.plan.contacts!.find(c => c.id === "120")!;
  const box = math.ringBox(contact.body[0].outer);
  assert.deepEqual([box.maxX - box.minX, box.maxY - box.minY], [400000, 1400000]);
  assert.ok(math.contains(top.curves, { x: 5560000, y: 5000000 }));
  assert.ok(!math.contains(top.curves, { x: 5000000, y: 5560000 }));

  db.exec("UPDATE via SET net_id=1");
  const inner = prepareCopperInput(db, "22");
  assert.deepEqual(inner.viaAnchors, []);
  assert.deepEqual(inner.viaObstacles, []);
  assert.deepEqual(inner.drillObstacles.map(({ id, drill }) => [id, drill.shape, drill.w, drill.h, drill.angle]),
    [["120", "oval", 600000, 300000, -90]]);
  const batch = new CopperBatch(), source = new CopperSource();
  db.exec("UPDATE via SET net_id=2");
  batch.run(db, ["21", "22"]);
  const copper = source.read(db, "22", "ACTUAL").curves;
  assert.ok(!math.contains(copper, { x: 5000000, y: 5250000 }));
  assert.ok(math.contains(copper, { x: 5650000, y: 5000000 }), "AntiPad must not substitute for an inner via flash");
  const actualTop = source.read(db, "21", "ACTUAL").curves;
  assert.ok(math.contains(actualTop, { x: 5560000, y: 5000000 }));
  assert.ok(!math.contains(actualTop, { x: 5000000, y: 5560000 }));

  db.exec("UPDATE pad_geometry SET geometry_type=6,shape_class='',polygon_side_count=6 WHERE id=131");
  const hex = fill.prepare(db, "21").plan.contacts!.find(c => c.id === "120")!;
  assert.equal(hex.body[0].outer.length, 6, "V5 regular polygons preserve their side count");

  db.exec("UPDATE pad_geometry SET layer_id=0,pad_use_type=1 WHERE id=132");
  assert.throws(() => batch.run(db, ["21", "22"]), /多个 Regular/);
  assert.deepEqual(source.read(db, "21", "ACTUAL").curves, actualTop, "invalid source must keep prior ACTUAL");
  db.exec("UPDATE pad_geometry SET pad_use_type=2 WHERE id=132; UPDATE drill_geometry SET slot_height_mm=0");
  assert.throws(() => prepareCopperInput(db, "22"), /槽尺寸不完整/);
  db.exec(`UPDATE drill_geometry SET slot_height_mm=300000;
    INSERT INTO drill_geometry(id,diameter_mm) VALUES (142,300000);
    INSERT INTO object_node(id,object_id,parent_node_id) VALUES (5,142,1);`);
  assert.throws(() => prepareCopperInput(db, "22"), /多个钻孔/);
});

test("an explicit plated pin slot survives on a layer without a copper flash", async t => {
  const db = board(t);
  db.exec(`INSERT INTO padstack_def(id,definition_key,hole_rotation_deg) VALUES (100,'native',60);
    INSERT INTO symbol_pin_def(id,padstack_def_id,rotation_deg) VALUES (110,100,30);
    INSERT INTO component_pin(id,symbol_pin_def_id,net_id,abs_x_mm,abs_y_mm,layer_from_id,layer_to_id)
      VALUES (120,110,1,5000000,5000000,0,2);
    INSERT INTO object_node(id,object_id,parent_node_id) VALUES (1,100,0),(2,131,1),(3,141,1);
    INSERT INTO pad_geometry(id,layer_id,pad_use_type,shape_class,width_mm,height_mm,rotation_deg,offset_x_mm)
      VALUES (131,0,1,'rect',1000000,450000,15,300000);
    INSERT INTO drill_geometry(id,diameter_mm,slot_width_mm,slot_height_mm,shape_name)
      VALUES (141,250000,1200000,250000,'rect');`);
  const inner = prepareCopperInput(db, "22");
  assert.equal(inner.padAnchors.length + inner.padObstacles.length, 0);
  assert.deepEqual(inner.drillObstacles.map(({ id, drill }) => [id, drill.x, drill.y, drill.shape, drill.angle]),
    [["120", 5000000, 5000000, "rect", -90]], "drill follows the pin and hole angles, not its offset copper flash");
  await ClipperRuntime.load();
  const { curves } = new CopperFillSvc().preview(db, "22");
  const math = new CurveMath();
  assert.ok(!math.contains(curves, { x: 5000000, y: 5500000 }));
  assert.ok(math.contains(curves, { x: 5560000, y: 5000000 }));
});
