import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { convertKicadPcbToHqpcbx } from "../src/kicad";
import { loadProject, type ProjectTables } from "../orm";
import { projectToSceneGzip } from "../src/scene/fromProject";
import { projectToGerberFiles } from "../src/export/toGerbv";
import { resolveKicadPlotFont } from "../src/export/cjkFont";
import { convertKicadForGerber } from "../src/kicad/convert";
import { decodeFillRings } from "../src/kicad/fillRings";
import { DatabaseSync } from "node:sqlite";
import { SqliteBoard } from "../src/board/sqliteBoard";

const SAMPLE = path.resolve(
  __dirname,
  "../../Samples/Boards/src/01_tracks_vias.kicad_pcb",
);

test("multiple KiCad fill islands share one ACTUAL per copper layer and reopen in SQLite", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-kicad-islands-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "islands.kicad_pcb"), hqpcbxPath = path.join(tmp, "islands.hqpcbx");
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup) (net 0 "")
    (zone (net 0) (net_name "") (layers "F&B.Cu")
      (polygon (pts (xy 0 0) (xy 20 0) (xy 20 20) (xy 0 20)))
      (polygon (pts (xy 12 12) (xy 12 14) (xy 14 14) (xy 14 12)))
      (polygon (pts (xy 17 17)))
      (filled_areas_thickness no)
      (filled_polygon (layer "F.Cu") (pts (xy 3 3) (xy 1 3) (xy 1 1) (xy 3 1)
        (xy 3 3) (xy 5 3) (xy 5 5) (xy 3 5)))
      (filled_polygon (layer "F.Cu") (pts (xy 5 5) (xy 8 5) (xy 8 8) (xy 5 8)))
      (filled_polygon (layer "B.Cu") (pts (xy 2 2) (xy 4 2) (xy 4 4) (xy 2 4))))
    (zone (net 0) (net_name "") (layer "F.Cu")
      (polygon (pts (xy 30 30) (xy 40 30) (xy 40 40) (xy 30 40)))))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const project = loadProject(hqpcbxPath), geometries = project.rows("copper_pour_geometry");
  assert.equal(geometries.filter(r => r.geom_role === "BASE").length, 3);
  const actuals = geometries.filter(r => r.geom_role === "ACTUAL");
  assert.equal(actuals.length, 2);
  assert.equal(new Set(actuals.map(r => r.pour_id)).size, 2);
  assert.deepEqual(actuals.map(g => project.rows("copper_pour_region")
    .filter(r => r.geometry_id === g.id).map(r => Number(r.seq_no))).sort((a, b) => b.length - a.length), [[0, 1], [0]]);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  new SqliteBoard(db, fs.readFileSync(hqpcbxPath, "utf8"));
  assert.equal(db.prepare("SELECT count(*) AS n FROM copper_pour_geometry WHERE geom_role='ACTUAL'").get()!.n, 2);
  // 每层 BASE 保存真实的孔轮廓；单点 polygon 面积为零，不产生孔。
  const holes = db.prepare(`SELECT g.pour_id, count(*) AS n FROM copper_pour_contour c
    JOIN copper_pour_region r ON r.id = c.region_id
    JOIN copper_pour_geometry g ON g.id = r.geometry_id
    WHERE g.geom_role='BASE' AND c.contour_type=2 GROUP BY g.pour_id`).all();
  assert.deepEqual(holes.map(row => row.n), [1, 1]);
  // 第一条源缓存由同一点连接两瓣，回到起点后仍应保留另一瓣及独立铜岛。
  const segments = db.prepare(`SELECT count(*) AS n FROM copper_pour_segment s
    JOIN copper_pour_contour c ON c.id = s.contour_id
    JOIN copper_pour_region r ON r.id = c.region_id
    JOIN copper_pour_geometry g ON g.id = r.geometry_id
    WHERE g.geom_role='ACTUAL'`).get()!.n;
  assert.equal(segments, 16);
});

