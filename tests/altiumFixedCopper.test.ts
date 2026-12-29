import assert from "node:assert/strict";
import test from "node:test";
import { emptyAltiumBoard, type AltiumPt } from "../src/altium/types";
import { auToMmRaw } from "../src/altium/util";
import { buildNetMaps, emptyStats } from "../src/altium/write/context";
import { writeCopper } from "../src/altium/write/copper";
import { BoardEdit } from "../src/board/boardEdit";
import { CurveMath } from "../src/geometry/curveMath";
import { buildEmptyHqpcbx } from "../src/kicad/skeleton";
import { CopperSource } from "../src/service/copper/source";
import { openHqpcbxText } from "../orm/openHqpcbxProject";

function points(coords: number[][]): AltiumPt[] {
  return coords.map(([x, y]) => ({
    xMm: auToMmRaw(x), yMm: auToMmRaw(y), isArc: false,
    cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false,
  }));
}

function roundTrip(pts: AltiumPt[], holes: AltiumPt[][] = []) {
  const src = emptyAltiumBoard(), stats = emptyStats();
  Object.assign(src.sheet, { xMm: 12.93564, yMm: 2.55634, originAu: { x: 5092771, y: 1006434 } });
  src.regions.push({ name: "fixed", altiumLayer: 1, netName: "", polyIndex: -1,
    kind: 0, boardCutout: false, keepout: false, pts, holes, arcResolutionMm: 0.00254 });
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  writeCopper({ src, edit, board: edit, copper: 2, nets: buildNetMaps(src), stats,
    compNodeByIndex: new Map(), compIdByIndex: new Map(), fontIdByKey: new Map() });
  assert.equal(stats.pourWritten, 1);
  const id = edit.rows("copper_pour")[0]!.id!;
  const db = openHqpcbxText(edit.serialize()).database!;
  try {
    const reader = new CopperSource();
    const base = reader.read(db, id).curves, actual = reader.fixed(db, id).curves;
    assert.deepEqual(actual, base);
    return { actual, notes: stats.notes };
  } finally { db.close(); }
}

test("AD005: retain the original supported arc and hole if the plot grid moves one endpoint off the circle", () => {
  const pts = points([[71826237,44939110],[73558519,44939110],[73558519,44269819],
    [73558520,44269819],[71826236,44269819],[71826237,44269819]]);
  Object.assign(pts[4]!, { isArc: true, clockwise: true, cxMm: 184.63864012,
    cyMm: 112.44534026, radiusMm: 2.20000068 });
  const hole = points([[72000000,44500000],[72100000,44500000],[72100000,44600000],[72000000,44600000]]);
  const { actual, notes } = roundTrip(pts, [hole]);
  assert.ok(notes.some(s => s.includes("copper.public_arc_mismatch")));
  assert.equal(actual[0]!.holes.length, 1);
  assert.equal(actual[0]!.outer.find(e => e.center)?.radius, 2200001);
});

test("AD022: a crossing near the closing edge must not collapse 0.224 mm² of fixed copper", () => {
  const pts = points([[13208661,21972635],[13210998,21970298],[13210998,21706742],
    [13474553,21706742],[13476474,21704821],[13208661,21972635]]);
  const { actual } = roundTrip(pts);
  assert.equal(actual.length, 1);
  const math = new CurveMath();
  assert.ok(Math.abs(math.area(actual[0]!.outer) / 1e12 - 0.22406891045) < 1e-6);
  assert.ok(math.winding(actual[0]!.outer, { x: 33600000, y: 55200000 }));
});

test("AD071: retraced bridge becomes a hole owned by the same island", () => {
  const pts = points([[0,0],[0,1000],[500,1000],[500,800],[300,800],[300,200],
    [700,200],[700,800],[500,800],[500,1000],[1000,1000],[1000,0]]);
  const { actual } = roundTrip(pts);
  assert.deepEqual(actual.map(i => i.holes.length), [1]);
  const math = new CurveMath();
  assert.equal(math.area(actual[0]!.outer), 2540 ** 2);
  assert.equal(math.area(actual[0]!.holes[0]!), -1016 * 1524);
});

test("AD047 / AD089: point contact keeps both islands, with no spurious connecting edge", () => {
  const pts = points([[0,0],[1000,0],[1000,1000],[2000,1000],[2000,2000],
    [1000,2000],[1000,1000],[0,1000]]);
  const { actual } = roundTrip(pts);
  assert.deepEqual(actual.map(i => new CurveMath().area(i.outer)), [2540 ** 2, 2540 ** 2]);
});
