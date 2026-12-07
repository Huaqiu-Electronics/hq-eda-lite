import assert from "node:assert/strict";
import { test } from "node:test";
import { CurveMath } from "../src/geometry/curveMath";
import { CurveOffset } from "../src/geometry/curveOffset";
import { RegionBool } from "../src/geometry/regionBool";
import { RegionCheck } from "../src/geometry/regionCheck";
import { TURF_CHORD_DBU, TurfRegionBool } from "../src/geometry/turfRegionBool";
import { CopperRingCodec } from "../src/board/copper/ringCodec";
import { CopperNativeRun } from "../src/board/copper/nativeRun";
import { CopperPadShape } from "../src/board/copper/padShape";
import type { CurveSet } from "../src/geometry/curveTypes";

const math = new CurveMath(), bool = new RegionBool(), offset = new CurveOffset();
function rect(x: number, y: number, w: number, h: number): CurveSet {
  return [{ outer: math.lines([{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }]), holes: [] }];
}
function area(set: CurveSet) { return set.reduce((sum, r) => sum + math.area(r.outer) + r.holes.reduce((s, h) => s + math.area(h), 0), 0); }

test("native line/arc Boolean retains analytic circular holes and intersecting arcs", () => {
  const circle: CurveSet = [{ outer: math.circle({ x: 500000, y: 500000 }, 125000), holes: [] }];
  const result = bool.run("difference", rect(0, 0, 1000000, 1000000), circle);
  assert.equal(result.length, 1);
  assert.equal(result[0].holes.length, 1);
  assert.equal(result[0].holes[0].length, 2);
  assert.ok(result[0].holes[0].every(edge => edge.center));
  assert.ok(Math.abs(area(result) - (1e12 - Math.PI * 125000 ** 2)) < 1);
  const second: CurveSet = [{ outer: math.circle({ x: 625000, y: 500000 }, 125000), holes: [] }];
  const lens = bool.run("intersection", circle, second);
  const expected = 125000 ** 2 * (2 * Math.acos(0.5) - Math.sqrt(3) / 2);
  assert.ok(Math.abs(area(lens) - expected) < 1);
  new RegionCheck().normalize(lens);
  assert.ok(Math.abs(area(bool.run("union", circle, second)) + area(lens) - 2 * Math.PI * 125000 ** 2) < 1);
});

test("native Boolean handles coincident, tangent, shared and nested boundaries", () => {
  const a = rect(0, 0, 10000, 10000), b = rect(10000, 0, 10000, 10000);
  assert.equal(area(bool.run("union", a, b)), 200000000);
  assert.deepEqual(bool.run("intersection", a, b), []);
  assert.deepEqual(bool.run("difference", a, a), []);
  assert.equal(area(bool.run("union", a, a)), area(a));
  const disks = [0, 20000].map(x => ({ outer: math.circle({ x, y: 0 }, 10000), holes: [] }));
  assert.deepEqual(bool.run("intersection", [disks[0]], [disks[1]]), []);
  assert.equal(bool.run("union", [disks[0]], [disks[1]]).length, 2);
  const donut = bool.run("difference", rect(0, 0, 100000, 100000), rect(10000, 10000, 80000, 80000));
  assert.equal(bool.run("union", donut, rect(20000, 20000, 10000, 10000)).length, 2);
});

test("native offset preserves round joins, erodes collapsed material and opens narrow necks", () => {
  const grown = offset.run(rect(0, 0, 1000000, 1000000), 125000);
  assert.equal(grown[0].outer.filter(edge => edge.center).length, 4);
  assert.ok(Math.abs(area(grown) - (1e12 + 4e6 * 125000 + Math.PI * 125000 ** 2)) < 1);
  assert.deepEqual(offset.run(rect(0, 0, 100, 100), -100), []);
  const outline = [[0,0],[4000000,0],[4000000,1900000],[6000000,1900000],[6000000,0],[10000000,0],
    [10000000,4000000],[6000000,4000000],[6000000,2100000],[4000000,2100000],[4000000,4000000],[0,4000000]];
  const opened = offset.opening([{ outer: math.lines(outline.map(([x, y]) => ({ x, y }))), holes: [] }], 500000);
  assert.equal(opened.length, 2);
  new RegionCheck().normalize(opened);
});

test("PCBRING1 round trips integer points and rejects corruption or unsafe integers", () => {
  const codec = new CopperRingCodec(), points = [{ x: -123, y: 2 }, { x: 99999999999, y: 7 }, { x: 5, y: 6 }];
  const bytes = codec.encode(points);
  assert.equal(bytes.toString("ascii", 0, 8), "PCBRING1");
  assert.deepEqual(codec.decode(bytes), points);
  assert.deepEqual(codec.decode("\\b" + bytes.toString("base64") + " "), points);
  bytes[30] ^= 1;
  assert.throws(() => codec.decode(bytes), /checksum/);
  assert.throws(() => codec.encode([{ x: Number.MAX_SAFE_INTEGER + 1, y: 0 }, ...points]), /range/);
});

