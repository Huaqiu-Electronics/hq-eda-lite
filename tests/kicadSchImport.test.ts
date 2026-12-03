import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { convertKicadSchToHqsch } from "../src/kicad";
import { pagePt } from "../src/kicad/sch/geom";
import { loadHqschScene } from "../src/sch/fromHqsch";
import {
  atomChild,
  children,
  isList,
  parseSexpr,
  pointChild,
  type SExpr,
  type SList,
} from "../src/sch/sexpr";

const ROOT_SCH = `(kicad_sch (version 20230121) (generator eeschema)
  (uuid root-1)
  (paper "A4")
  (lib_symbols
    (symbol "Device:R"
      (property "Reference" "R" (at 0 0 0) (effects (font (size 1.27 1.27))))
      (property "Value" "R" (at 0 0 0) (effects (font (size 1.27 1.27))))
      (property "Footprint" "R_0805" (at 0 0 0) (effects (font (size 1.27 1.27)) (hide yes)))
      (symbol "Device:R_0_1"
        (rectangle (start -1 2) (end 1 -2)
          (stroke (width 0.254) (type default))
          (fill (type background)))
        (rectangle (start 0 0) (end 0.5 0.5)
          (stroke (width 0.254) (type default))
          (fill (type outline)))
      )
      (symbol "Device:R_1_1"
        (pin passive line (at 0 0 270) (length 1.27)
          (name "~" (effects (font (size 1.27 1.27))))
          (number "1" (effects (font (size 1.27 1.27)))))
        (pin passive line (at 0 -5.08 90) (length 1.27)
          (name "~" (effects (font (size 1.27 1.27))))
          (number "2" (effects (font (size 1.27 1.27)))))
      )
    )
    (symbol "Graphic:Logo" (in_bom no) (on_board no)
      (property "Reference" "#SYM" (at 0 2 0) (effects (font (size 1.27 1.27)) hide))
      (property "Value" "Logo" (at 0 -2 0) (effects (font (size 1.27 1.27)) hide))
      (symbol "Logo_0_1"
        (polyline (pts (xy -1 -1) (xy 1 -1) (xy 0 1) (xy -1 -1)) (stroke (width 0) (type default)) (fill (type none)))
      )
    )
    (symbol "power:GND"
      (power)
      (property "Reference" "#PWR" (at 0 0 0) (effects (font (size 1.27 1.27)) (hide yes)))
      (property "Value" "GND" (at 0 -3 0) (effects (font (size 1.27 1.27))))
      (symbol "power:GND_1_1"
        (polyline (pts (xy 0 0) (xy 0 -1.27)) (stroke (width 0) (type default)) (fill (type none)))
        (pin power_in line (at 0 0 270) (length 0)
          (name "GND" (effects (font (size 1.27 1.27))))
          (number "1" (effects (font (size 1.27 1.27)))))
      )
    )
  )
  (wire (pts (xy 100 100) (xy 140 100)))
  (wire (pts (xy 120 100) (xy 120 110)))
  (junction (at 120 100))
  (label "NET1" (at 110 100 0) (effects (font (size 1.27 1.27))))
  (wire (pts (xy 50 50) (xy 60 50)))
  (wire (pts (xy 10 20) (xy 20 20)))
  (label "HIDDEN" (at 15 20 0) (effects (font (size 1.27 1.27)) (hide yes)))
  (wire (pts (xy 140 90) (xy 160 90)))
  (wire (pts (xy 160 90) (xy 180 90)))
  (bus (pts (xy 70 70) (xy 90 70)))
  (bus (pts (xy 90 70) (xy 90 80)))
  (label "D[0..7]" (at 80 70 0) (effects (font (size 1.27 1.27))))
  (symbol (lib_id "Device:R") (at 140 100 0) (unit 1)
    (property "Reference" "R1" (at 142 102 0) (effects (font (size 1.27 1.27))))
    (property "Value" "10k" (at 142 98 0) (effects (font (size 1.27 1.27))))
    (property "Footprint" "R_0805" (at 140 100 0) (effects (font (size 1.27 1.27)) (hide yes)))
  )
  (symbol (lib_id "Graphic:Logo") (at 30 40 0) (unit 1)
    (property "Reference" "#SYM1" (at 30 38 0) (effects (font (size 1.27 1.27)) hide))
    (property "Value" "Logo" (at 30 42 0) (effects (font (size 1.27 1.27)) hide))
  )
  (symbol (lib_id "power:GND") (at 60 50 0) (unit 1)
    (property "Reference" "#PWR01" (at 60 48 0) (effects (font (size 1.27 1.27)) (hide yes)))
    (property "Value" "GND" (at 60 47 0) (effects (font (size 1.27 1.27))))
  )
  (polyline (pts (xy 10 10) (xy 20 12) (xy 30 10)) (stroke (width 0.15) (type default)) (fill (type none)))
  (text "Hello" (at 30 30 0) (effects (font (size 1.27 1.27))))
  (image (at 5 5) (uuid img-1))
  (table (column_count 1) (uuid tab-1))
  (sheet (at 160 80) (size 20 20) (uuid sheet-1)
    (property "Sheetname" "AMP" (at 170 102 0) (effects (font (size 1.27 1.27))))
    (property "Sheetfile" "amp.kicad_sch" (at 170 78 0) (effects (font (size 1.27 1.27))))
    (pin "OUT" output (at 180 90 0))
  )
)
`;

const CHILD_SCH = `(kicad_sch (version 20230121) (generator eeschema)
  (uuid amp-1)
  (paper "A4")
  (wire (pts (xy 10 10) (xy 30 10)))
  (label "LOCAL" (at 20 10 0) (effects (font (size 1.27 1.27))))
  (hierarchical_label "OUT" (shape output) (at 10 10 180)
    (effects (font (size 1.27 1.27)))
  )
)
`;

