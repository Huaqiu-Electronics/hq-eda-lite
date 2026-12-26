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
    (gr_circle (center 3 4) (end 4.3 4) (stroke (width 0.05) (type solid)) (fill none) (layer "Edge.Cuts"))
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
  // The imported circle and the two arcs in the editable outline describe one cutout.
  assert.equal(exported.circles.filter(circle => circle.layer === "Edge.Cuts").length, 1);
  assert.equal(exported.arcs.filter(arc => arc.layer === "Edge.Cuts").length, 0);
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

test("exports resolved fabrication geometry and zone fills in KiCad coordinates", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqpcb-kicad-fabrication-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, "geometry.kicad_pcb");
  const input = path.join(dir, "geometry.hqpcbx");
  const output = path.join(dir, "exported.kicad_pcb");

  fs.writeFileSync(source, `(kicad_pcb (version 20240108) (generator "export_test")
    (general (thickness 1.6))
    (layers (0 "F.Cu" signal) (31 "B.Cu" signal) (37 "F.SilkS" user) (39 "F.Mask" user) (44 "Edge.Cuts" user))
    (title_block (title "Board title") (comment 1 "Board author"))
    (setup (pad_to_mask_clearance 0.055) (solder_mask_min_width 0.08) (tenting front))
    (net 1 "GND")
    (footprint "Test:Geometry" (at 7 5) (layer "F.Cu")
      (property "Reference" "J7" (at 0 -2 -90 unlocked) (layer "F.SilkS")
        (effects (font (size 1 1) (thickness 0.15))))
      (pad "1" thru_hole oval (at 0 0 90) (size 1.4 1.8) (drill 0.7 (offset 0.12 0.24)) (layers "*.Cu" "*.Mask") (net 1 "GND"))
      (pad "" np_thru_hole circle (at 2 0) (size 1.8 1.8) (drill 1.8) (layers "*.Cu" "*.Mask"))
      (pad "2" smd rect (at 0 3) (size 2 1) (layers "F.Cu" "F.Paste") (solder_paste_margin -0.1) (net 1 "GND"))
      (pad "3" smd rect (at 2 3) (size 1 1) (drill (offset -0.3 0.2)) (layers "F.Cu"))
      (pad "" smd rect (at 4 3) (size 1 0.5) (layers "B.Paste")))
    (via (at 5 5) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1) (tenting (front no) (back yes)))
    (gr_text "\${TITLE}\\n\${COMMENT1}" (at 12 10 90) (layer "F.Mask")
      (effects (font (size 1 1) (thickness 0.2))))
    (gr_text "Back" (at 15 10) (layer "B.SilkS")
      (effects (font (size 1.4 0.9) (thickness 0.15)) (justify mirror)))
    (zone (net 1) (net_name "GND") (layer "F.Cu") (hatch edge 0.5)
      (connect_pads (clearance 0.2)) (min_thickness 0.25)
      (fill yes (thermal_gap 0.3) (thermal_bridge_width 0.3))
      (polygon (pts (xy 12 2) (xy 15 2) (xy 15 4) (xy 12 4)))
      (filled_areas_thickness no)
      (filled_polygon (layer "F.Cu") (pts (xy 12 2) (xy 15 2) (xy 15 4) (xy 12 4))))
  )`);

  convertKicadPcbToHqpcbx({ kicadPath: source, hqpcbxPath: input });
  exportProjectToKicad({ input, output });
  const pcb = fs.readFileSync(output, "utf8");

  // Let KiCad expand the board variables and lay out their original text block.
  assert.match(pcb, /\(title_block \(title "Board title"\) \(comment 1 "Board author"\)\)/);
  assert.ok(pcb.includes('(gr_text "${TITLE}\\n${COMMENT1}" (at 12 10 90)'));
  // The absolute -90° drawing angle must survive KiCad's default keep-upright behavior.
  assert.match(pcb, /\(property "Reference" "J7" \(at 0 -2 -90 unlocked\)/);
  // Plotting must not stroke the saved zone border or invent openings on copper-only pads.
  assert.match(pcb, /\(filled_areas_thickness no\) \(filled_polygon/);
  assert.match(pcb, /\(setup \(pad_to_mask_clearance 0\.055\) \(solder_mask_min_width 0\.08\) \(tenting front\)\)/);
  // This via sets each face opposite to the board default.
  assert.match(pcb, /\(via .*\(tenting \(front no\) \(back yes\)\)\)/);
  // The plated pad offset is a local coordinate, while the mechanical hole has no plating.
  assert.match(pcb, /\(pad "1" thru_hole oval .*\(offset 0\.12 0\.24\)\) \(layers "\*\.Cu"/);
  assert.match(pcb, /\(pad "" np_thru_hole circle/);
  // The shrunken aperture belongs on the stencil and carries no electrical pad number.
  assert.match(pcb, /\(pad "2" smd rect .*\(layers "F\.Cu"\) \(net/);
  assert.match(pcb, /\(pad "" smd rect \(at 0 3\) \(size 1\.8 0\.8\) \(layers "F\.Paste"\)\)/);
  assert.match(pcb, /\(pad "3" smd rect .*\(drill \(offset -0\.3 0\.2\)\) \(layers "F\.Cu"\)\)/);
  assert.match(pcb, /\(pad "" smd rect \(at 4 3\) \(size 1 0\.5\) \(layers "B\.Paste"\)\)/);
  assert.match(pcb, /\(gr_text "Back" \(at 15 10\).*\(size 1\.4 0\.9\)/);

  // An edit to a single HQ line must take precedence over the saved KiCad block.
  const edited = path.join(dir, "edited.hqpcb");
  const opened = openHqpcbxFile(input);
  assert.equal(opened.ok, true);
  if (!opened.ok) return;
  try {
    const revision = opened.database.prepare("UPDATE graphic_label SET text = ? WHERE text = ?")
      .run("Changed on the board", "Board author");
    assert.equal(Number(revision.changes), 1);
    opened.database.prepare("VACUUM INTO ?").run(edited);
  } finally {
    opened.database.close();
  }
  exportProjectToKicad({ input: edited, output, overwrite: true });
  const editedPcb = fs.readFileSync(output, "utf8");
  assert.match(editedPcb, /\(gr_text "Changed on the board"/);
  assert.ok(!editedPcb.includes('(gr_text "${TITLE}'));
});