test("KiCad assigns unnamed fill islands once in layer stack order", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-kicad-first-layer-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "stack.kicad_pcb");
  const hqpcbxPath = path.join(tmp, "stack.hqpcbx");
  // First layer is In1, despite B.Cu being listed first. Explicit B.Cu still owns its island.
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (1 "In1.Cu" power) (2 "In2.Cu" power) (31 "B.Cu" signal))
    (setup) (net 0 "")
    (zone (net 0) (layers "B.Cu" "In2.Cu" "In1.Cu") (filled_areas_thickness no)
      (polygon (pts (xy 0 0) (xy 18 0) (xy 18 18) (xy 0 18)))
      (filled_polygon (pts (xy 1 1) (xy 4 1) (xy 4 4) (xy 1 4)))
      (filled_polygon (pts (xy 5 5) (xy 8 5) (xy 8 8) (xy 5 8)))
      (filled_polygon (layer "B.Cu") (pts (xy 9 9) (xy 12 9) (xy 12 12) (xy 9 12))))
    (zone (net 0) (layers "*.Mask") (filled_areas_thickness no)
      (polygon (pts (xy 0 0) (xy 8 0) (xy 8 8) (xy 0 8)))
      (filled_polygon (pts (xy 1 1) (xy 2 1) (xy 2 2) (xy 1 2)))))`);
  convertKicadForGerber({ kicadPath, hqpcbxPath });
  const project = loadProject(hqpcbxPath);
  const pours = project.rows("copper_pour");
  assert.equal(pours.length, 3);
  assert.ok(pours.every(pour => !pour.raw_geom_json && !pour.fill_options_json));
  const actuals = project.rows("copper_pour_geometry").filter(row => row.geom_role === "ACTUAL");
  const regions = project.rows("copper_pour_region");
  const counts = actuals.map(actual => [
    Number(pours.find(pour => pour.id === actual.pour_id)!.layer_id),
    regions.filter(region => region.geometry_id === actual.id).length,
  ]);
  assert.deepEqual(counts.sort((a, b) => a[0] - b[0]), [[1, 2], [3, 1]]);
  // The mask wildcard has the same first-layer semantics as the copper stack.
  const masks = project.rows("area_figure").filter(row => row.figure_name === "kicad_mask_zone");
  assert.deepEqual(masks.map(mask => mask.usage_raw), ["F.Mask"]);
  // Changing the source connection policy cannot change already materialized islands or thermal gaps.
  const original = fs.readFileSync(kicadPath, "utf8");
  const copper = (doc: ProjectTables) => projectToGerberFiles(doc).files
    .filter(file => file.name.startsWith("Copper")).map(file => [file.name, file.data.toString()]);
  const expected = copper(project);
  assert.equal(expected.length, 2);
  for (const connection of ["yes", "no", "thru_hole_only"]) {
    const settings = `(connect_pads ${connection} (clearance 0.3))
      (fill yes (mode hatch) (thermal_gap 0.5) (thermal_bridge_width 0.2) (island_removal_mode 2)
        (island_area_min 12))`;
    fs.writeFileSync(kicadPath, original.replace("(filled_areas_thickness no)", settings + " (filled_areas_thickness no)"));
    convertKicadForGerber({ kicadPath, hqpcbxPath, overwrite: true });
    const reloaded = loadProject(hqpcbxPath);
    assert.ok(reloaded.rows("copper_pour").every(row => !row.raw_geom_json && !row.fill_options_json));
    assert.deepEqual(copper(reloaded), expected);
  }
});

test("KiCad applies legacy stroked fill only before format 20250210", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-kicad-stroked-fill-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cases = [
    { version: 20250209, flag: "", minX: 4500000 },
    { version: 20250209, flag: "(filled_areas_thickness no)", minX: 5000000 },
    { version: 20250210, flag: "(filled_areas_thickness yes)", minX: 5000000 },
  ];
  for (const { version, flag, minX } of cases) {
    const kicadPath = path.join(tmp, "legacy.kicad_pcb");
    const hqpcbxPath = path.join(tmp, "legacy.hqpcbx");
    fs.writeFileSync(kicadPath, `(kicad_pcb (version ${version}) (generator pcbnew)
      (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (setup) (net 0 "")
      (zone (net 0) (layer "F.Cu") (min_thickness 1) ${flag}
        (polygon (pts (xy 0 0) (xy 20 0) (xy 20 20) (xy 0 20)))
        (filled_polygon (layer "F.Cu") (pts (xy 5 5) (xy 10 5) (xy 10 10) (xy 5 10)))))`);
    convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath, overwrite: true });
    const project = loadProject(hqpcbxPath);
    const fill = project.rows("copper_pour_geometry").find(row => row.geom_role === "ACTUAL");
    assert.ok(fill);
    const region = project.rows("copper_pour_region").find(row => row.geometry_id === fill.id);
    assert.ok(region);
    const contour = project.rows("copper_pour_contour").find(row => row.region_id === region.id);
    assert.ok(contour);
    // 旧格式在 1 mm 最小厚度下外扩 0.5 mm，新格式直接写成品轮廓。
    const segments = project.rows("copper_pour_segment").filter(row => row.contour_id === contour.id);
    assert.equal(Math.min(...segments.map(row => Number(row.x1))), minX, `${version} ${flag}`);
  }
});

test("six-layer import writes clearance matrices for every conductor layer", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-six-layer-rules-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "six.kicad_pcb");
  const hqpcbxPath = path.join(tmp, "six.hqpcbx");
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (1 "In1.Cu" signal) (2 "In2.Cu" signal)
      (3 "In3.Cu" signal) (4 "In4.Cu" signal) (31 "B.Cu" signal))
    (setup) (net 0 "") (net 1 "GND"))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const rows = loadProject(hqpcbxPath).rows("designrule_space")
    .filter(r => r.rulename === "RF-0.2");
  for (let layer = 0; layer < 6; layer++) {
    const matrix = rows.filter(r => Number(r.layer) === layer);
    assert.equal(matrix.length, 45, `layer ${layer} must have its complete conductor matrix`);
    assert.ok(matrix.some(r => r.object1 === "1" && r.object2 === "2" && Number(r.space) === 0.2));
  }
});

test("import kicad_pcb to hqpcbx and build scene", () => {
  assert.ok(fs.existsSync(SAMPLE), "sample kicad_pcb missing: " + SAMPLE);
  const out = path.join(os.tmpdir(), "lite_kicad_import_01.hqpcbx");
  const stats = convertKicadPcbToHqpcbx({
    kicadPath: SAMPLE,
    hqpcbxPath: out,
    overwrite: true,
  });
  assert.ok(stats.trackSegs >= 1);
  assert.ok(stats.viaWritten >= 1);
  assert.ok(stats.outlineWritten >= 1);
  const proj = loadProject(out);
  assert.ok(proj.rows("trace_segment").length >= 1);
  assert.ok(proj.rows("via").length >= 1);
  const gz = projectToSceneGzip(proj);
  assert.ok(gz.length > 100);
});

test("Gerber plots layer-specific zone caches and original Edge.Cuts strokes", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-kicad-zone-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "zones.kicad_pcb");
  const hqpcbxPath = path.join(tmp, "zones.hqpcbx");
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (1 "In1.Cu" signal) (2 "In2.Cu" signal)
      (31 "B.Cu" signal) (39 "F.Mask" user) (44 "Edge.Cuts" user))
    (setup (pad_to_paste_clearance_ratio -0.1))
    (gr_rect (start 0 0) (end 30 30) (stroke (width 0.075) (type default))
      (fill none) (layer "Edge.Cuts"))
    (gr_text_box "BOX" (start 1 20) (end 10 25) (margins 1 1 1 1)
      (layer "F.Cu") (effects (font (size 1 1) (thickness 0.15)) (justify left top))
      (border yes) (stroke (width 0.2) (type solid)))
    (footprint "Stencil" (layer "B.Cu") (at 4 4)
      (property "Reference" "U1" (at 0 0) (layer "B.Fab"))
      (pad "" smd rect (at 0 0) (size 1 1) (layers "B.Paste")))
    (footprint "WireSlot" (layer "F.Cu") (at 16 16)
      (property "Reference" "H1" (at 0 0) (layer "F.Fab"))
      (pad "" np_thru_hole rect (at 0 0) (size 2 4) (drill oval 2 4) (layers "F&B.Cu")))
    (footprint "LegendPad" (layer "F.Cu") (at 20 20)
      (property "Reference" "H2" (at 0 0) (layer "F.Fab"))
      (pad "" smd circle (at 0 0) (size 1 1) (layers "*.SilkS")))
    (footprint "PairedBottom" (layer "B.Cu") (at 24 24)
      (property "Reference" "J1" (at 0 0) (layer "B.Fab"))
      (pad "1" smd rect (at 0 0) (size 1 2) (layers "B.Cu" "B.Mask"))
      (pad "2" smd rect (at 0 0) (size 1 2) (layers "F.Cu" "F.Mask")))
    (zone (net 0) (net_name "") (layers "F&B.Cu")
      (polygon (pts (xy 1 1) (xy 10 1) (xy 10 10) (xy 1 10)))
      (filled_polygon (layer "F.Cu") (pts (xy 2 2) (xy 8 2) (xy 8 8) (xy 2 8)))
      (filled_polygon (layer "B.Cu") (pts (xy 3 3) (xy 7 3) (xy 7 7) (xy 3 7))))
    (zone (net 0) (net_name "") (layers "*.Mask")
      (polygon (pts (xy 1 1) (xy 10 1) (xy 10 10) (xy 1 10)))
      (filled_polygon (layer "F.Mask") (pts (xy 2 2) (xy 8 2) (xy 8 8) (xy 2 8))))
    (zone (net 0) (net_name "") (layer "In1.Cu")
      (polygon (pts (xy 10 10) (xy 11 10) (xy 11 11) (xy 10 11)))))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const project = loadProject(hqpcbxPath);
  const files = new Map(projectToGerberFiles(project).files.map((f) => [f.name, f.data.toString()]));
  assert.deepEqual(project.rows("copper_pour").map((r) => Number(r.layer_id)).sort(), [0, 1, 3]);
  assert.equal(project.rows("graphic_label").filter((r) => r.text === "BOX").length, 1);
  assert.equal(project.rows("graphic_path").filter((r) => r.layer_id === "0").length, 4);
  // 纯锡膏焊盘无铜，KiCad GetSolderPasteMargin clearance=0，开窗保持 1 mm。
  assert.ok(project.rows("pad_geometry").some(
    (r) => r.layer_id === "1003" && r.width_mm === "1000000" && r.height_mm === "1000000",
  ));
  assert.match(files.get("CopperTop.GTL") ?? "", /G36\*/);
  assert.match(files.get("CopperBottom.GBL") ?? "", /G36\*/);
  assert.equal((files.get("CopperTop.GTL") ?? "").match(/D03\*/g)?.length, 2);
  assert.equal((files.get("CopperBottom.GBL") ?? "").match(/D03\*/g)?.length, 2);
  assert.match(files.get("CopperTop.GTL") ?? "", /D03\*/);
  assert.match(files.get("CopperBottom.GBL") ?? "", /D03\*/);
  assert.doesNotMatch(files.get("CopperConductor2.G1") ?? "", /D03\*/);
  assert.doesNotMatch(files.get("CopperConductor3.G2") ?? "", /D03\*/);
  assert.doesNotMatch(files.get("CopperConductor2.G1") ?? "", /G36\*/);
  assert.match(files.get("Soldermask_Top.GBR") ?? "", /G36\*/);
  assert.doesNotMatch(files.get("Soldermask_Bottom.GBR") ?? "", /G36\*/);
  assert.match(files.get("Pastemask_Bottom.GBR") ?? "", /D03\*/);
  assert.doesNotMatch(files.get("Pastemask_Top.GBR") ?? "", /D03\*/);
  assert.match(files.get("SilkTop.GTO") ?? "", /D03\*/);
  assert.match(files.get("SilkBottom.GBO") ?? "", /D03\*/);
  const outline = files.get("BoardOutline.GKO") ?? "";
  assert.match(outline, /%ADD\d+C,0\.0750*\*%/);
  assert.doesNotMatch(outline, /G36\*/);
});

test("legacy circle pads flash KiCad size.x even when size y differs", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-kicad-circle-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "circle.kicad_pcb");
  const hqpcbxPath = path.join(tmp, "circle.hqpcbx");
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user))
    (setup) (net 0 "")
    (footprint "D" (layer "F.Cu") (at 10 10)
      (pad "1" thru_hole circle (at 0 0) (size 3.5 2.5) (drill 1.6) (layers "*.Cu" "*.Mask"))))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const project = loadProject(hqpcbxPath);
  const copper = project.rows("pad_geometry").find((r) => r.layer_scope === "Begin");
  assert.equal(copper?.shape_class, "circle");
  assert.equal(copper?.width_mm, "3500000");
  assert.equal(copper?.height_mm, "3500000");
  const gerber = new Map(projectToGerberFiles(project).files.map((f) => [f.name, f.data.toString()]));
  assert.match(gerber.get("CopperTop.GTL") ?? "", /%ADD\d+C,3\.5/);
  assert.doesNotMatch(gerber.get("CopperTop.GTL") ?? "", /G36\*/);
});

test("knockout text with render_cache plots hull minus glyphs", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-kicad-knockout-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "knockout.kicad_pcb");
  const hqpcbxPath = path.join(tmp, "knockout.hqpcbx");
  // 文本框没有经过 PCB_TEXT 的 SetVisible/SetTextAngle，匹配的轮廓可用于阴文。
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user))
    (setup) (net 0 "")
    (gr_text_box "I" (start 3 3) (end 7 7) (layer "F.SilkS" knockout) (border no)
      (effects (font (face "Verdana") (size 1 1) (thickness 0.15)))
      (render_cache "I" 0
        (polygon (pts (xy 4.8 4.6) (xy 5.2 4.6) (xy 5.2 5.4) (xy 4.8 5.4))))))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const project = loadProject(hqpcbxPath);
  const silk = project.rows("area_figure").filter((r) => r.usage_raw === "F.SilkS");
  assert.equal(silk.length, 1);
  assert.equal(silk[0].figure_name, "kicad_filled_poly");
  // 阴文字孔通过往返割线并入同一轮廓。解码正式段表，核对字孔及其源坐标。
  const contours = project.rows("area_figure_contour").filter(r => r.area_figure_id === silk[0].id);
  assert.equal(contours.length, 1);
  const ring = project.rows("area_figure_segment").filter(r => r.contour_id === contours[0].id)
    .sort((a, b) => Number(a.seq_no) - Number(b.seq_no))
    .map(r => ({ xMm: Number(r.x1) / 1e6, yMm: Number(r.y1) / 1e6 }));
  const islands = decodeFillRings(ring);
  assert.equal(islands?.length, 1);
  assert.equal(islands[0].holes.length, 1);
  const hole = islands[0].holes[0];
  assert.deepEqual([...new Set(hole.map(p => p.xMm))].sort(), [4.8, 5.2]);
  assert.deepEqual([...new Set(hole.map(p => p.yMm))].sort(), [-4.6, -5.4]);
  const gerber = new Map(projectToGerberFiles(project).files.map((f) => [f.name, f.data.toString()]));
  assert.match(gerber.get("SilkTop.GTO") ?? "", /G36\*/);
});

test("board gr_text ignores file render_cache after KiCad SetVisible clears it", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-kicad-gr-text-cache-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "gr-text-cache.kicad_pcb");
  const hqpcbxPath = path.join(tmp, "gr-text-cache.hqpcbx");
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20241229) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user))
    (setup)
    (gr_text "F" (at 10 10 0) (layer "F.SilkS")
      (effects (font (face "Times New Roman") (size 5.5 5.5) (thickness 1) (bold yes)))
      (render_cache "F" 0
        (polygon (pts (xy 1.0 1.0) (xy 1.4 1.0) (xy 1.4 3.0) (xy 1.0 3.0))))))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const project = loadProject(hqpcbxPath);
  const cacheFigs = project.rows("area_figure").filter((r) => r.figure_name === "kicad_text_render_cache");
  assert.equal(cacheFigs.length, 0);
  const labels = project.rows("graphic_label");
  assert.equal(labels.length, 1);
  const gerber = new Map(projectToGerberFiles(project).files.map((f) => [f.name, f.data.toString()]));
  const silk = gerber.get("SilkTop.GTO") ?? "";
  assert.match(silk, /G36\*/);
  assert.doesNotMatch(silk, /X1000000Y-1000000/);
});

test("a KiCad mask zone hole stays local to the zone", () => {
  const ring = (id: string, lo: number, hi: number) => {
    const points = [[lo, lo], [hi, lo], [hi, hi], [lo, hi], [lo, lo]];
    return points.slice(0, -1).map(([x, y], i) => ({
      contour_id: id, seq_no: String(i), segment_type: "1",
      x1: String(x * 1e6), y1: String(y * 1e6),
      x2: String(points[i + 1][0] * 1e6), y2: String(points[i + 1][1] * 1e6),
    }));
  };
  const tables: Record<string, Record<string, string>[]> = {
    layer: [{ layer_id: "1000", logical_layer_name: "Soldermask Top", layer_group: "mask" }],
    area_figure: [{
      id: "1", layer_id: "1000", figure_type: "0", geometry_type: "4",
      is_filled: "1", figure_name: "kicad_mask_zone", usage_raw: "F.Mask",
    }],
    area_figure_contour: [
      { id: "2", area_figure_id: "1", contour_type: "1", seq_no: "0" },
      { id: "3", area_figure_id: "1", contour_type: "2", seq_no: "1" },
    ],
    area_figure_segment: [...ring("2", 0, 10), ...ring("3", 3, 7)],
  };
  const project: ProjectTables = {
    path: "", kind: "hqpcbx", rows: (name) => tables[name] || [],
    tableNames: () => Object.keys(tables), stepBlob: () => null,
  };
  const mask = projectToGerberFiles(project).files.find((f) => f.name === "Soldermask_Top.GBR");
  assert.ok(mask);
  assert.match(mask.data.toString(), /G36\*/);
  assert.doesNotMatch(mask.data.toString(), /%LPC\*%/);
});

test("hidden KiCad QR barcode still plots filled silk modules", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-kicad-barcode-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "barcode.kicad_pcb");
  const hqpcbxPath = path.join(tmp, "barcode.hqpcbx");
  // Pcbnew PlotBarCode 不看 hide；hide 只关 HRT。0162 金标 F.Silk 有 QR G36。
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20260206) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user))
    (setup) (net 0 "")
    (barcode (at 10 10 0) (layer "F.SilkS") (size 8 8)
      (text "HQPCB") (text_height 1) (type qr) (ecc_level M) (hide yes)))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const project = loadProject(hqpcbxPath);
  const silk = project.rows("area_figure").filter((r) => r.usage_raw === "F.SilkS");
  assert.ok(silk.length >= 10);
  const gerber = new Map(projectToGerberFiles(project).files.map((f) => [f.name, f.data.toString()]));
  const gto = gerber.get("SilkTop.GTO") ?? "";
  assert.match(gto, /G36\*/);
  assert.ok((gto.match(/G36\*/g) || []).length >= 10);
});

test("KiCad trapezoid rect_delta plots Outline4P corners, zero delta stays rect", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-kicad-trap-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "trap.kicad_pcb");
  const hqpcbxPath = path.join(tmp, "trap.hqpcbx");
  // 0164：size 3.50012×1.99898、rect_delta 0.39878 0 → 金标 Outline4P。
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20160815) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (35 "F.Paste" user) (39 "F.Mask" user))
    (setup (pad_to_mask_clearance 0)) (net 0 "")
    (footprint "trap" (layer "F.Cu") (at 10 10)
      (pad "1" smd trapezoid (at 0 0) (size 3.50012 1.99898) (rect_delta 0.39878 0)
        (layers "F.Cu" "F.Paste" "F.Mask"))
      (pad "2" smd trapezoid (at 6 0) (size 1.2 0.8) (rect_delta 0 0)
        (layers "F.Cu" "F.Paste" "F.Mask"))))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const project = loadProject(hqpcbxPath);
  const copper = projectToGerberFiles(project).files.find((f) => f.name === "CopperTop.GTL");
  assert.ok(copper);
  const gtl = copper.data.toString();
  assert.match(gtl, /FreePoly|Outline4P|G36\*/);
  assert.match(gtl, /%ADD\d+R,1\.200000X0\.800000\*%/);
  const contours = project.rows("pad_geometry_contour_segment");
  assert.ok(contours.length >= 4);
});

test("KiCad bottom non-ortho oval keeps HorizOval endpoint signs", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-kicad-bot-oval-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "oval.kicad_pcb");
  const hqpcbxPath = path.join(tmp, "oval.hqpcbx");
  // 0174 J1：底面 pad 绝对角 150°，size 1.7×2.5。金标端点 (0.2, 0.34641)。
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (34 "B.Paste" user) (38 "B.Mask" user))
    (setup) (net 0 "")
    (footprint "hex" (layer "B.Cu") (at 100 100)
      (pad "1" smd oval (at 3.531949 -13.749846 150) (size 1.7 2.5)
        (layers "B.Cu" "B.Paste" "B.Mask"))))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const project = loadProject(hqpcbxPath);
  const paste = projectToGerberFiles(project).files.find((f) => f.name === "Pastemask_Bottom.GBR");
  assert.ok(paste);
  const gbp = paste.data.toString();
  assert.match(gbp, /HorizOval,1\.700000X-?0\.200000X-?0\.34641/);
  assert.match(gbp, /X0\.200000X0\.34641/);
  assert.doesNotMatch(gbp, /X-0\.200000X0\.34641/);
});

test("KiCad paste roundrect radius follows same-XY Minkowski rule", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-kicad-paste-rr-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const writeBoard = (name: string, setup: string) => {
    const kicadPath = path.join(tmp, `${name}.kicad_pcb`);
    const hqpcbxPath = path.join(tmp, `${name}.hqpcbx`);
    fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
      (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (35 "F.Paste" user) (39 "F.Mask" user))
      (setup ${setup})
      (footprint "R" (layer "F.Cu") (at 5 5)
        (pad "1" smd roundrect (at 0 0) (size 1 1.2) (layers "F.Cu" "F.Paste" "F.Mask")
          (roundrect_rratio 0.25))))`);
    convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
    return loadProject(hqpcbxPath);
  };
  // 0289/0895：仅 abs clearance，两轴相同 → r = 铜圆角 + margin。
  const absBoard = writeBoard("abs", "(pad_to_paste_clearance -0.05)");
  const absPaste = absBoard.rows("pad_geometry").find((r) => r.layer_scope === "Paste_Top");
  assert.ok(absPaste);
  assert.equal(Number(absPaste.width_mm), 900000);
  assert.equal(Number(absPaste.height_mm), 1100000);
  assert.equal(Number(absPaste.corner_radius_mm), 200000);
  // 0148：ratio 作用在非方焊盘，两轴 margin 不同 → 保持 rratio×锡膏短边。
  const ratioBoard = writeBoard("ratio", "(pad_to_paste_clearance_ratio -0.1)");
  const ratioPaste = ratioBoard.rows("pad_geometry").find((r) => r.layer_scope === "Paste_Top");
  assert.ok(ratioPaste);
  assert.equal(Number(ratioPaste.width_mm), 800000);
  assert.equal(Number(ratioPaste.height_mm), 960000);
  assert.equal(Number(ratioPaste.corner_radius_mm), 200000);
});

