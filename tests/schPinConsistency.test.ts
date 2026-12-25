import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import os from "node:os";
import { createEmptyHqsch, saveHqschFile } from "../src/sch/createHqsch";
import { buildHqpcbNetlist, type HqpcbNetlist } from "../src/sch/exportHqpcbNetlist";
import { loadHqschScene } from "../src/sch/fromHqsch";
import { placeSchWire } from "../src/sch/hqschEdit";
import { moveSchPart, placeSchPart, rotateSchPart } from "../src/sch/hqschPartEdit";
import { listSchPins, listSchWires, type SchPinInfo } from "../src/sch/schQuery";
import { children, isList, numChild, parseSexpr, pointChild } from "../src/sch/sexpr";

const PROJECT_DIR = path.resolve(__dirname, "..");
const KICAD_R_LIB = path.join(PROJECT_DIR, "samples", "libs", "Device_R.kicad_sym");
const HQ_R_LIB = path.join(PROJECT_DIR, "samples", "libs", "RC0603FR-075K1L.HQSchLib");

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "sch-pin-consistency-"));

after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

let fileSeq = 0;
function tmpSch(tag: string): string {
  fileSeq += 1;
  return path.join(TMP_ROOT, `${fileSeq}-${tag}.HQSch`);
}

type LibCase = {
  label: string;
  libPath: string;
  part: string;
  pin1: string;
  pin2: string;
};

const SAMPLE_LIBS: LibCase[] = [
  { label: "kicad_R", libPath: KICAD_R_LIB, part: "R", pin1: "1", pin2: "2" },
  {
    label: "hqschlib_RC0603",
    libPath: HQ_R_LIB,
    part: "RC0603FR-075K1L",
    pin1: "1",
    pin2: "2",
  },
];

function stubPointsForPin(pin: SchPinInfo, len = 40): [number, number][] {
  switch (pin.side) {
    case "left":
      return [
        [pin.x, pin.y],
        [pin.x - len, pin.y],
      ];
    case "right":
      return [
        [pin.x, pin.y],
        [pin.x + len, pin.y],
      ];
    case "up":
      return [
        [pin.x, pin.y],
        [pin.x, pin.y - len],
      ];
    case "down":
      return [
        [pin.x, pin.y],
        [pin.x, pin.y + len],
      ];
  }
}

function netNodesFor(nl: HqpcbNetlist, netName: string): string[] {
  const net = nl.nets.find((n) => n.name === netName.toUpperCase());
  assert.ok(net, `expected net ${netName} in ${JSON.stringify(nl.nets)}`);
  return net.nodes.map((n) => `${n.comp}:${n.pinnum}`).sort();
}

