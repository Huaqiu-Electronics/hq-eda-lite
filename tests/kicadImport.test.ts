import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { convertKicadPcbToHqpcbx } from "../src/kicad";
import { loadProject, type ProjectTables } from "../orm";
import { projectToSceneGzip } from "../src/scene/fromProject";
import { projectToGerberFiles } from "../src/export/toGerbv";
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
      (filled_polygon (layer "F.Cu") (pts (xy 1 1) (xy 3 1) (xy 3 3) (xy 1 3)))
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
  fs.writeFileSync(kicadPath, `(kicad_pcb (version 20240108) (generator pcbnew)
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user))
    (setup) (net 0 "")
    (gr_text "I" (at 5 5 0) (layer "F.SilkS" knockout)
      (effects (font (size 1 1) (thickness 0.15)))
      (render_cache "I" 0
        (polygon (pts (xy 4.8 4.6) (xy 5.2 4.6) (xy 5.2 5.4) (xy 4.8 5.4))))))`);
  convertKicadPcbToHqpcbx({ kicadPath, hqpcbxPath });
  const project = loadProject(hqpcbxPath);
  const silk = project.rows("area_figure").filter((r) => r.usage_raw === "F.SilkS");
  assert.equal(silk.length, 1);
  assert.equal(silk[0].figure_name, "kicad_filled_poly");
  const holes = project.rows("area_figure_contour").filter(
    (r) => r.area_figure_id === silk[0].id && r.contour_type === "2",
  );
  assert.equal(holes.length, 1);
  const gerber = new Map(projectToGerberFiles(project).files.map((f) => [f.name, f.data.toString()]));
  assert.match(gerber.get("SilkTop.GTO") ?? "", /G36\*/);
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