test("KiCad legacy font without size uses 1.524 mm", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-kicad-legacy-font-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "legacy-font.kicad_pcb");
  const hqpcbxPath = path.join(tmp, "legacy-font.hqpcbx");
  // 0164 CC2：`(font (thickness 0.3048))` 无 size → KiCad 60 mil。
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20160815) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (36 "B.SilkS" user))
    (setup) (net 0 "")
    (module "c" (layer "B.Cu") (at 10 10)
      (fp_text reference CC2 (at 0 0) (layer "B.SilkS")
        (effects (font (thickness 0.3048)) (justify mirror)))))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const project = loadProject(hqpcbxPath);
  const labels = project.rows("graphic_label");
  const cc2 = labels.find((r) => String(r.text) === "CC2");
  assert.ok(cc2);
  assert.equal(Number(cc2.font_size_mm), 1524000);
  assert.equal(Number(cc2.text_height_mm), 1524000);
});

test("KiCad padstack front_inner_back uses per-layer pad sizes", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-kicad-padstack-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "padstack.kicad_pcb");
  const hqpcbxPath = path.join(tmp, "padstack.hqpcbx");
  // 0365：顶层 Ø1.6，Inner/B.Cu Ø1.8；阻焊跟同侧铜皮。
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (1 "In1.Cu" signal) (31 "B.Cu" signal)
      (35 "F.Mask" user) (34 "B.Mask" user))
    (setup (pad_to_mask_clearance 0))
    (footprint "P" (layer "F.Cu") (at 5 5)
      (pad "1" thru_hole circle (at 0 0) (size 1.6 1.6) (drill 1.2)
        (layers "*.Cu" "*.Mask")
        (padstack (mode front_inner_back)
          (layer "Inner" (shape circle) (size 1.8 1.8))
          (layer "B.Cu" (shape circle) (size 1.8 1.8))))))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const project = loadProject(hqpcbxPath);
  const geoms = project.rows("pad_geometry");
  const begin = geoms.find((r) => r.layer_scope === "Begin");
  const inner = geoms.find((r) => String(r.layer_scope).startsWith("Inner_"));
  const end = geoms.find((r) => r.layer_scope === "End");
  const maskTop = geoms.find((r) => r.layer_scope === "Solder_Top");
  const maskBot = geoms.find((r) => r.layer_scope === "Solder_Bottom");
  assert.ok(begin && inner && end && maskTop && maskBot);
  assert.equal(Number(begin.width_mm), 1600000);
  assert.equal(Number(inner.width_mm), 1800000);
  assert.equal(Number(end.width_mm), 1800000);
  assert.equal(Number(maskTop.width_mm), 1600000);
  assert.equal(Number(maskBot.width_mm), 1800000);
});

