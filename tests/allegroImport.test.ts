import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { convertAllegroBrdToHqpcbx, loadAllegroBoard } from "../src/allegro";
import { loadProject } from "../orm";

const SAMPLE = path.resolve(
  __dirname,
  "../../temp-samples/Allegro_400plus_50/boards/01_ATE-Load-Board/board.brd",
);

test("import allegro 01 ATE-Load-Board to hqpcbx", () => {
  assert.ok(fs.existsSync(SAMPLE), "sample board.brd missing: " + SAMPLE);
  const scanned = loadAllegroBoard(SAMPLE);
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
    brdPath: SAMPLE,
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
