import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { convertKicadPcbToHqpcbx } from "../src/kicad";
import { openHqpcbxText } from "../orm/openHqpcbxProject";
import { CopperBatch } from "../src/service/copper/batch";
import { CopperSource } from "../src/service/copper/source";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";
import { CurveMath } from "../src/geometry/curveMath";
import { readBoardAreas } from "../src/service/copper/areaInput";

function imported(t: TestContext, geometry: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lite-repour-constraints-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const kicadPath = path.join(dir, "board.kicad_pcb");
  const hqpcbxPath = path.join(dir, "board.hqpcbx");
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
    (setup (min_copper_edge_clearance 0.2)) (net 1 "GND")
    ${geometry}
    (zone (net 1) (layers "F.Cu" "B.Cu") (min_thickness 0.1) (filled_areas_thickness no)
      (polygon (pts (xy 0 0) (xy 20 0) (xy 20 20) (xy 0 20)))
      (filled_polygon (layer "F.Cu")
        (pts (xy 1 1) (xy 1 2) (xy 2 2) (xy 2 1)))))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const opened = openHqpcbxText(fs.readFileSync(hqpcbxPath, "utf8"));
  assert.ok(opened.ok && opened.database, opened.detail);
  const db = opened.database;
  t.after(() => db.close());
  return db;
}

const rectangle = '(gr_rect (start 0 0) (end 20 20) (layer "Edge.Cuts") (fill none))';
const polygon = '(polygon (pts (xy 4 4) (xy 8 4) (xy 8 8) (xy 4 8)))';
const math = new CurveMath();

test("封装禁铺区使用板坐标，保留层、用途与孔洞，转换不重建缓存 ACTUAL", async t => {
  const db = imported(t, `${rectangle}
    (footprint "front" (layer "F.Cu") (at 100 200 90)
      (property "Reference" "U1")
      (zone (layers "F.Cu")
        (keepout (tracks allowed) (vias allowed) (pads allowed) (copperpour not_allowed))
        ${polygon}
        (polygon (pts (xy 5 5) (xy 6 5) (xy 6 6) (xy 5 6)))))
    (module "back" (layer "B.Cu") (at 150 250 180)
      (fp_text reference "U2" (at 0 0) (layer "B.SilkS"))
      (zone (layers "B.Cu")
        (keepout (tracks allowed) (vias not_allowed) (copperpour allowed)) ${polygon}))`);
  await ClipperRuntime.load();
  const batch = new CopperBatch(), zones = batch.list(db);
  const source = new CopperSource();
  const front = zones.find(z => Number(z.layer) === 0)!;
  assert.ok(front);
  // 导入缓存保留源环顺序；不能要求它满足原生重铺输出的绕向合同。
  const cached = db.prepare(`SELECT s.x1,s.y1 FROM copper_pour_segment s
    JOIN copper_pour_contour c ON c.id=s.contour_id
    JOIN copper_pour_region r ON r.id=c.region_id
    JOIN copper_pour_geometry g ON g.id=r.geometry_id
    WHERE g.pour_id=? AND g.geom_role='ACTUAL' ORDER BY s.seq_no`).all(front.id);
  assert.deepEqual(cached.map(p => [p.x1, p.y1]).sort(),
    [[1_000_000n, -1_000_000n], [1_000_000n, -2_000_000n],
      [2_000_000n, -1_000_000n], [2_000_000n, -2_000_000n]].sort());
  assert.equal(db.prepare("SELECT COUNT(*) n FROM area_figure WHERE figure_name='Keepout'").get()!.n, 2n);
  const areas = readBoardAreas(db, 0, ["F.Cu", "B.Cu"]);
  assert.equal(areas.keepouts.length, 1);
  assert.equal(areas.keepouts[0].rings.length, 2);
  assert.equal(readBoardAreas(db, 1, ["F.Cu", "B.Cu"]).keepouts.length, 0);
  batch.run(db, zones.map(z => z.id));
  for (const zone of zones) {
    const copper = source.read(db, zone.id, "ACTUAL").curves;
    assert.equal(math.contains(copper, { x: 4.5e6, y: -4.5e6 }), Number(zone.layer) !== 0);
    assert.equal(math.contains(copper, { x: 5.5e6, y: -5.5e6 }), true);
    assert.equal(math.contains(copper, { x: 10e6, y: -10e6 }), true);
  }
});