test("KiCad padstack custom uses per-layer size and offset", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-kicad-padstack-off-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "padstack-off.kicad_pcb");
  const hqpcbxPath = path.join(tmp, "padstack-off.hqpcbx");
  // 0574：顶层 offset 0.4 / 1.5×0.9；In1/B.Cu offset 0.05 / 0.8×0.8。
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (1 "In1.Cu" signal) (2 "In2.Cu" signal) (31 "B.Cu" signal)
      (35 "F.Mask" user) (34 "B.Mask" user))
    (setup (pad_to_mask_clearance 0))
    (footprint "P" (layer "F.Cu") (at 5 5)
      (pad "1" thru_hole roundrect (at 0 0) (size 1.5 0.9) (drill 0.6 (offset 0.4 0))
        (layers "*.Cu" "*.Mask") (roundrect_rratio 0.15)
        (padstack (mode custom)
          (layer "In1.Cu" (shape roundrect) (size 0.8 0.8) (offset 0.05 0) (roundrect_rratio 0.15))
          (layer "In2.Cu" (shape roundrect) (size 1.905 1.27) (offset 0.4 0) (roundrect_rratio 0.15))
          (layer "B.Cu" (shape roundrect) (size 0.8 0.8) (offset 0.05 0) (roundrect_rratio 0.15))))))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const project = loadProject(hqpcbxPath);
  const geoms = project.rows("pad_geometry");
  const begin = geoms.find((r) => r.layer_scope === "Begin");
  const in1 = geoms.find((r) => r.layer_scope === "Inner_1");
  const in2 = geoms.find((r) => r.layer_scope === "Inner_2");
  const end = geoms.find((r) => r.layer_scope === "End");
  const maskTop = geoms.find((r) => r.layer_scope === "Solder_Top");
  const maskBot = geoms.find((r) => r.layer_scope === "Solder_Bottom");
  assert.ok(begin && in1 && in2 && end && maskTop && maskBot);
  assert.equal(Number(begin.width_mm), 1500000);
  assert.equal(Number(begin.offset_x_mm), 400000);
  assert.equal(Number(in1.width_mm), 800000);
  assert.equal(Number(in1.offset_x_mm), 50000);
  assert.equal(Number(in2.width_mm), 1905000);
  assert.equal(Number(in2.offset_x_mm), 400000);
  assert.equal(Number(end.width_mm), 800000);
  assert.equal(Number(end.offset_x_mm), 50000);
  assert.equal(Number(maskTop.offset_x_mm), 400000);
  assert.equal(Number(maskBot.width_mm), 800000);
  assert.equal(Number(maskBot.offset_x_mm), 50000);
});

