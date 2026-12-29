import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { loadProject } from "../orm";
import { convertKicadForGerber } from "../src/kicad/convert";
import { splitCrossedBase } from "../src/kicad/fillRings";
import { convertKicadPcbToHqpcbx } from "../src/kicad";
import { openHqpcbxText } from "../orm/openHqpcbxProject";
import { CopperSource } from "../src/service/copper/source";
import { CopperBatch } from "../src/service/copper/batch";
import { CopperPadShape } from "../src/board/copper/padShape";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";

test("KiCad 铜区在两层独立保留外环和两个孔洞，重铺后孔洞仍在", async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-zone-rings-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "rings.kicad_pcb");
  const hqpcbxPath = path.join(tmp, "rings.hqpcbx");
  // 外环在 x=21 mm 处原路折返至 x=20 mm，尖刺不应改变有效边界。
  // 外环和第二个洞显式闭合，第一个洞省略闭合点。三个环使用相同绕向。
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup) (net 0 "")
    (zone (net 0) (net_name "") (layers "F&B.Cu")
      (polygon (pts (xy 0 0) (xy 21 0) (xy 20 0) (xy 20 20) (xy 0 20) (xy 0 0)))
      (polygon (pts (xy 1 1) (xy 3 1) (xy 3 3) (xy 1 3)))
      (polygon (pts (xy 5 5) (xy 8 5) (xy 8 8) (xy 5 8) (xy 5 5))))
    (zone (net 0) (net_name "") (layer "F.Cu") (keepout (copperpour not_allowed))
      (polygon (pts (xy 30 30) (xy 40 30) (xy 40 40) (xy 30 40)))
      (polygon (pts (xy 32 32) (xy 34 32) (xy 34 34) (xy 32 34)))))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const opened = openHqpcbxText(fs.readFileSync(hqpcbxPath, "utf8"));
  assert.ok(opened.ok && opened.database, opened.detail);
  const db = opened.database;
  t.after(() => db.close());
  // 禁布区使用独立的区域表，同样需要写出一个外环和一个孔洞。
  const roles = db.prepare(`SELECT contour_type FROM area_figure_contour ORDER BY seq_no`).all();
  assert.deepEqual(roles.map(row => Number(row.contour_type)), [1, 2]);
  await ClipperRuntime.load();
  const batch = new CopperBatch();
  const ids = batch.list(db).map(zone => zone.id);
  assert.equal(ids.length, 2);
  // 经真实解码和拓扑检查，确保没有在两个 polygon 之间产生连接线。
  for (const id of ids) {
    const [base] = new CopperSource().read(db, id).curves;
    assert.equal(Math.max(...base.outer.map(edge => edge.a.x)), 20_000_000);
    assert.deepEqual([base.outer, ...base.holes].map(ring => ring.length), [4, 4, 4]);
  }
  batch.run(db, ids);
  // 校验发布后的铜皮，防止仅保留了编辑轮廓而重铺时把孔填满。
  for (const id of ids) {
    const actual = new CopperSource().read(db, id, "ACTUAL").curves;
    assert.equal(actual.length, 1);
    assert.equal(actual[0].holes.length, 2);
  }
});

test("自定义焊盘只合并相邻重合点，保留一个 DBU 的真实边", () => {
  const shape = new CopperPadShape();
  const pad = { shape: "custom", x: 0, y: 0, w: 10, h: 10, angle: 0 };
  const a = { x: 0, y: 0 }, b = { x: 1, y: 0 }, c = { x: 0, y: 10 };
  // 首尾闭合点和连续重复点都不应生成零长障碍边。
  const outline = [a, b, b, c, a];
  assert.equal(shape.build({ ...pad, outline })[0].outer.length, 3);
  assert.equal(outline.length, 5);
  // A→B→A 尖刺不贡献铜面积，移除后仍然保留原三角形。
  assert.equal(shape.build({ ...pad, outline: [a, b, { x: 2, y: 2 }, b, c] })[0].outer.length, 3);
  // 最后一条闭合边与外环到内环的桥反向重合，内孔不能被填实。
  const points = [[0, 0], [100, 0], [100, 100], [0, 100], [0, 0],
    [20, 20], [20, 40], [40, 40], [40, 20], [20, 20]].map(([x, y]) => ({ x, y }));
  const [region] = shape.build({ ...pad, outline: points });
  assert.equal(region.outer.length, 4);
  assert.equal(region.holes[0].length, 4);
  assert.throws(() => shape.build({ ...pad, outline: [a, b, b, a] }), /degenerate/);
});

test("KiCad 零长直线只有被同网同层端帽覆盖时才能合并", t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-zone-traces-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "trace.kicad_pcb");
  const hqpcbxPath = path.join(tmp, "trace.hqpcbx");
  // 对比异网、异层、更宽、独立端点四种必须保留的零长段。
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup) (net 1 "A") (net 2 "B")
    (segment (start 1 1) (end 2 1) (width 0.3) (layer "F.Cu") (net 1))
    (segment (start 1 1) (end 1 1) (width 0.2) (layer "F.Cu") (net 1))
    (segment (start 1 1) (end 1 1) (width 0.2) (layer "F.Cu") (net 2))
    (segment (start 1 1) (end 1 1) (width 0.2) (layer "B.Cu") (net 1))
    (segment (start 1 1) (end 1 1) (width 0.4) (layer "F.Cu") (net 1))
    (segment (start 3 1) (end 3 1) (width 0.2) (layer "F.Cu") (net 1)))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const opened = openHqpcbxText(fs.readFileSync(hqpcbxPath, "utf8"));
  assert.ok(opened.ok && opened.database, opened.detail);
  t.after(() => opened.database!.close());
  assert.equal(opened.database.prepare("SELECT id FROM trace_segment").all().length, 5);
});