function assertDisplayQueryFileConsistent(schPath: string, ref: string): SchPinInfo[] {
  const scene = loadHqschScene(schPath, { dark: false });
  const page = scene.pages[0];
  assert.ok(page, "expected first page in scene");
  const group = page.groups.find((g) => g.kind === "symbol" && g.title === ref);
  assert.ok(group, `expected symbol group ${ref}`);
  assert.ok(group.pins && group.pins.length > 0, `expected pins on group ${ref}`);

  const queried = listSchPins(schPath, { ref });
  assert.equal(queried.length, group.pins.length);

  const pinPrims = page.prims.filter((p) => p.groupId === group.id && p.role === "symbolPin");
  assert.equal(pinPrims.length, group.pins.length);

  const root = parseSexpr(fs.readFileSync(schPath, "utf8"));
  assert.ok(isList(root));
  const schNode = children(root, "schematic")[0];
  const pageNode = children(schNode, "page")[0];
  const partNode = children(pageNode, "part").find((p) => p.kids[0] === ref);
  assert.ok(partNode, `expected part node ${ref} in HQSch`);
  const at = pointChild(partNode, "at");
  assert.ok(at, `expected (at) on part ${ref}`);
  const portinsts = children(partNode, "portinst");
  assert.equal(portinsts.length, group.pins.length);

  const cacheNode = children(root, "cache")[0];
  const pkgName = String(
    children(partNode, "pkg")[0]?.kids[0] ?? ""
  );
  const pkgNode = children(cacheNode, "package").find((p) => p.kids[0] === pkgName);
  assert.ok(pkgNode, `expected cached package ${pkgName}`);
  const cellNode = children(pkgNode, "cell")[0];
  const phyNode = children(cellNode, "phy")[0];
  const pinNumByPos = new Map<number, string>();
  if (phyNode) {
    for (const pn of children(phyNode, "pinnum")) {
      pinNumByPos.set(Number(pn.kids[1]), String(pn.kids[0]));
    }
  }

  for (let i = 0; i < queried.length; i++) {
    const q = queried[i];
    const gPin = group.pins[i];
    const connPt = group.connPts?.[i];
    const prim = pinPrims[i];
    assert.ok(connPt, `missing connPt[${i}] for ${ref}`);
    assert.equal(q.x, gPin.x);
    assert.equal(q.y, gPin.y);
    assert.equal(q.x0, gPin.x0);
    assert.equal(q.y0, gPin.y0);
    assert.equal(q.number, gPin.number);
    assert.ok(Math.abs(connPt.x - q.x) < 1e-6 && Math.abs(connPt.y - q.y) < 1e-6);
    assert.ok(Math.abs(prim.pts[0].x - q.x0) < 1e-6 && Math.abs(prim.pts[0].y - q.y0) < 1e-6);
    assert.ok(Math.abs(prim.pts[1].x - q.x) < 1e-6 && Math.abs(prim.pts[1].y - q.y) < 1e-6);

    const pi = portinsts[i];
    const pos = numChild(pi, "pos", 0);
    const piHot = pointChild(pi, "hot");
    const piStart = pointChild(pi, "start");
    assert.ok(piHot && piStart, `expected portinst hot/start on ${ref} pos=${pos}`);
    const mappedNum = pinNumByPos.get(pos) ?? String(pos);
    assert.equal(mappedNum, q.number);
    assert.ok(
      Math.abs(at.x + piHot.x - q.x) < 1e-6 && Math.abs(at.y + piHot.y - -q.y) < 1e-6,
      `baked portinst hot mismatch for ${ref}:${q.number}: file=(${at.x + piHot.x},${at.y + piHot.y}) vs scene->file=(${q.x},${-q.y})`
    );
    assert.ok(
      Math.abs(at.x + piStart.x - q.x0) < 1e-6 && Math.abs(at.y + piStart.y - -q.y0) < 1e-6,
      `baked portinst start mismatch for ${ref}:${q.number}: file=(${at.x + piStart.x},${at.y + piStart.y}) vs scene->file=(${q.x0},${-q.y0})`
    );
  }
  return queried;
}