test("KiCad chamfer pad paste margin that collapses omits paste geometry", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-kicad-paste-collapse-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "paste-collapse.kicad_pcb");
  const hqpcbxPath = path.join(tmp, "paste-collapse.hqpcbx");
  // 0701 pad 41：chamfer FreePoly 0.9625 + solder_paste_margin -0.75 → 锡膏为空。
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal)
      (35 "F.Mask" user) (34 "B.Mask" user) (37 "F.Paste" user) (36 "B.Paste" user))
    (setup (pad_to_mask_clearance 0))
    (footprint "P" (layer "F.Cu") (at 5 5)
      (pad "41" smd roundrect (at 0 0) (size 0.9625 0.9625)
        (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0)
        (chamfer_ratio 0.4) (chamfer top_left)
        (solder_paste_margin -0.75))))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const project = loadProject(hqpcbxPath);
  const geoms = project.rows("pad_geometry");
  assert.ok(geoms.some((r) => r.layer_scope === "Begin"));
  assert.ok(geoms.some((r) => r.layer_scope === "Solder_Top"));
  assert.equal(geoms.filter((r) => r.layer_scope === "Paste_Top").length, 0);
});

test("KiCad missing outline face rebuilds glyphs instead of file render_cache", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-kicad-missing-face-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "missing-face.kicad_pcb");
  const hqpcbxPath = path.join(tmp, "missing-face.hqpcbx");
  // 0586：Microdigital 本机不存在，KiCad 用 Verdana 重绘，金标不含文件 cache 顶点。
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user))
    (setup)
    (gr_text "1" (at 10 10 0) (layer "F.SilkS")
      (effects (font (face "Microdigital") (size 2.9 2.9) (thickness 0.3) (bold yes)) (justify left bottom))
      (render_cache "1" 0
        (polygon (pts (xy 1.0 1.0) (xy 1.4 1.0) (xy 1.4 3.0) (xy 1.0 3.0))))))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const project = loadProject(hqpcbxPath);
  const cacheFigs = project.rows("area_figure").filter((r) => r.figure_name === "kicad_text_render_cache");
  assert.equal(cacheFigs.length, 0);
  const labels = project.rows("graphic_label");
  assert.equal(labels.length, 1);
  const gerber = new Map(projectToGerberFiles(project).files.map((f) => [f.name, f.data.toString()]));
  const silk = gerber.get("SilkTop.GTO") ?? "";
  assert.match(silk, /G36\*/);
  assert.doesNotMatch(silk, /X1000000Y-1000000/);
});

