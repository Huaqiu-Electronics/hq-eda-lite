import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { openHqpcbxFile } from "../orm/openHqpcbxProject";
import { convertKicadPcbToHqpcbx } from "../src/kicad/convert";
import { exportProjectToKicad } from "../src/kicad/exportProject";
import { loadKicadBoardFile } from "../src/kicad/scan";

test("exports editable KiCad PCB from text and SQLite inputs without duplicating Edge.Cuts", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqpcb-kicad-export-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "original.kicad_pcb");
  const textProject = path.join(dir, "fixture.hqpcbx");
  const databaseProject = path.join(dir, "fixture.hqpcb");
  const output = path.join(dir, "editable.kicad_pcb");

  // Exercise a bottom footprint and a named net across a plated via and a route.
  fs.writeFileSync(source, `(kicad_pcb (version 20240108) (generator "export_test")
    (general (thickness 1.6))
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (44 "Edge.Cuts" user))
    (net 1 "VCC")
    (gr_rect (start 0 0) (end 20 10) (stroke (width 0.05) (type solid)) (fill none) (layer "Edge.Cuts"))
    (footprint "Test:Pad" (at 7 5 90) (layer "B.Cu")
      (property "Reference" "J1" (at 0 0 90) (layer "B.SilkS") (effects (font (size 1 1) (thickness 0.15))))
      (pad "1" smd roundrect (at 0 -1 90) (size 1.2 0.8) (roundrect_rratio 0.25)
        (layers "B.Cu" "B.Mask") (net 1 "VCC")))
    (segment (start 7 5) (end 9 5) (width 0.3) (layer "B.Cu") (net 1))
    (via (at 9 5) (size 0.65) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1))
    (zone (net 0) (net_name "") (layers "F.Cu" "B.Cu") (hatch edge 0.5)
      (keepout (tracks not_allowed) (vias not_allowed) (pads allowed) (copperpour not_allowed) (footprints allowed))
      (polygon (pts (xy 11 2) (xy 15 2) (xy 15 4) (xy 11 4))))
  )`);
  convertKicadPcbToHqpcbx({ kicadPath: source, hqpcbxPath: textProject });
  const opened = openHqpcbxFile(textProject);
  assert.equal(opened.ok, true);
  if (!opened.ok) return;
  try {
    // VACUUM materializes the same project into the format used by the V5 editor.
    opened.database.prepare("VACUUM INTO ?").run(databaseProject);
  } finally {
    opened.database.close();
  }

  const orig = loadKicadBoardFile(source);
  const outputInfo = exportProjectToKicad({ input: textProject, output });
  const first = fs.readFileSync(output, "utf8");
  assert.equal(outputInfo.bytes, Buffer.byteLength(first));
  assert.throws(() => exportProjectToKicad({ input: databaseProject, output }), /exists/);
  exportProjectToKicad({ input: databaseProject, output, overwrite: true });
  const exported = loadKicadBoardFile(output);
  const boardEdges = exported.graphics.filter(line => line.layer === "Edge.Cuts");
  assert.equal(boardEdges.length, 4);
  assert.deepEqual(exported.nets.filter(n => n.id), orig.nets.filter(n => n.id));
  assert.equal(exported.segments[0].netId, 1);
  assert.equal(exported.vias[0].drillMm, 0.3);
  const keepout = exported.zones.find(zone => zone.isKeepout);
  assert.deepEqual(keepout?.layers, ["F.Cu", "B.Cu"]);
  assert.match(keepout?.keepoutRules || "", /tracks=not_allowed/);
  assert.equal(exported.footprints[0].layer, "B.Cu");
  const pad = exported.footprints[0].pads[0];
  assert.equal(pad.roundRatio, 0.25);
  assert.deepEqual([pad.xMm, pad.yMm], [orig.footprints[0].pads[0].xMm, orig.footprints[0].pads[0].yMm]);
});
