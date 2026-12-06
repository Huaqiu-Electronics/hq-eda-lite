import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { convertAllegroBrdToHqpcbx, loadAllegroBoard } from "../src/allegro";
import { loadProject } from "../orm";

const SAMPLE01 = path.resolve(
  __dirname,
  "../../temp-samples/Allegro_400plus_50/boards/01_ATE-Load-Board/board.brd",
);
const SAMPLE02 = path.resolve(
  __dirname,
  "../../temp-samples/Allegro_400plus_50/boards/02_RF-1-to-16/board.brd",
);
const SAMPLE03 = path.resolve(
  __dirname,
  "../../temp-samples/Allegro_400plus_50/boards/03_OpenCellular-FEMA/board.brd",
);

test("import allegro 01 ATE-Load-Board to hqpcbx", () => {
  assert.ok(fs.existsSync(SAMPLE01), "sample board.brd missing: " + SAMPLE01);
  const scanned = loadAllegroBoard(SAMPLE01);
  assert.equal(scanned.units.unitName(), "mils");
  assert.equal(scanned.units.unitsDiv, 100);
  assert.equal(scanned.copperCount, 12);
  assert.ok(scanned.nets.length >= 900, "nets " + scanned.nets.length);
  assert.ok(scanned.comps.length >= 200, "comps " + scanned.comps.length);
  assert.ok(scanned.segs.length >= 400, "segs " + scanned.segs.length);
  assert.ok(scanned.pads.length >= 1000, "pads " + scanned.pads.length);
  assert.ok(scanned.vias.length >= 500, "vias " + scanned.vias.length);
  const custom = scanned.pads.filter((pad) =>
    pad.layerGeometries.some((layer) => layer.figType === 22 && layer.outline.length >= 3),
  );
  assert.ok(custom.length >= 1, "expected a FreePoly pad");

  const out = path.join(os.tmpdir(), "lite_allegro_import_01.hqpcbx");
  const stats = convertAllegroBrdToHqpcbx({
    brdPath: SAMPLE01,
    hqpcbxPath: out,
    overwrite: true,
  });
  assert.ok(stats.trackSegs >= 400);
  assert.ok(stats.viaWritten >= 500);
  assert.ok(stats.padWritten >= 1000);
  assert.ok(stats.placeWritten >= 200);

  const proj = loadProject(out);
  assert.equal(proj.rows("layer").filter((row) => Number(row.is_conductor)).length, 12);
  assert.ok(proj.rows("constraint_net").length >= 900);
  assert.ok(proj.rows("trace_segment").length >= 400);
  assert.ok(proj.rows("via").length >= 500);
  assert.ok(proj.rows("component_pin").length >= 1000);
  assert.ok(proj.rows("pad_geometry_contour").length >= 1);
});