test("KiCad missing outline face linebreaks text_box with substituted Verdana", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-kicad-ttf-box-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "ttf-box.kicad_pcb");
  const hqpcbxPath = path.join(tmp, "ttf-box.hqpcbx");
  // 0310：Roboto 缺字→Verdana；text_box 须按 outline advance×1.4 折行，不能整段画出板外。
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user))
    (setup)
    (gr_text_box "Welcome to Silkscreen, the open-source ESP32 reading/devkit platform."
      (start 51.2 78.4) (end 95.6 113.06) (margins 1.0025 1.0025 1.0025 1.0025)
      (layer "F.SilkS")
      (effects (font (face "Roboto") (size 0.9 0.9) (thickness 0.15)) (justify top))
      (render_cache "Welcome" 0
        (polygon (pts (xy 1.0 1.0) (xy 1.4 1.0) (xy 1.4 3.0) (xy 1.0 3.0))))))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const labels = loadProject(hqpcbxPath).rows("graphic_label").map((r) => String(r.text || ""));
  assert.ok(labels.includes("platform."));
  assert.ok(!labels.some((s) => s.includes("devkit platform.")));
  const ys = loadProject(hqpcbxPath).rows("graphic_label").map((r) => Number(r.origin_y_mm));
  assert.equal(ys.length, 2);
  assert.ok(Math.abs(Math.abs(ys[1] - ys[0]) - 0.9 * 1.68 * 1e6) < 2);
});

