import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { convertKicadPcbToHqpcbx } from "../src/kicad";
import { loadProject } from "../orm";
import { projectToSceneGzip } from "../src/scene/fromProject";

const SAMPLE = path.resolve(
  __dirname,
  "../../Samples/Boards/src/01_tracks_vias.kicad_pcb",
);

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