type WireRec = { nm: string; tlast: string; a: string; b: string; bus: boolean };

function keyOf(p: { x: number; y: number } | null): string {
  if (!p) return "";
  return p.x + "," + p.y;
}

function segKey(a: { x: number; y: number }, b: { x: number; y: number }): string {
  const ka = keyOf(a);
  const kb = keyOf(b);
  return ka < kb ? ka + "|" + kb : kb + "|" + ka;
}

function collectWires(node: SExpr, bus: boolean, out: WireRec[]) {
  if (!isList(node)) return;
  const here = node.tag === "bus" ? true : node.tag === "net" ? false : bus;
  if (node.tag === "wire") {
    const a = pointChild(node, "start");
    const b = pointChild(node, "end");
    out.push({
      nm: atomChild(node, "nm") || "",
      tlast: atomChild(node, "tlast") || "",
      a: keyOf(a),
      b: keyOf(b),
      bus: here,
    });
  }
  for (const kid of node.kids) collectWires(kid, here, out);
}

test("convert kicad_sch hierarchy to hqsch and stamp wire net names", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lite-kicad-sch-"));
  const src = path.join(dir, "root.kicad_sch");
  const child = path.join(dir, "amp.kicad_sch");
  const out = path.join(dir, "root.hqsch");
  fs.writeFileSync(src, ROOT_SCH, "utf8");
  fs.writeFileSync(child, CHILD_SCH, "utf8");

  const stats = convertKicadSchToHqsch({ kicadSch: src, hqsch: out, overwrite: true });
  assert.equal(stats.schematics, 2);
  assert.equal(stats.pages, 2);
  assert.ok(stats.parts >= 1);
  assert.ok(stats.wires >= 5);
  assert.ok(stats.buses >= 2);
  assert.ok(stats.namedNets >= 3);
  assert.equal(stats.skippedImages, 1);
  assert.equal(stats.skippedTables, 1);

  const scene = loadHqschScene(out);
  assert.equal(scene.pageCount, 2);
  const titles = scene.pages.flatMap((p) => p.groups.map((g) => g.title));
  assert.ok(titles.includes("R1"));
  assert.ok(titles.includes("NET1"));
  assert.ok(titles.includes("GND"));
  assert.ok(scene.navTree, "hierarchy nav");

  const text = fs.readFileSync(out, "utf8");
  assert.match(text, /\(sizeinfo \(metric 1\) \(p2p 2540\) \(h 210000\) \(w 297000\)\)/);
  assert.match(text, /\(fs 1\)/);
  assert.match(text, /\(fs 0\)/);
  assert.match(text, /\(f 2 \(cs 0\) \(esc 0\) \(h 5\)/);
  assert.match(text, /\(f 4 \(cs 0\) \(esc 0\) \(h 7\)/);
  assert.match(text, /kicad_hier_ports/);
  assert.match(text, /\(part "#SYM1"/);
  assert.doesNotMatch(text, /\(global Logo/);
  const root = parseSexpr(text);
  assert.ok(isList(root) && root.tag === "hqsch");
  const logoPkg = children(children(root, "cache")[0], "package").find(
    (pkg) => isList(pkg) && pkg.kids[0] === "Graphic_Logo"
  );
  assert.ok(logoPkg && isList(logoPkg));
  const logoPins = children(logoPkg, "cell").flatMap((cell) =>
    children(cell, "nview").flatMap((view) => children(view, "pin"))
  );
  assert.equal(logoPins.length, 0);
  const logoPhy = children(logoPkg, "cell").flatMap((cell) => children(cell, "phy"));
  assert.equal(logoPhy.length, 1);
  assert.equal(children(logoPhy[0], "pinnum").length, 0);
  const wires: WireRec[] = [];
  collectWires(root, false, wires);

  const same = (mmA: [number, number], mmB: [number, number]) =>
    segKey(pagePt(mmA[0], mmA[1]), pagePt(mmB[0], mmB[1]));
  const find = (a: [number, number], b: [number, number]) => {
    const want = same(a, b);
    return wires.find((w) => !w.bus && (w.a + "|" + w.b === want || w.b + "|" + w.a === want));
  };

  const netA = find([100, 100], [120, 100]);
  const netB = find([120, 100], [140, 100]);
  const netC = find([120, 100], [120, 110]);
  assert.ok(netA && netB && netC, "junction split the T into three wires");
  assert.equal(netA!.nm, "NET1");
  assert.equal(netB!.nm, "NET1");
  assert.equal(netC!.nm, "NET1");

  const gnd = find([50, 50], [60, 50]);
  assert.equal(gnd && gnd.nm, "GND");

  const lone = find([10, 20], [20, 20]);
  assert.ok(lone);
  assert.match(lone!.nm, /^N\d{7}$/);
  assert.equal(lone!.nm, "N" + lone!.tlast.slice(-7));
  assert.notEqual(lone!.nm, "HIDDEN");

  const outA = find([140, 90], [160, 90]);
  const outB = find([160, 90], [180, 90]);
  assert.equal(outA && outA.nm, "OUT");
  assert.equal(outB && outB.nm, "OUT");

  const childWire = find([10, 10], [30, 10]);
  assert.equal(childWire && childWire.nm, "OUT");

  const busName = "D[0..7]";
  const busWires = wires.filter((w) => w.bus);
  assert.ok(busWires.length >= 2);
  assert.ok(busWires.every((w) => w.nm === busName));

  const schNames = children(root as SList, "schematic").map((s) =>
    typeof s.kids[0] === "string" ? s.kids[0] : ""
  );
  assert.deepEqual(schNames.sort(), ["amp", "root"]);
});
