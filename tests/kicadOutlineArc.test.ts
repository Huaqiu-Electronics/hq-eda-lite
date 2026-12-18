import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { convertKicadPcbToHqpcbx } from "../src/kicad";
import { openHqpcbxText } from "../orm/openHqpcbxProject";
import { CopperBatch } from "../src/service/copper/batch";
import { CopperFillSvc } from "../src/service/copper/fillService";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";
import { CurveMath } from "../src/geometry/curveMath";
import { CurveHits } from "../src/geometry/curveHits";

test("049 近切共端点精确求交，穿过圆弧时保留第二个交点", () => {
  const hits = new CurveHits();
  const p = { x: 96989570, y: -150792110 };
  const edge = { a: { x: 100249978, y: -154052518 }, b: p,
    center: { x: 100249978, y: p.y }, radius: 3260408, clockwise: true };
  const q = { x: 96994500, y: -57110597 };
  assert.deepEqual(hits.run(edge, { a: p, b: q }), [p]);
  assert.deepEqual(hits.run({ a: q, b: p }, edge), [p]);
  // 向右下穿过四分之一圆，除共同端点外还要识别弧内交点。
  const crossings = hits.run(edge, { a: p, b: { x: p.x + 2000000, y: p.y - 4000000 } });
  assert.equal(crossings.length, 2);
  assert.ok(crossings[1].x > p.x && crossings[1].y < p.y);
});

/** 通过文件回读真实板框，避免只验证独立的 Gerber 描边。 */
async function verifyOutline(t: TestContext, edges: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lite-outline-arc-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const kicadPath = path.join(dir, "a.kicad_pcb"), hqpcbxPath = path.join(dir, "a.hqpcbx");
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
    (setup (min_copper_edge_clearance 0.2)) (net 1 "GND")
    ${edges}
    (zone (net 1) (layer "F.Cu") (min_thickness 0.1)
      (polygon (pts (xy 0 0) (xy 20 0) (xy 20 20) (xy 0 20)))))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const opened = openHqpcbxText(fs.readFileSync(hqpcbxPath, "utf8"));
  assert.ok(opened.ok && opened.database, opened.detail);
  const db = opened.database;
  t.after(() => db.close());
  await ClipperRuntime.load();
  const zone = new CopperBatch().list(db)[0];
  const result = new CopperFillSvc().preview(db, zone.id);
  const math = new CurveMath();
  return {
    arcs: db.prepare("SELECT * FROM area_figure_segment WHERE segment_type=2").all(),
    box: db.prepare("SELECT width_mm,height_mm FROM area_figure WHERE figure_name='BoardOutline'").get()!,
    // KiCad 图纸向下为正，Lite 的几何查询向上为正。
    copper: (x: number, y: number) => math.contains(result.curves, { x: x * 1e6, y: -y * 1e6 }),
  };
}

const line = (a: string, b: string) => `(gr_line (start ${a}) (end ${b}) (layer "Edge.Cuts"))`;
const arc = (a: string, m: string, b: string) =>
  `(gr_arc (start ${a}) (mid ${m}) (end ${b}) (layer "Edge.Cuts"))`;

test("U 形槽底保留半圆，铜与圆弧之间留足板边间距", async t => {
  const pts = ["8 5", "8 0", "0 0", "0 20", "20 20", "20 0", "12 0", "12 5"];
  const result = await verifyOutline(t, pts.slice(1).map((v, i) => line(v, pts[i])).join(" ")
    + arc("12 5", "10 7", "8 5"));
  assert.equal(result.arcs.length, 1);
  assert.equal(result.arcs[0].radius, 2000000n);
  // 位于原弦与槽底之间的点以及 0.2 mm 避让带中都不能有铜。
  assert.equal(result.copper(10, 6), false);
  assert.equal(result.copper(10, 7.15), false);
  assert.equal(result.copper(10, 7.25), true);
  assert.equal(result.copper(12, 6.5), true);
});

test("反向闭合的两段半圆构成整圆板框，包围框覆盖两侧极值", async t => {
  // 同向端点要求其中一弧反向；两个端点本身的包围框高度为零。
  const r = await verifyOutline(t, arc("4 10", "10 4", "16 10") + arc("4 10", "10 16", "16 10"));
  assert.equal(r.arcs.length, 2);
  assert.equal(r.box.height_mm, 12000000n);
  assert.equal(r.box.width_mm, 12000000n);
  assert.ok(r.copper(10, 5) && r.copper(10, 15));
});

test("010 板框圆角的中点取整后，圆弧仍与两侧直线相切", async t => {
  // 平移真实板框坐标，保留中点的纳米级取整误差。
  const pts = ["9.389901 3.285", "9.389901 15", "2 15", "2 2.784901", "8.889802 2.784901"];
  const r = await verifyOutline(t, pts.slice(1).map((v, i) => line(pts[i], v)).join(" ")
    + arc(pts[4], "9.243425 2.931377", pts[0]));
  assert.equal(r.arcs[0].cx, 8889802n);
  assert.equal(r.arcs[0].cy, -3285000n);
  assert.equal(r.arcs[0].radius, 500099n);
  assert.ok(r.copper(9, 3.2));
});

test("直径与单弧组成的半圆板框可重铺", async t => {
  const r = await verifyOutline(t, line("4 10", "16 10") + arc("16 10", "10 16", "4 10"));
  assert.equal(r.arcs.length, 1);
  assert.equal(r.box.height_mm, 6000000n);
  assert.equal(r.copper(10, 11), true);
  assert.equal(r.copper(10, 9), false);
});