test("F&B.Cu 禁铺区同时约束顶层和底层重铺", async t => {
  const db = imported(t, `${rectangle}
    (zone (net 0) (net_name "") (layers "F&B.Cu")
      (keepout (tracks allowed) (vias allowed) (pads allowed) (copperpour not_allowed))
      (polygon (pts (xy 9 9) (xy 12 9) (xy 12 12) (xy 9 12)))))`);
  assert.equal(readBoardAreas(db, 0, ["F.Cu", "B.Cu"]).keepouts.length, 1);
  assert.equal(readBoardAreas(db, 1, ["F.Cu", "B.Cu"]).keepouts.length, 1);
});

test("板级和封装 Edge.Cuts 圆写成双弧孔，重铺避让圆孔及板边间距", async t => {
  const db = imported(t, `${rectangle}
    (gr_circle (center 5 5) (end 6 5) (stroke (width 0.6) (type solid)) (layer "Edge.Cuts") (fill none))
    (footprint "hole" (layer "F.Cu") (at 12 10 90)
      (property "Reference" "H1")
      (fp_circle (center 0 0) (end 2 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts") (fill none)))`);
  const holes = db.prepare(`SELECT c.id FROM area_figure_contour c JOIN area_figure f
    ON f.id=c.area_figure_id WHERE f.figure_name='BoardOutline' AND c.contour_type=2`).all();
  assert.equal(holes.length, 2);
  const arcs = db.prepare("SELECT segment_type,radius FROM area_figure_segment WHERE contour_id=?");
  assert.deepEqual(holes.map(h => arcs.all(h.id as bigint).map(a => [a.segment_type, a.radius])),
    [[[2n, 2_000_000n], [2n, 2_000_000n]], [[2n, 1_000_000n], [2n, 1_000_000n]]]);
  await ClipperRuntime.load();
  const batch = new CopperBatch(), zones = batch.list(db);
  batch.run(db, zones.map(z => z.id));
  for (const zone of zones) {
    const copper = new CopperSource().read(db, zone.id, "ACTUAL").curves;
    const has = (x: number, y: number) => math.contains(copper, { x: x * 1e6, y: -y * 1e6 });
    assert.equal(has(5, 5), false);
    assert.equal(has(6.1, 5), false);
    assert.equal(has(6.25, 5), true);
    assert.equal(has(12, 10), false);
    assert.equal(has(14.1, 10), false);
    assert.equal(has(14.25, 10), true);
    assert.equal(has(10, 1), true);
  }
});

test("仅有圆形外框时可重铺圆板，较小的同心圆作为孔", async t => {
  const db = imported(t, `
    (gr_circle (center 10 10) (end 18 10) (layer "Edge.Cuts") (fill none))
    (gr_circle (center 10 10) (end 11 10) (layer "Edge.Cuts") (fill none))`);
  assert.deepEqual(db.prepare("SELECT width_mm,height_mm FROM area_figure WHERE figure_name='BoardOutline'").get(),
    Object.assign(Object.create(null), { width_mm: 16_000_000n, height_mm: 16_000_000n }));
  await ClipperRuntime.load();
  const batch = new CopperBatch(), zones = batch.list(db);
  batch.run(db, zones.map(z => z.id));
  for (const zone of zones) {
    const copper = new CopperSource().read(db, zone.id, "ACTUAL").curves;
    assert.equal(math.contains(copper, { x: 10e6, y: -10e6 }), false);
    assert.equal(math.contains(copper, { x: 15e6, y: -10e6 }), true);
    assert.equal(math.contains(copper, { x: 1e6, y: -1e6 }), false);
  }
});