test("KiCad whitespace knockout text is kept like PlotText", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-kicad-ko-space-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "ko-space.kicad_pcb");
  const hqpcbxPath = path.join(tmp, "ko-space.hqpcbx");
  // 0326：纯空格 knockout 金标仍画 hull 方块；PlotText 只跳过空串。
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user))
    (setup)
    (gr_text "       " (at 10 10 90) (layer "F.SilkS" knockout)
      (effects (font (size 1.5 1.5) (thickness 0.3) (bold yes)) (justify left bottom mirror))))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const labels = loadProject(hqpcbxPath).rows("graphic_label");
  assert.equal(labels.length, 1);
  assert.equal(String(labels[0].text), "       ");
  assert.equal(String(labels[0].is_inverted), "1");
});

test("KiCad silk hatch filled_polygon stays one bridged ring not LPC holes", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-kicad-silk-hatch-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "silk-hatch.kicad_pcb");
  const hqpcbxPath = path.join(tmp, "silk-hatch.hqpcbx");
  // 0972：B.SilkS hatch 缓存是自接触割线单环，金标整环 G36，不拆 %LPC*% 孔。
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (36 "B.SilkS" user))
    (setup)
    (gr_line (start 0 0) (end 12 0) (stroke (width 0.15) (type solid)) (layer "B.SilkS"))
    (zone (net 0) (net_name "") (layer "B.SilkS") (hatch edge 0.5)
      (fill yes (mode hatch) (hatch_thickness 0.25) (hatch_gap 1.5))
      (polygon (pts (xy 1 1) (xy 9 1) (xy 9 9) (xy 1 9)))
      (filled_polygon (layer "B.SilkS")
        (pts (xy 1 1) (xy 9 1) (xy 9 9) (xy 1 9) (xy 1 1)
             (xy 3 3) (xy 3 7) (xy 7 7) (xy 7 3) (xy 3 3) (xy 1 1)))))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const project = loadProject(hqpcbxPath);
  const silk = project.rows("area_figure").filter((r) => r.figure_name === "kicad_silk_zone");
  assert.equal(silk.length, 1);
  const contours = project.rows("area_figure_contour")
    .filter((r) => String(r.area_figure_id) === String(silk[0].id));
  assert.equal(contours.length, 1);
  assert.equal(String(contours[0].contour_type), "1");
});

test("KiCad plotvalue false still writes visible silk Value like kicad-cli gold", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-kicad-plotvalue-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "plotvalue.kicad_pcb");
  const hqpcbxPath = path.join(tmp, "plotvalue.hqpcbx");
  // 0513：pcbplotparams.plotvalue false，金标 CLI 仍画 F.SilkS 上 JACK_TRS。
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user))
    (setup (pcbplotparams (plotreference false) (plotvalue false)))
    (footprint "P" (layer "F.Cu") (at 5 5)
      (fp_text reference R1 (at 0 -1.5) (layer "F.SilkS")
        (effects (font (size 1 1) (thickness 0.15))))
      (fp_text value JACK_TRS (at 0 1.5) (layer "F.SilkS")
        (effects (font (size 0.6 0.6) (thickness 0.1))))
      (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu"))))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const labels = loadProject(hqpcbxPath).rows("graphic_label").map((r) => String(r.text || ""));
  assert.ok(labels.includes("R1"));
  assert.ok(labels.includes("JACK_TRS"));
});

test("KiCad 同时请求粗体和斜体时按顺序匹配字体样式", () => {
  const family = "DefinitelyMissingFaceXYZ";
  const expected = execFileSync("fc-match", [
    "-f", "%{file}", family + ":style=Bold:style=Italic",
  ], { encoding: "utf8" });
  const font = resolveKicadPlotFont(family, { bold: true, italic: true });
  assert.equal(font.substituted, true);
  assert.equal(font.file, expected);
});

test("KiCad 等宽字体保留 Fontconfig 选定的文件和字面索引", () => {
  const family = "DejaVu Sans Mono";
  for (const bold of [false, true]) {
    const pattern = family + (bold ? ":style=Bold" : "");
    const [file, index] = execFileSync("fc-match", ["-f", "%{file}\t%{index}", pattern],
      { encoding: "utf8" }).split("\t");
    const result = resolveKicadPlotFont(family, { bold });
    assert.equal(result.file, file);
    assert.equal(result.faceIndex, Number(index));
  }
});