describe("schematic pin consistency", () => {
  for (const lib of SAMPLE_LIBS) {
    it(`connects pin 1 and pin 2 accurately for ${lib.label} and survives reopen`, () => {
      const f = tmpSch(`repro-${lib.label}`);
      createEmptyHqsch({ hqsch: f, overwrite: true });
      placeSchPart(f, { libPath: lib.libPath, part: lib.part, x: 1000, y: -800, ref: "R1" });
      placeSchPart(f, { libPath: lib.libPath, part: lib.part, x: 1800, y: -800, ref: "R2" });

      const r1Pins = assertDisplayQueryFileConsistent(f, "R1");
      const r2Pins = assertDisplayQueryFileConsistent(f, "R2");
      const r1p1 = r1Pins.find((p) => p.number === lib.pin1);
      const r1p2 = r1Pins.find((p) => p.number === lib.pin2);
      const r2p1 = r2Pins.find((p) => p.number === lib.pin1);
      const r2p2 = r2Pins.find((p) => p.number === lib.pin2);
      assert.ok(r1p1 && r1p2 && r2p1 && r2p2);

      // Pin 1 -> Pin 1 orthogonal wire with snap_to_grid: false (Device_R pin Y is -815).
      placeSchWire(f, {
        points: [
          [r1p1.x, r1p1.y],
          [r2p1.x, r2p1.y],
        ],
        net: "NET_P1",
        snap_to_grid: false,
      });
      // Pin 2 -> Pin 2 orthogonal wire with snap_to_grid: false.
      placeSchWire(f, {
        points: [
          [r1p2.x, r1p2.y],
          [r2p2.x, r2p2.y],
        ],
        net: "NET_P2",
        snap_to_grid: false,
      });

      const wires = listSchWires(f);
      const w1 = wires.find((w) => w.net === "NET_P1");
      const w2 = wires.find((w) => w.net === "NET_P2");
      assert.ok(w1 && w2);
      assert.deepEqual(w1.ends, [
        { x: r1p1.x, y: r1p1.y },
        { x: r2p1.x, y: r2p1.y },
      ]);
      assert.deepEqual(w2.ends, [
        { x: r1p2.x, y: r1p2.y },
        { x: r2p2.x, y: r2p2.y },
      ]);

      const nl = buildHqpcbNetlist(f);
      assert.deepEqual(netNodesFor(nl, "NET_P1"), [`R1:${lib.pin1}`, `R2:${lib.pin1}`]);
      assert.deepEqual(netNodesFor(nl, "NET_P2"), [`R1:${lib.pin2}`, `R2:${lib.pin2}`]);

      // Save-as / reopen round-trip.
      const reopened = tmpSch(`reopened-${lib.label}`);
      saveHqschFile(f, reopened);
      assertDisplayQueryFileConsistent(reopened, "R1");
      assertDisplayQueryFileConsistent(reopened, "R2");
      const nlReopened = buildHqpcbNetlist(reopened);
      assert.deepEqual(netNodesFor(nlReopened, "NET_P1"), [`R1:${lib.pin1}`, `R2:${lib.pin1}`]);
      assert.deepEqual(netNodesFor(nlReopened, "NET_P2"), [`R1:${lib.pin2}`, `R2:${lib.pin2}`]);
    });

    it(`matches display, query, and netlist across placeSchPart rot/mirror for ${lib.label}`, () => {
      for (const mirror of [0, 1]) {
        for (const rot of [0, 1, 2, 3, -1, 4]) {
          const f = tmpSch(`place-${lib.label}-m${mirror}-r${rot}`);
          createEmptyHqsch({ hqsch: f, overwrite: true });
          const placed = placeSchPart(f, {
            libPath: lib.libPath,
            part: lib.part,
            x: 1000,
            y: -800,
            ref: "R1",
            rot,
            mirror,
          });
          assert.equal(placed.rot, ((rot % 4) + 4) % 4);
          const pins = assertDisplayQueryFileConsistent(f, "R1");
          const p1 = pins.find((p) => p.number === lib.pin1);
          const p2 = pins.find((p) => p.number === lib.pin2);
          assert.ok(p1 && p2);
          placeSchWire(f, { points: stubPointsForPin(p1), net: "SIG1", snap_to_grid: false });
          placeSchWire(f, { points: stubPointsForPin(p2), net: "SIG2", snap_to_grid: false });
          const nl = buildHqpcbNetlist(f);
          assert.deepEqual(netNodesFor(nl, "SIG1"), [`R1:${lib.pin1}`]);
          assert.deepEqual(netNodesFor(nl, "SIG2"), [`R1:${lib.pin2}`]);
        }
      }
    });

    it(`keeps display, query, and netlist consistent after rotateSchPart and moveSchPart for ${lib.label}`, () => {
      for (const mirror of [0, 1]) {
        const sequence: ({ rot: number } | { delta: number })[] = [
          { rot: 1 },
          { rot: 2 },
          { rot: 3 },
          { rot: 0 },
          { delta: -1 },
          { delta: 2 },
        ];
        for (let idx = 0; idx < sequence.length; idx++) {
          const f = tmpSch(`rot-${lib.label}-m${mirror}-s${idx}`);
          createEmptyHqsch({ hqsch: f, overwrite: true });
          placeSchPart(f, {
            libPath: lib.libPath,
            part: lib.part,
            x: 1000,
            y: -800,
            ref: "R1",
            rot: 0,
            mirror,
          });
          for (let j = 0; j <= idx; j++) {
            rotateSchPart(f, { ref: "R1", ...sequence[j] });
          }
          moveSchPart(f, { ref: "R1", dx: 120, dy: -60 });
          const pins = assertDisplayQueryFileConsistent(f, "R1");
          const p1 = pins.find((p) => p.number === lib.pin1);
          const p2 = pins.find((p) => p.number === lib.pin2);
          assert.ok(p1 && p2);
          placeSchWire(f, { points: stubPointsForPin(p1), net: "PIN1_NET", snap_to_grid: false });
          placeSchWire(f, { points: stubPointsForPin(p2), net: "PIN2_NET", snap_to_grid: false });
          const nl = buildHqpcbNetlist(f);
          assert.deepEqual(netNodesFor(nl, "PIN1_NET"), [`R1:${lib.pin1}`]);
          assert.deepEqual(netNodesFor(nl, "PIN2_NET"), [`R1:${lib.pin2}`]);
        }
      }
    });
  }

  it("handles asymmetric multi-quadrant pins, custom phy pinnums, and scientific notation", () => {
    const libPath = path.join(TMP_ROOT, "AsymPart.HQSchLib");
    fs.writeFileSync(
      libPath,
      `(hqschlib (version 4) (encoding utf-8)
  (package ASYM (lib TEST) (alpha 0) (homo 1) (fp "") (pcblib "") (refdes D)
    (cell ASYM
      (nview ASYM (lib "")
        (bbox (p1 -15 -25 1) (p2 10 5 1))
        (pin (hot 10 -25 1) (nm A) (pos 1) (start 3.06162e-16 -20 1) (type 4) (shape 9)
          (attrs (attr PinNumber 1 (at 10 -23 1) (tj 2) (dt 1) (fid 1)))
        )
        (pin (hot -15 5 1) (nm K) (pos 2) (start -10 5 1) (type 4) (shape 9)
          (attrs (attr PinNumber 2 (at -12 5 1) (tj 2) (dt 1) (fid 1)))
        )
        (pinnumvis 1) (pinnamerot 1) (pinnamevis 1)
      )
      (phy (pinnum A 1) (pinnum K 2))
    )
  )
)
`,
      "utf8"
    );

    for (const mirror of [0, 1]) {
      for (const rot of [0, 1, 2, 3]) {
        // Direct placement
        const fDirect = tmpSch(`asym-direct-m${mirror}-r${rot}`);
        createEmptyHqsch({ hqsch: fDirect, overwrite: true });
        placeSchPart(fDirect, {
          libPath,
          part: "ASYM",
          x: 500,
          y: -400,
          ref: "D1",
          rot,
          mirror,
        });
        const dPins = assertDisplayQueryFileConsistent(fDirect, "D1");
        const pa = dPins.find((p) => p.number === "A");
        const pk = dPins.find((p) => p.number === "K");
        assert.ok(pa && pk);
        placeSchWire(fDirect, { points: [[pa.x, pa.y], [pa.x + 25, pa.y]], net: "ANODE", snap_to_grid: false });
        placeSchWire(fDirect, { points: [[pk.x, pk.y], [pk.x, pk.y + 25]], net: "CATHODE", snap_to_grid: false });
        const nlDirect = buildHqpcbNetlist(fDirect);
        assert.deepEqual(netNodesFor(nlDirect, "ANODE"), ["D1:A"]);
        assert.deepEqual(netNodesFor(nlDirect, "CATHODE"), ["D1:K"]);

        // Place at rot=0 then rotateSchPart to rot
        const fRot = tmpSch(`asym-rot-m${mirror}-r${rot}`);
        createEmptyHqsch({ hqsch: fRot, overwrite: true });
        placeSchPart(fRot, {
          libPath,
          part: "ASYM",
          x: 500,
          y: -400,
          ref: "D1",
          rot: 0,
          mirror,
        });
        if (rot !== 0) {
          rotateSchPart(fRot, { ref: "D1", rot });
        }
        const rPins = assertDisplayQueryFileConsistent(fRot, "D1");
        assert.deepEqual(
          rPins.map((p) => ({ num: p.number, x: p.x, y: p.y, x0: p.x0, y0: p.y0 })),
          dPins.map((p) => ({ num: p.number, x: p.x, y: p.y, x0: p.x0, y0: p.y0 }))
        );
        const rpa = rPins.find((p) => p.number === "A");
        const rpk = rPins.find((p) => p.number === "K");
        assert.ok(rpa && rpk);
        placeSchWire(fRot, { points: [[rpa.x, rpa.y], [rpa.x + 25, rpa.y]], net: "ANODE", snap_to_grid: false });
        placeSchWire(fRot, { points: [[rpk.x, rpk.y], [rpk.x, rpk.y + 25]], net: "CATHODE", snap_to_grid: false });
        const nlRot = buildHqpcbNetlist(fRot);
        assert.deepEqual(netNodesFor(nlRot, "ANODE"), ["D1:A"]);
        assert.deepEqual(netNodesFor(nlRot, "CATHODE"), ["D1:K"]);
      }
    }
  });

  it("does not double-transform already-baked legacy portinst coordinates", () => {
    // Legacy HQSch v4 format: portinst hot/start are already file-space (Y-up) offsets relative to part (at).
    // For nview pin 1=(10,-25) with mirror=1, rot=1:
    //   flipY -> (10,25), mirror -> (-10,25), rot90 CCW in Y-up -> (-25,-10).
    // For nview pin 2=(-15,5) with mirror=1, rot=1:
    //   flipY -> (-15,-5), mirror -> (15,-5), rot90 CCW in Y-up -> (5,15).
    const f = tmpSch("legacy-baked");
    fs.writeFileSync(
      f,
      `(hqsch (version 4) (encoding utf-8)
  (dtype "") (pwd "") (obj SCHEMATIC) (root SCHEMATIC1)
  (dsnpath "legacy.HQSch") (errmsg "")
  (pagenum 1) (loopsch "") (looppage "") (loopocc "") (loopguid 0)
  (ftable
    (f 0 (cs 0) (esc 0) (h 10) (it 0) (nm Arial) (ori 0) (wt 400) (w 4))
  )
  (cache
    (package LEGACY (lib LEGACY) (alpha 0) (homo 1) (fp "") (pcblib "") (refdes U)
      (cell LEGACY
        (nview LEGACY (lib "")
          (bbox (p1 -15 -25 1) (p2 10 5 1))
          (pin (hot 10 -25 1) (nm P1) (pos 1) (start 10 -20 1) (type 4) (shape 9)
            (attrs (attr PinNumber 1 (at 10 -23 1) (tj 2) (dt 1) (fid 0)))
          )
          (pin (hot -15 5 1) (nm P2) (pos 2) (start -10 5 1) (type 4) (shape 9)
            (attrs (attr PinNumber 2 (at -12 5 1) (tj 2) (dt 1) (fid 0)))
          )
          (pinnumvis 1) (pinnamerot 1) (pinnamevis 1)
        )
        (phy (pinnum 1 1) (pinnum 2 2))
      )
    )
  )
  (schematic SCHEMATIC1
    (maxid 200)
    (page PAGE1
      (tbvis 0) (bdvis 1) (gridvis 1)
      (sizeinfo (metric 0) (p2p 100) (h 9700) (w 15200))
      (pagesize B)
      (net ""
        (wire
          (id 101) (nm LEG_P1) (tlast 102) (orig 0)
          (start 975 790 1)
          (end 950 790 1)
          (ls 0) (lw 0) (al 1)
        )
      )
      (net ""
        (wire
          (id 103) (nm LEG_P2) (tlast 104) (orig 0)
          (start 1005 815 1)
          (end 1005 840 1)
          (ls 0) (lw 0) (al 1)
        )
      )
      (part U1
        (c 0.8 0.2 0 1)
        (id 10) (guid 11) (tlast 12)
        (dev 1) (lib LEGACY) (pkg LEGACY)
        (at 1000 800 1)
        (mirror 1) (rot 1) (nm INS10) (nmchg 0)
        (graphic LEGACY.normal) (value LEGACY) (ref U1)
        (attrs
          (attr "Part Reference" U1 (at 0 20 1) (tj 2) (dt 1) (fid 0) (c 0 0 0 0))
          (attr Value LEGACY (at 0 -20 1) (tj 2) (dt 1) (fid 0) (c 0 0 0 0))
        )
        (portinst
          (placed 1) (id 10) (guid 0) (pos 1)
          (hot -25 -10 1)
          (nm P1)
          (start -20 -10 1)
          (type 4) (shape 9)
        )
        (portinst
          (placed 1) (id 10) (guid 0) (pos 2)
          (hot 5 15 1)
          (nm P2)
          (start 5 10 1)
          (type 4) (shape 9)
        )
      )
    )
  )
)
`,
      "utf8"
    );

    assertDisplayQueryFileConsistent(f, "U1");
    const nl = buildHqpcbNetlist(f);
    assert.deepEqual(netNodesFor(nl, "LEG_P1"), ["U1:1"]);
    assert.deepEqual(netNodesFor(nl, "LEG_P2"), ["U1:2"]);

    // Rotating an already-baked part continues rotating in file Y-up space.
    rotateSchPart(f, { ref: "U1", rot: 2 });
    const pinsAfter = assertDisplayQueryFileConsistent(f, "U1");
    const p1After = pinsAfter.find((p) => p.number === "1");
    assert.ok(p1After);
    // (-25, -10) rotated +90 deg CCW in file Y-up -> (10, -25), so file=(1010,775), scene=(1010,-775).
    assert.equal(p1After.x, 1010);
    assert.equal(p1After.y, -775);

    // Also verify baked portinst is honored verbatim even if cache nview has no pin coords.
    const fBakedOnly = tmpSch("legacy-baked-only");
    fs.writeFileSync(
      fBakedOnly,
      `(hqsch (version 4) (encoding utf-8)
  (dtype "") (pwd "") (obj SCHEMATIC) (root SCHEMATIC1)
  (dsnpath "legacy2.HQSch") (errmsg "")
  (pagenum 1) (loopsch "") (looppage "") (loopocc "") (loopguid 0)
  (ftable)
  (cache)
  (schematic SCHEMATIC1
    (maxid 200)
    (page PAGE1
      (sizeinfo (metric 0) (p2p 100) (h 9700) (w 15200))
      (net ""
        (wire
          (id 101) (nm BAKED_SIG) (tlast 102) (orig 0)
          (start 1012 793 1)
          (end 1040 793 1)
          (ls 0) (lw 0) (al 1)
        )
      )
      (part U2
        (id 20) (guid 21) (tlast 22)
        (dev 1) (lib MISSING) (pkg MISSING)
        (at 1000 800 1)
        (mirror 1) (rot 3) (nm INS20) (nmchg 0)
        (value X) (ref U2)
        (portinst
          (placed 1) (id 20) (guid 0) (pos 1)
          (hot 12 -7 1)
          (nm P1)
          (start 7 -7 1)
          (type 4) (shape 9)
        )
      )
    )
  )
)
`,
      "utf8"
    );
    const nlBakedOnly = buildHqpcbNetlist(fBakedOnly);
    assert.deepEqual(netNodesFor(nlBakedOnly, "BAKED_SIG"), ["U2:1"]);
  });

  it("rotates scientific-notation portinst coordinates without touching attr text", () => {
    const f = tmpSch("sci-rotate");
    fs.writeFileSync(
      f,
      `(hqsch (version 4) (encoding utf-8)
  (dtype "") (pwd "") (obj SCHEMATIC) (root SCHEMATIC1)
  (dsnpath "sci.HQSch") (errmsg "")
  (pagenum 1) (loopsch "") (looppage "") (loopocc "") (loopguid 0)
  (ftable)
  (cache
    (package SCI (lib SCI) (alpha 0) (homo 1) (fp "") (pcblib "") (refdes U)
      (cell SCI
        (nview SCI (lib "")
          (bbox (p1 -5 -5 1) (p2 5 5 1))
          (pin (hot 0 -10 1) (nm P1) (pos 1) (start 3.06162e-16 -5 1) (type 4) (shape 9)
            (attrs (attr PinNumber 1 (at 0 -8 1) (tj 2) (dt 1) (fid 0)))
          )
          (pinnumvis 1) (pinnamerot 1) (pinnamevis 1)
        )
        (phy (pinnum 1 1))
      )
    )
  )
  (schematic SCHEMATIC1
    (maxid 200)
    (page PAGE1
      (sizeinfo (metric 0) (p2p 100) (h 9700) (w 15200))
      (part U1
        (id 10) (guid 11) (tlast 12)
        (dev 1) (lib SCI) (pkg SCI)
        (at 1000 800 1)
        (mirror 0) (rot 0) (nm INS10) (nmchg 0)
        (value "(hot 1 2 1)") (ref U1)
        (attrs
          (attr Note "(hot 1 2 1) (start 3 4 1)" (at 0 20 1) (tj 2) (dt 0) (fid 0) (c 0 0 0 0))
        )
        (portinst
          (placed 1) (id 10) (guid 0) (pos 1)
          (hot 0 10 1)
          (nm P1)
          (start 3.06162e-16 5 1)
          (type 4) (shape 9)
        )
      )
    )
  )
)
`,
      "utf8"
    );

    rotateSchPart(f, { ref: "U1", rot: 1 });
    assertDisplayQueryFileConsistent(f, "U1");
    const raw = fs.readFileSync(f, "utf8");
    assert.ok(raw.includes('(value "(hot 1 2 1)")'));
    assert.ok(raw.includes('(attr Note "(hot 1 2 1) (start 3 4 1)"'));
    assert.ok(raw.includes("(hot -10 0 1)"));
    assert.ok(raw.includes("(start -5 0 1)"));
  });

  it("verifies multi-pin asymmetric 8-pin device rotation follows file Y-up CCW and scene Y-down CCW", () => {
    const libPath = path.join(TMP_ROOT, "SimOpAmp8.HQSchLib");
    fs.writeFileSync(
      libPath,
      `(hqschlib (version 4) (encoding utf-8)
  (package SIMOP8 (lib ANALOG) (alpha 0) (homo 1) (fp DIP-8) (pcblib "") (refdes U)
    (cell SIMOP8
      (nview SIMOP8 (lib "")
        (bbox (p1 -20 -35 1) (p2 25 30 1))
        (pin (hot -30 -20 1) (nm OUT1) (pos 1) (start -20 -20 1) (type 2) (shape 9)
          (attrs (attr PinNumber 1 (at -25 -22 1) (tj 2) (dt 1) (fid 0)))
        )
        (pin (hot -30 -5 1) (nm IN1-) (pos 2) (start -20 -5 1) (type 0) (shape 9)
          (attrs (attr PinNumber 2 (at -25 -7 1) (tj 2) (dt 1) (fid 0)))
        )
        (pin (hot -30 10 1) (nm IN1+) (pos 3) (start -20 10 1) (type 0) (shape 9)
          (attrs (attr PinNumber 3 (at -25 8 1) (tj 2) (dt 1) (fid 0)))
        )
        (pin (hot -5 40 1) (nm GND) (pos 4) (start -5 30 1) (type 7) (shape 9)
          (attrs (attr PinNumber 4 (at -7 35 1) (tj 2) (dt 1) (fid 0)))
        )
        (pin (hot 35 15 1) (nm IN2+) (pos 5) (start 25 15 1) (type 0) (shape 9)
          (attrs (attr PinNumber 5 (at 30 13 1) (tj 2) (dt 1) (fid 0)))
        )
        (pin (hot 35 0 1) (nm IN2-) (pos 6) (start 25 0 1) (type 0) (shape 9)
          (attrs (attr PinNumber 6 (at 30 -2 1) (tj 2) (dt 1) (fid 0)))
        )
        (pin (hot 35 -15 1) (nm OUT2) (pos 7) (start 25 -15 1) (type 2) (shape 9)
          (attrs (attr PinNumber 7 (at 30 -17 1) (tj 2) (dt 1) (fid 0)))
        )
        (pin (hot 10 -45 1) (nm VCC) (pos 8) (start 10 -35 1) (type 7) (shape 9)
          (attrs (attr PinNumber 8 (at 8 -40 1) (tj 2) (dt 1) (fid 0)))
        )
        (pinnumvis 1) (pinnamerot 1) (pinnamevis 1)
      )
      (phy (pinnum 1 1) (pinnum 2 2) (pinnum 3 3) (pinnum 4 4) (pinnum 5 5) (pinnum 6 6) (pinnum 7 7) (pinnum 8 8))
    )
  )
)
`,
      "utf8"
    );

    const readPartPortinsts = (schPath: string, ref: string) => {
      const root = parseSexpr(fs.readFileSync(schPath, "utf8"));
      assert.ok(isList(root));
      const pageNode = children(children(root, "schematic")[0], "page")[0];
      const partNode = children(pageNode, "part").find((p) => p.kids[0] === ref);
      assert.ok(partNode);
      return children(partNode, "portinst").map((pi) => ({
        pos: numChild(pi, "pos", 0),
        hot: pointChild(pi, "hot")!,
        start: pointChild(pi, "start")!,
      }));
    };

    const f = tmpSch("simop8-rot");
    createEmptyHqsch({ hqsch: f, overwrite: true });
    const placed = placeSchPart(f, {
      libPath,
      part: "SIMOP8",
      x: 100,
      y: -100,
      ref: "U1",
      snap_to_grid: false,
    });
    const basePins = assertDisplayQueryFileConsistent(f, "U1");
    const basePortinsts = readPartPortinsts(f, "U1");
    assert.equal(basePortinsts.length, 8);

    // Step through rot 0 -> 1 -> 2 -> 3 -> 0
    let prevPortinsts = basePortinsts;
    let prevPins = basePins;
    for (const targetRot of [1, 2, 3, 0]) {
      const res = rotateSchPart(f, { id: placed.id, page: "PAGE1" });
      assert.equal(res.parts[0].rot, targetRot);
      const curPortinsts = readPartPortinsts(f, "U1");
      const curPins = assertDisplayQueryFileConsistent(f, "U1");
      for (let i = 0; i < 8; i++) {
        // File Y-up portinst: (x', y') = (-y, x) (normalize -0 for Object.is)
        assert.equal(curPortinsts[i].hot.x, -prevPortinsts[i].hot.y || 0);
        assert.equal(curPortinsts[i].hot.y, prevPortinsts[i].hot.x || 0);
        assert.equal(curPortinsts[i].start.x, -prevPortinsts[i].start.y || 0);
        assert.equal(curPortinsts[i].start.y, prevPortinsts[i].start.x || 0);
        // Scene Y-down relative to part center: (dx', dy') = (dy, -dx)
        const prevDx = prevPins[i].x - placed.x;
        const prevDy = prevPins[i].y - placed.y;
        const curDx = curPins[i].x - placed.x;
        const curDy = curPins[i].y - placed.y;
        assert.equal(curDx, prevDy || 0);
        assert.equal(curDy, -prevDx || 0);
      }
      prevPortinsts = curPortinsts;
      prevPins = curPins;
    }
    assert.deepEqual(prevPortinsts, basePortinsts);

    // Rotate to rot=1, wire all 8 pins with short non-overlapping orthogonal stubs, verify netlist.
    rotateSchPart(f, { ref: "U1", page: "PAGE1", rot: 1 });
    const rot1Pins = assertDisplayQueryFileConsistent(f, "U1");
    for (const pin of rot1Pins) {
      placeSchWire(f, {
        points: stubPointsForPin(pin, 20),
        net: `S_${pin.number}`,
        snap_to_grid: false,
      });
    }
    const nl = buildHqpcbNetlist(f);
    for (const pin of rot1Pins) {
      assert.deepEqual(netNodesFor(nl, `S_${pin.number}`), [`U1:${pin.number}`]);
    }

    // Rotate back to rot=0 explicitly and confirm coordinates match initial placement.
    const back = rotateSchPart(f, { ref: "U1", page: "PAGE1", rot: 0 });
    assert.equal(back.parts[0].rot, 0);
    assert.deepEqual(readPartPortinsts(f, "U1"), basePortinsts);
    assertDisplayQueryFileConsistent(f, "U1");
  });

  it("never modifies fake (hot ...)/(start ...)/(portinst ...) inside strings, nested lists, or comments", () => {
    const f = tmpSch("fake-strings");
    fs.writeFileSync(
      f,
      `(hqsch (version 4) (encoding utf-8)
  (dtype "") (pwd "") (obj SCHEMATIC) (root SCHEMATIC1)
  (dsnpath "fake.HQSch") (errmsg "")
  (pagenum 1) (loopsch "") (looppage "") (loopocc "") (loopguid 0)
  (ftable)
  (cache
    (package FAKE (lib FAKE) (alpha 0) (homo 1) (fp "") (pcblib "") (refdes U)
      (cell FAKE
        (nview FAKE (lib "")
          (bbox (p1 -10 -20 1) (p2 10 20 1))
          (pin (hot 10 -20 1) (nm "(hot 1 2 1) (start 3 4 1)") (pos 1) (start 5 -20 1) (type 4) (shape 9)
            (attrs (attr PinNumber 1 (at 8 -22 1) (tj 2) (dt 1) (fid 0)))
          )
          (pinnumvis 1) (pinnamerot 1) (pinnamevis 1)
        )
        (phy (pinnum 1 1))
      )
    )
  )
  (schematic SCHEMATIC1
    (maxid 200)
    (page PAGE1
      (sizeinfo (metric 0) (p2p 100) (h 9700) (w 15200))
      (part "U(hot 1 2 1)"
        (id 10) (guid 11) (tlast 12)
        (dev 1) (lib FAKE) (pkg FAKE)
        (at 1000 800 1)
        (mirror 0) (rot 0) (nm "(portinst (hot 5 6 1) (start 7 8 1))") (nmchg 0)
        (value "(hot 1 2 1) (start 3 4 1)") (ref "U(hot 1 2 1)")
        ; (portinst (hot 13 14 1) (start 15 16 1))
        (attrs
          (attr Note "(portinst (hot 9 10 1) (start 11 12 1))" (at 0 20 1) (tj 2) (dt 0) (fid 0) (c 0 0 0 0))
        )
        (portinst
          (placed 1) (id 10) (guid 0) (pos 1)
          (hot 10 20 1)
          (nm "(hot 1 2 1) (start 3 4 1)")
          ; (hot 17 18 1) (start 19 20 1)
          (start 5 20 1)
          (type 4) (shape 9)
          (alias
            (nm "A\\"(hot 21 22 1) (start 23 24 1)")
            (hot 25 26 1)
          )
        )
      )
    )
  )
)
`,
      "utf8"
    );

    rotateSchPart(f, { id: 10, page: "PAGE1", rot: 1 });
    const raw = fs.readFileSync(f, "utf8");
    // Real portinst hot/start rotated by +90 deg CCW in file Y-up:
    //   hot (10,20) -> (-20,10), start (5,20) -> (-20,5).
    assert.ok(raw.includes("(hot -20 10 1)"));
    assert.ok(raw.includes("(start -20 5 1)"));
    // Every fake occurrence in part name, nm, value, attrs, pin name, escaped string, nested alias, and comments stays intact.
    assert.ok(raw.includes('(part "U(hot 1 2 1)"'));
    assert.ok(raw.includes('(nm "(portinst (hot 5 6 1) (start 7 8 1))")'));
    assert.ok(raw.includes('(value "(hot 1 2 1) (start 3 4 1)")'));
    assert.ok(raw.includes('(ref "U(hot 1 2 1)")'));
    assert.ok(raw.includes("; (portinst (hot 13 14 1) (start 15 16 1))"));
    assert.ok(raw.includes('(attr Note "(portinst (hot 9 10 1) (start 11 12 1))"'));
    assert.ok(raw.includes('(nm "(hot 1 2 1) (start 3 4 1)")'));
    assert.ok(raw.includes("; (hot 17 18 1) (start 19 20 1)"));
    assert.ok(raw.includes('(nm "A\\"(hot 21 22 1) (start 23 24 1)")'));
    assert.ok(raw.includes("(hot 25 26 1)"));
    assertDisplayQueryFileConsistent(f, "U(hot 1 2 1)");
  });
});
