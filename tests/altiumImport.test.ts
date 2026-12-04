import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { convertAltiumPcbToHqpcbx, loadAltiumBoard } from "../src/altium";
import { loadProject } from "../orm";
import { projectToSceneGzip } from "../src/scene/fromProject";

const SAMPLE = path.resolve(
  __dirname,
  "../../temp-samples/Altium_400plus/AD001/Board.PcbDoc",
);

test("import altium PcbDoc to hqpcbx and build scene", () => {
  assert.ok(fs.existsSync(SAMPLE), "sample Board.PcbDoc missing: " + SAMPLE);
  const scanned = loadAltiumBoard(SAMPLE);
  assert.ok(scanned.nets.length >= 50);
  assert.ok(scanned.comps.length >= 50);
  assert.ok(scanned.segs.length >= 100);
  assert.ok(scanned.vias.length >= 10);
  assert.ok(scanned.pads.length >= 100);

  const out = path.join(os.tmpdir(), "lite_altium_import_ad001.hqpcbx");
  const stats = convertAltiumPcbToHqpcbx({
    pcbPath: SAMPLE,
    hqpcbxPath: out,
    overwrite: true,
  });
  assert.ok(stats.trackSegs >= 100);
  assert.ok(stats.viaWritten >= 10);
  assert.ok(stats.padWritten >= 100);
  assert.ok(stats.placeWritten >= 50);

  const proj = loadProject(out);
  assert.ok(proj.rows("constraint_net").length >= 50);
  assert.ok(proj.rows("component_instance").length >= 50);
  assert.ok(proj.rows("trace_segment").length >= 100);
  assert.ok(proj.rows("via").length >= 10);
  assert.ok(proj.rows("component_pin").length >= 100);
  assert.ok(proj.rows("copper_pour").length >= 1);

  const gz = projectToSceneGzip(proj);
  assert.ok(gz.length > 1000);
});