test("KiCad plot font file follows fontconfig, not filename stem", () => {
  // 0719：族名 Arial Rounded MT Bold，文件是 Arial Rounded Bold.ttf；勿落到 Arial Unicode。
  const rounded = resolveKicadPlotFont("Arial Rounded MT Bold");
  assert.equal(rounded.substituted, false);
  assert.match(String(rounded.file || ""), /Arial Rounded Bold\.ttf$/i);
  const missing = resolveKicadPlotFont("DefinitelyMissingFaceXYZ");
  assert.equal(missing.substituted, true);
  assert.match(String(missing.file || ""), /Verdana/i);
  // 0225：Helvetica Black 无 bold 开关，FindFont 仍按粗体替换 Verdana Bold。
  const black = resolveKicadPlotFont("Helvetica Black");
  assert.equal(black.substituted, true);
  assert.match(String(black.file || ""), /Verdana Bold\.ttf$/i);
});

test("KiCad custom pad paste ratio uses margin.x not XY average", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-kicad-custom-paste-x-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "custom-paste-x.kicad_pcb");
  const hqpcbxPath = path.join(tmp, "custom-paste-x.hqpcbx");
  // 0708 pad 1：custom 0.45×0.8、fp ratio −0.05。金标 Inflate(margin.x=−0.0225)。
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal)
      (35 "F.Mask" user) (34 "B.Mask" user) (37 "F.Paste" user) (36 "B.Paste" user))
    (setup (pad_to_mask_clearance 0))
    (footprint "P" (layer "F.Cu") (at 5 5)
      (solder_paste_margin_ratio -0.05)
      (pad "1" smd custom (at 0 0) (size 0.45 0.8)
        (layers "F.Cu" "F.Paste" "F.Mask")
        (options (clearance outline) (anchor rect))
        (primitives))))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const paste = loadProject(hqpcbxPath).rows("pad_geometry")
    .find((r) => r.layer_scope === "Paste_Top");
  assert.ok(paste);
  assert.equal(Number(paste.width_mm), 405000);
  assert.equal(Number(paste.height_mm), 755000);
});

test("KiCad invalidates board and footprint glyphs regardless of installed font or polarity", t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-glyph-key-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "glyphs.kicad_pcb");
  const hqpcbxPath = path.join(tmp, "glyphs.hqpcbx");
  // 缓存故意在原点附近，真实字形应在各自标签的锚点周围。
  const font = (face: string, angle = 0) => `(effects (font (face "${face}") (size 2 2)))
    (render_cache "F" ${angle} (polygon (pts (xy 1 1) (xy 4 1) (xy 4 4) (xy 1 4))))`;
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20241229) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user))
    (setup) (net 0 "")
    (gr_text "F" (at 10 10) (layer "F.SilkS") ${font("Malgun Gothic")})
    (gr_text "F" (at 20 10) (layer "F.SilkS" knockout) ${font("Verdana")})
    (footprint "test" (layer "F.Cu") (at 0 0)
      (fp_text user "F" (at 30 10 0) (layer "F.SilkS") ${font("Verdana")}))
    (gr_text_box "F" (start 35 5) (end 45 15) (layer "F.SilkS") (border no) ${font("Verdana",90)}))`);
  convertKicadForGerber({ kicadPath, hqpcbxPath });
  const doc = loadProject(hqpcbxPath);
  assert.equal(doc.rows("area_figure").length, 0);
  assert.equal(doc.rows("graphic_label").length, 4);
  const silk = projectToGerberFiles(doc).files.find(file => file.name === "SilkTop.GTO")!;
  assert.match(silk.data.toString(), /G36\*/);
  assert.doesNotMatch(silk.data.toString(), /X0*1000000Y-0*1000000D0[12]/);
});

test("KiCad text box and table cell without justify stay center", (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-kicad-box-justify-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const kicadPath = path.join(tmp, "box-justify.kicad_pcb");
  const hqpcbxPath = path.join(tmp, "box-justify.hqpcbx");
  // parseEDA_TEXT 在读 (effects) 时先复位 center/center。0078 铜层表格单元格无 justify。
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user))
    (setup)
    (gr_text_box "CTR" (start 10 20) (end 20 24) (margins 1 1 1 1)
      (layer "F.SilkS") (border no)
      (effects (font (size 1 1) (thickness 0.15))))
    (gr_text_box "TOP" (start 10 30) (end 20 34) (margins 1 1 1 1)
      (layer "F.SilkS") (border no)
      (effects (font (size 1 1) (thickness 0.15)) (justify left top)))
    (table (column_count 1) (layer "F.Cu")
      (border (external yes) (header no) (stroke (width 0.1) (type solid)))
      (separators (rows no) (cols no) (stroke (width 0.1) (type solid)))
      (column_widths 10) (row_heights 4)
      (cells
        (table_cell "CELL" (start 10 40) (end 20 44) (margins 1 1 1 1) (span 1 1)
          (layer "F.Cu")
          (effects (font (size 1 1) (thickness 0.15)))))))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const labels = loadProject(hqpcbxPath).rows("graphic_label");
  const byText = Object.fromEntries(labels.map((r) => [String(r.text), r]));
  assert.equal(byText.CTR.text_align, "center");
  assert.equal(byText.CTR.text_baseline, "middle");
  assert.equal(Number(byText.CTR.origin_x_mm), 15e6);
  assert.equal(Number(byText.CTR.origin_y_mm), -22e6);
  assert.equal(byText.TOP.text_align, "left");
  assert.equal(byText.TOP.text_baseline, "top");
  assert.equal(Number(byText.TOP.origin_x_mm), 11e6);
  assert.equal(Number(byText.TOP.origin_y_mm), -31e6);
  assert.equal(byText.CELL.text_align, "center");
  assert.equal(byText.CELL.text_baseline, "middle");
  assert.equal(Number(byText.CELL.origin_x_mm), 15e6);
  assert.equal(Number(byText.CELL.origin_y_mm), -42e6);
});