test("import allegro 02 RF-1-to-16 to hqpcbx", () => {
  assert.ok(fs.existsSync(SAMPLE02), "sample board.brd missing: " + SAMPLE02);
  const scanned = loadAllegroBoard(SAMPLE02);
  assert.equal(scanned.segLayout16, false);
  assert.equal(scanned.units.unitName(), "mils");
  assert.equal(scanned.units.unitsDiv, 1000);
  assert.equal(scanned.copperCount, 2);
  assert.ok(scanned.nets.length >= 250, "nets " + scanned.nets.length);
  assert.ok(scanned.comps.length >= 250, "comps " + scanned.comps.length);
  assert.ok(scanned.pads.length >= 600, "pads " + scanned.pads.length);
  assert.ok(scanned.vias.length >= 1000, "vias " + scanned.vias.length);
  assert.ok(scanned.pours.length >= 200, "pours " + scanned.pours.length);
  assert.ok(scanned.gfx.length >= 30, "overlay gfx " + scanned.gfx.length);
  assert.equal(
    scanned.gfx.filter((g) => g.filled).length,
    15,
    "F7 polarity marks",
  );
  assert.equal(
    scanned.gfx.filter((g) => !g.filled).length,
    17,
    "F4 connector courtyards",
  );

  const out = path.join(os.tmpdir(), "lite_allegro_import_02.hqpcbx");
  const stats = convertAllegroBrdToHqpcbx({
    brdPath: SAMPLE02,
    hqpcbxPath: out,
    overwrite: true,
  });
  assert.ok(stats.pourWritten >= 200, "pourWritten " + stats.pourWritten);
  assert.ok(stats.viaWritten >= 1000, "viaWritten " + stats.viaWritten);
  assert.ok(stats.placeWritten >= 250, "placeWritten " + stats.placeWritten);
  assert.ok(stats.padWritten >= 150 && stats.padWritten < 400, "padWritten " + stats.padWritten);

  const proj = loadProject(out);
  assert.ok(proj.rows("component_pin").length >= 150 && proj.rows("component_pin").length < 400);
  assert.ok(proj.rows("via").length >= 1000);
  assert.equal(
    proj.rows("layer").filter((row) => Number(row.is_conductor)).length,
    2,
  );
  assert.ok(proj.rows("copper_pour").length >= 200);
  const holeContours = proj.rows("copper_pour_contour").filter((row) => Number(row.contour_type) === 2);
  assert.ok(holeContours.length >= 1, "expected ETCH VOID hole contour");
  const segs = proj.rows("copper_pour_segment");
  const holeSegN = segs.filter((s) =>
    holeContours.some((c) => String(c.id) === String(s.contour_id)),
  ).length;
  assert.ok(holeSegN >= 800, "RF clearance hole segs " + holeSegN);
  assert.equal(
    proj.rows("graphic_path").filter((r) => Number(r.layer_id) === 1004).length,
    17,
  );
  assert.equal(
    proj
      .rows("symbol_pin_def")
      .filter((r) => String(r.raw_pin_obj || "").includes('"allegroSolderPad":true')).length,
    81,
  );
});

test("import allegro 03 OpenCellular-FEMA Native16 pours", () => {
  assert.ok(fs.existsSync(SAMPLE03), "sample board.brd missing: " + SAMPLE03);
  const scanned = loadAllegroBoard(SAMPLE03);
  assert.equal(scanned.segLayout16, true);
  assert.equal(scanned.units.unitName(), "mils");
  assert.equal(scanned.units.unitsDiv, 1000);
  assert.equal(scanned.copperCount, 6);
  assert.ok(scanned.nets.length >= 200, "nets " + scanned.nets.length);
  assert.ok(scanned.comps.length >= 350, "comps " + scanned.comps.length);
  assert.ok(scanned.segs.length >= 1600, "segs " + scanned.segs.length);
  assert.ok(scanned.vias.length >= 1600, "vias " + scanned.vias.length);
  assert.ok(scanned.pads.length >= 900, "pads " + scanned.pads.length);
  assert.ok(scanned.pours.length >= 100, "pours " + scanned.pours.length);
  const holes = scanned.pours.reduce((n, p) => n + p.holes.length, 0);
  assert.ok(holes >= 1800, "pour holes " + holes);

  const out = path.join(os.tmpdir(), "lite_allegro_import_03.hqpcbx");
  const stats = convertAllegroBrdToHqpcbx({
    brdPath: SAMPLE03,
    hqpcbxPath: out,
    overwrite: true,
  });
  assert.ok(stats.pourWritten >= 100, "pourWritten " + stats.pourWritten);
  assert.ok(stats.trackSegs >= 1600, "trackSegs " + stats.trackSegs);
  assert.ok(stats.viaWritten >= 1600, "viaWritten " + stats.viaWritten);

  const proj = loadProject(out);
  assert.equal(proj.rows("layer").filter((row) => Number(row.is_conductor)).length, 6);
  assert.ok(proj.rows("copper_pour").length >= 100);
  const planes = proj
    .rows("layer_stack")
    .filter((r) => String(r.layer_type || "").toLowerCase() === "plane")
    .map((r) => String(r.layer_name));
  assert.ok(planes.some((n) => /gnd/i.test(n)), "expected GND plane, got " + planes.join(","));
  assert.ok(planes.some((n) => /pwr/i.test(n)), "expected PWR plane, got " + planes.join(","));
});