test("offset removes collapsed holes and topology rejects crossing or nested voids", () => {
  const donut = bool.run("difference", rect(0, 0, 100000, 100000), rect(49950, 49950, 100, 100));
  assert.equal(offset.run(donut, 100)[0].holes.length, 0);
  assert.throws(() => new RegionCheck().normalize([{ outer: rect(0, 0, 10000, 10000)[0].outer,
    holes: [rect(5000, 5000, 10000, 1000)[0].outer] }]), /rings_intersect/);
  assert.throws(() => new RegionCheck().normalize([{ outer: rect(0, 0, 10000, 10000)[0].outer,
    holes: [rect(1000, 1000, 8000, 8000)[0].outer, rect(2000, 2000, 1000, 1000)[0].outer] }]), /holes_overlap/);
});

test("native Boolean membership and area obey an independent circular/rectangular oracle", () => {
  // 固定序列使失败可复现；期望值直接使用圆方程和矩形不等式，不复用 winding。
  for (let i = 0; i < 40; i++) {
    const cx = 17000 + (i * 7919) % 80000, cy = -5000 + (i * 1543) % 100000, radius = 10000 + i * 739;
    const disk = [{ outer: math.circle({ x: cx, y: cy }, radius), holes: [] }];
    const rectangle = rect(0, 0, 100000, 90000);
    const union = bool.run("union", rectangle, disk), intersect = bool.run("intersection", rectangle, disk);
    const difference = bool.run("difference", rectangle, disk);
    assert.ok(Math.abs(area(union) + area(intersect) - area(rectangle) - Math.PI * radius ** 2) < 0.05);
    assert.ok(Math.abs(area(difference) + area(intersect) - area(rectangle)) < 0.05);
    for (let j = 0; j < 60; j++) {
      const p = { x: -20000 + (j * 23713) % 150000, y: -20000 + (j * 6779) % 140000 };
      const l = p.x > 0 && p.x < 100000 && p.y > 0 && p.y < 90000;
      const r = Math.hypot(p.x - cx, p.y - cy) < radius;
      assert.equal(math.contains(union, p), l || r, `union case=${i} point=${j}`);
      assert.equal(math.contains(intersect, p), l && r, `intersection case=${i} point=${j}`);
      assert.equal(math.contains(difference, p), l && !r, `difference case=${i} point=${j}`);
    }
  }
});

test("rotated oval and rounded rectangle pads retain dimensions within the chord tolerance", () => {
  const shape = new CopperPadShape();
  for (const kind of ["oval", "rounded_rectangle"]) {
    const result = shape.build({ x: 0, y: 0, w: 2000000, h: 1000000, angle: 37, shape: kind, radius: 200000 });
    new RegionCheck().normalize(result);
    const expected = kind === "oval" ? 1e12 + Math.PI * 500000 ** 2 : 2e12 - (4 - Math.PI) * 200000 ** 2;
    assert.ok(Math.abs(area(result) - expected) <= 6000000 * TURF_CHORD_DBU / 2);
    assert.ok(result[0].outer.every(edge => !edge.center));
  }
});

test("planar pad construction translates rotated ovals and rounded rectangles", () => {
  const planar = new CopperPadShape(new TurfRegionBool());
  for (const shape of ["oval", "rounded_rectangle"]) {
    const pad = { x: 3000000, y: -2000000, w: 2000000, h: 1000000, angle: 37, shape, radius: 200000 };
    const curves = new RegionCheck().normalize(planar.build(pad));
    const reference = planar.build({ ...pad, x: 0, y: 0 });
    assert.ok(curves[0].outer.every(edge => !edge.center));
    assert.ok(curves[0].outer.length > 8);
    const expected = math.ringBox(reference[0].outer), actual = math.ringBox(curves[0].outer);
    assert.ok(Math.abs(actual.minX - (expected.minX + pad.x)) < 1e-6);
    assert.ok(Math.abs(actual.maxY - (expected.maxY + pad.y)) < 1e-6);
  }
});

test("a circular clearance merged with a rectangular keepout retains its mixed boundary", () => {
  const center = { x: 2000000, y: 2000000 };
  const result = new CopperNativeRun().run({
    base: rect(0, 0, 5000000, 5000000), board: [], tracks: [], minWidth: 0,
    obstacles: [
      { curves: [{ outer: math.circle(center, 500000), holes: [] }], clearance: 200000 },
      { curves: rect(2500000, 1900000, 500000, 200000), clearance: 0 },
    ],
  });
  assert.equal(result.curves[0].holes.length, 1);
  assert.ok(result.curves[0].holes[0].every(edge => !edge.center));
  assert.equal(math.contains(result.curves, { x: 2900000, y: 2000000 }), false);
});

test("600 isolated clearance holes recover two arcs each after Turf clipping", t => {
  const obstacles = Array.from({ length: 600 }, (_, i) => ({
    curves: [{ outer: math.circle({ x: 1000000 + i % 30 * 1000000, y: 1000000 + Math.floor(i / 30) * 1000000 }, 125000), holes: [] }],
    clearance: 200000,
  }));
  const result = new CopperNativeRun().run({ base: rect(0, 0, 31000000, 21000000), board: [], obstacles, tracks: [], minWidth: 0 });
  assert.equal(result.curves.length, 1);
  assert.equal(result.curves[0].holes.length, 600);
  assert.ok(result.curves[0].holes.every(hole => hole.length === 2 && hole.every(edge => edge.center)));
  assert.equal(result.report.native_arcs, 1200);
  assert.equal(result.report.offset_mode, "typescript_turf");
  t.diagnostic(`600-hole Turf compute: ${result.report.elapsed_ms.toFixed(1)} ms`);
});