test("固定泪滴保留全部铜岛，动态自交铜区拆岛，矩形板框保留开槽", t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-zone-fixed-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "fixed.kicad_pcb");
  const hqpcbxPath = path.join(tmp, "fixed.hqpcbx");
  // 仅凭名称不能认作固定泪滴。小矩形孔的两端错开 2 nm，仍应闭合。
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup) (net 1 "A")
    (gr_rect (start 0 0) (end 40 40) (layer "Edge.Cuts") (fill no))
    (gr_line (start 30 30) (end 31 30) (layer "Edge.Cuts"))
    (gr_line (start 31 30) (end 31 31) (layer "Edge.Cuts"))
    (gr_line (start 31 31) (end 30 31) (layer "Edge.Cuts"))
    (gr_line (start 30 31) (end 30 30.000002) (layer "Edge.Cuts"))
    (zone (net 1) (layer "F.Cu") (attr (teardrop (type padvia)))
      (polygon (pts (xy 1 1) (xy 3 1) (xy 3 3) (xy 1 3)))
      (filled_polygon (layer "F.Cu") (pts (xy 1 1) (xy 2 1) (xy 1 2)))
      (filled_polygon (layer "F.Cu") (pts (xy 3 3) (xy 2 3) (xy 3 2))))
    (zone (net 1) (layer "F.Cu") (name "teardrop")
      (polygon (pts (xy 5 5) (xy 10 10) (xy 5 10) (xy 10 5)))))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const opened = openHqpcbxText(fs.readFileSync(hqpcbxPath, "utf8"));
  assert.ok(opened.ok && opened.database, opened.detail);
  const db = opened.database;
  t.after(() => db.close());
  const fixed = db.prepare("SELECT CAST(id AS TEXT) id FROM copper_pour WHERE is_teardrop=1").get();
  assert.ok(fixed);
  const dynamic = new CopperBatch().list(db);
  assert.equal(dynamic.length, 1);
  // 拆出的两个岛都必须通过原生 BASE 校验，泪滴区域不能消失。
  for (const id of [String(fixed.id), dynamic[0].id])
    assert.equal(new CopperSource().read(db, id).curves.length, 2);
  const roles = db.prepare("SELECT contour_type FROM area_figure_contour ORDER BY seq_no").all();
  assert.deepEqual(roles.map(row => Number(row.contour_type)), [1, 2]);
});

test("自交 BASE 在负坐标保留一格高的三角面，反向遍历结果相同", () => {
  // 两直线交点 (-181/31, -130/31) 向零截断到 (-5, -4)，三角面高 1 DBU。
  const ring = [[-13, -3], [-1, -5], [-6, -5], [-5, 0], [-13, 0]]
    .map(([x, y]) => ({ xMm: x / 1e6, yMm: y / 1e6 }));
  for (const points of [ring, ring.slice().reverse()]) {
    const parts = splitCrossedBase(points)!;
    assert.deepEqual(parts.map(p => p.outer.length).sort(), [3, 4]);
    const triangle = parts.find(p => p.outer.length === 3)!;
    assert.deepEqual(triangle.outer.map(p => [p.xMm * 1e6, p.yMm * 1e6]).sort(),
      [[-5, -4], [-6, -5], [-1, -5]].sort());
  }
  // 接触已有端点不属于真交点，交给非零布尔处理。
  const touch = [[-10, -4], [0, -4], [-5, -5], [-5, -4], [-10, 0]];
  assert.equal(splitCrossedBase(touch.map(([x, y]) => ({ xMm: x / 1e6, yMm: y / 1e6 }))), null);
});

for (const route of ["lite", "v5"]) {
  const cli = process.env.HQPCB_CLI;
  test(`KiCad ${route} 自交曲边只分解 BASE，同一铜区保留独立的 ACTUAL`, {
    skip: route === "v5" && !cli,
  }, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-arc-base-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const kicadPath = path.join(dir, "arc.kicad_pcb"), hqpcbxPath = path.join(dir, "arc.hqpcbx");
    // 圆弧穿过对角线。缓存三角形位于上方面内，不参与 BASE 的非零运算。
    fs.writeFileSync(kicadPath, `(kicad_pcb (version 20241229) (generator pcbnew)
      (layers (0 "F.Cu" signal) (2 "B.Cu" signal)) (setup) (net 0 "") (net 1 "GND")
      (zone (net 1) (net_name "GND") (layer "F.Cu")
        (polygon (pts (xy 0 0) (xy 10 10) (xy 0 10)
          (arc (start 0 10) (mid 2.928932 2.928932) (end 10 0))))
        (filled_polygon (layer "F.Cu") (pts (xy 2 9) (xy 3 9) (xy 3 8)))))`);
    if (route === "lite") convertKicadForGerber({ kicadPath, hqpcbxPath });
    else execFileSync(cli!, ["convert", kicadPath, hqpcbxPath], { timeout: 60000 });
    const board = loadProject(hqpcbxPath);
    assert.equal(board.rows("copper_pour").length, 1);
    const count = (role: string) => {
      const geometry = board.rows("copper_pour_geometry").find(g => g.geom_role === role)!;
      return board.rows("copper_pour_region").filter(r => r.geometry_id === geometry.id).length;
    };
    assert.equal(count("BASE"), 2);
    assert.equal(count("ACTUAL"), 1);
  });
}
