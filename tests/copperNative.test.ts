import { before } from "node:test";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";
before(() => ClipperRuntime.load());
import assert from "node:assert/strict";
import { test } from "node:test";
import { CurveMath } from "../src/geometry/curveMath";
import { CurveOffset } from "../src/geometry/curveOffset";
import { RegionBool } from "../src/geometry/regionBool";
import { RegionCheck } from "../src/geometry/regionCheck";
import { BoxIndex } from "../src/geometry/boxIndex";
import { CLIP_CHORD_DBU, ClipRegionBool } from "../src/geometry/clipRegionBool";
import { CopperRingCodec } from "../src/board/copper/ringCodec";
import { CopperNativeRun } from "../src/board/copper/nativeRun";
import { OrdinaryCopper } from "../src/board/copper/ordinaryCopper";
import { CopperPadShape } from "../src/board/copper/padShape";
import { ThermalShape } from "../src/board/copper/thermalShape";
import type { CurveSet } from "../src/geometry/curveTypes";

const math = new CurveMath(), bool = new RegionBool(), offset = new CurveOffset();
test("AD octagons match Gerber D107 and rotate the chamfered rectangle about the pad center", () => {
  const shape = new CopperPadShape();
  const pad = { isAltium: true, x: 80137000, y: 111125000, w: 1574800, h: 1574800, angle: -270, shape: "octagon" };
  const vertices = (p: typeof pad) => shape.build(p)[0].outer.map(({ a }) =>
    [Math.round(a.x - p.x), Math.round(a.y - p.y)]);
  // AD089 J2.1 顶层 Gerber 的 OCTAGOND107 宏，局部坐标换算为 DBU。
  assert.deepEqual(vertices(pad).sort(), [
    [-393700,-787400],[393700,-787400],[787400,-393700],[787400,393700],
    [393700,787400],[-393700,787400],[-787400,393700],[-787400,-393700],
  ].sort());
  const wide = { ...pad, shape: "octagonal", w: 3000000, h: 2000000, angle: 0 };
  assert.deepEqual(vertices(wide), [
    [-1000000,-1000000],[1000000,-1000000],[1500000,-500000],[1500000,500000],
    [1000000,1000000],[-1000000,1000000],[-1500000,500000],[-1500000,-500000],
  ]);
  assert.deepEqual(vertices({ ...wide, angle: 30 })[0], [-1366025,-366025]);
  assert.deepEqual(vertices({ ...wide, w: wide.h, h: wide.w, angle: 90 }).sort(), vertices(wide).sort());
});

test("AD octagon thermal clearance is measured normal to the original chamfer", () => {
  const shape = { isAltium: true, x: 0, y: 0, w: 2000000, h: 2000000, angle: 0, shape: "octagon" };
  const body = new CopperPadShape().build(shape);
  const isolation = new ThermalShape(new ClipRegionBool()).expand({
    ...shape, shape, id: "J2.1", body, center: { x: 0, y: 0 }, gap: 200000,
    width: 100000, pattern: "ortho", min: 2, max: 4,
  }, 0);
  // 斜边 x+y=1500000，沿法向外扩 0.2 mm。
  const boundary = 750000 + 200000 / Math.SQRT2;
  for (const d of [-2000, 2000]) {
    assert.equal(math.contains(isolation, { x: boundary + d, y: boundary + d }), d < 0);
  }
});

test("V5 octagon uses the larger dimension and rounds the radius before rotating vertices", () => {
  const shape = new CopperPadShape();
  const pad = { x: 100, y: 200, w: 80, h: 40, angle: 0, shape: "octagon" };
  const [region] = shape.build(pad);
  assert.deepEqual(region.outer.map(({ a }) => [a.x, a.y]),
    [[140, 216], [116, 240], [84, 240], [60, 216], [60, 184], [84, 160], [116, 160], [140, 184]]);
  assert.deepEqual(shape.build({ ...pad, shape: "octagonal", w: 40, h: 80 }), [region]);
  assert.deepEqual(shape.build({ ...pad, h: 80 }), [region]);
  assert.deepEqual(shape.build({ ...pad, angle: 15 })[0].outer[0].a, { x: 143, y: 206 });
});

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
    assert.ok(Math.abs(area(result) - expected) <= 6000000 * CLIP_CHORD_DBU / 2);
    assert.ok(result[0].outer.every(edge => !edge.center));
  }
});

test("planar pad construction translates rotated ovals and rounded rectangles", () => {
  const planar = new CopperPadShape(new ClipRegionBool());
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

test("box index returns all touching candidates in original order", () => {
  const boxes = Array.from({ length: 80 }, (_, i) => ({ minX: i * 10, maxX: i * 10 + 10,
    minY: i % 4 * 10, maxY: i % 4 * 10 + 10 }));
  const index = new BoxIndex(boxes);
  for (let x = 0; x < 800; x += 17) for (let y = 0; y < 40; y += 10) {
    const query = { minX: x, maxX: x + 10, minY: y, maxY: y + 10 };
    const expected = boxes.flatMap((box, i) => box.minX <= query.maxX && box.maxX >= query.minX &&
      box.minY <= query.maxY && box.maxY >= query.minY ? [i] : []);
    assert.deepEqual(index.query(query), expected);
  }
});

test("derived crossings retry from the plan and persistent crossings fail closed", t => {
  const plan = { base: rect(0, 0, 1000000, 1000000), board: [], obstacles: [], tracks: [], minWidth: 0 };
  const publish = OrdinaryCopper.prototype.publish;
  let failures = 2;
  const stub = t.mock.method(OrdinaryCopper.prototype, "publish", function (this: OrdinaryCopper) {
    if (failures-- <= 0) return publish.call(this);
    return [...rect(100000, 100000, 400000, 400000), ...rect(300000, 300000, 400000, 400000)];
  });
  const result = new CopperNativeRun().run(plan);
  assert.equal(result.report.chord_error_dbu, 50);
  assert.equal(result.curves.length, 1);
  assert.equal(stub.mock.callCount(), 3);
  failures = 10;
  assert.throws(() => new CopperNativeRun().run(plan), /geom.ring_self_intersection/);
  assert.equal(stub.mock.callCount(), 6);
});

test("expanded obstacles are reused only for matching geometry and clearance", () => {
  class CountingBool extends ClipRegionBool {
    count = 0;
    offset(set: CurveSet, delta: number) { if (delta > 0) this.count++; return super.offset(set, delta); }
  }
  const bool = new CountingBool(), engine = new CopperNativeRun(bool);
  const obstacle = { curves: rect(300000, 300000, 500000, 500000), clearance: 50000 };
  const plan = { base: rect(0, 0, 1000000, 1000000), board: [], tracks: [], minWidth: 0 };
  const first = engine.run({ ...plan, obstacles: [obstacle] });
  const again = engine.run({ ...plan, obstacles: [obstacle] });
  // 无热桥时只展开带 guard 的障碍，省去未使用的物理审核偏移。
  assert.equal(bool.count, 1);
  assert.deepEqual(again.curves, first.curves);
  const changed = engine.run({ ...plan, obstacles: [{ ...obstacle, clearance: 90000 }] });
  assert.equal(bool.count, 2);
  assert.equal(math.contains(first.curves, { x: 220000, y: 400000 }), true);
  assert.equal(math.contains(changed.curves, { x: 220000, y: 400000 }), false);
});

test("island connectivity uses local anchors while keeping edge-touch isolated", () => {
  const engine = new CopperNativeRun();
  const anchors = Array.from({ length: 50 }, (_, i) => rect(5000000 + i * 500000, 0, 100000, 100000)).flat();
  anchors.push(...rect(100000, 100000, 200000, 200000), ...rect(3000000, 0, 100000, 100000));
  const result = engine.run({ base: [...rect(0, 0, 1000000, 1000000), ...rect(2000000, 0, 1000000, 1000000)],
    board: [], obstacles: [], tracks: [], minWidth: 0, anchors });
  assert.equal(result.report.islands?.connected, 1);
  assert.equal(result.report.islands?.isolated, 1);
});

test("distant obstacles are skipped while clearance reaching the copper is retained", () => {
  const base = rect(0, 0, 1000000, 1000000);
  const near = { curves: rect(1100000, 300000, 1200000, 700000), clearance: 200000 };
  const far = { curves: rect(3000000, 300000, 3100000, 700000), clearance: 200000 };
  const engine = new CopperNativeRun();
  const plan = { base, board: [], tracks: [], minWidth: 0 };
  const expected = engine.run({ ...plan, obstacles: [near] });
  const actual = engine.run({ ...plan, obstacles: [near, far] });
  assert.deepEqual(actual.curves, expected.curves);
  assert.equal(math.contains(actual.curves, { x: 950000, y: 500000 }), false);
});

test("600 isolated clearance holes remain line rings after Clipper2 WASM clipping", t => {
  const obstacles = Array.from({ length: 600 }, (_, i) => ({
    curves: [{ outer: math.circle({ x: 1000000 + i % 30 * 1000000, y: 1000000 + Math.floor(i / 30) * 1000000 }, 125000), holes: [] }],
    clearance: 200000,
  }));
  const result = new CopperNativeRun().run({ base: rect(0, 0, 31000000, 21000000), board: [], obstacles, tracks: [], minWidth: 0 });
  assert.equal(result.curves.length, 1);
  assert.equal(result.curves[0].holes.length, 600);
  assert.ok(result.curves[0].holes.every(hole => hole.length > 8 && hole.every(edge => !edge.center)));
  assert.equal(result.report.native_arcs, 0);
  assert.equal(result.report.offset_mode, "typescript_clipper2_wasm");
  t.diagnostic(`600-hole Clipper2 WASM compute: ${result.report.elapsed_ms.toFixed(1)} ms`);
});

test("Clipper2 WASM repour keeps thermal spokes, checks connections and leaves isolation between spokes", () => {
  const center = { x: 2000000, y: 2000000 };
  const pad = {
    id: "71", center, body: [{ outer: math.circle(center, 500000), holes: [] }],
    w: 1000000, h: 1000000, gap: 200000, width: 100000, angle: 0,
    pattern: "ortho" as const, min: 4, max: 4,
  };
  const plan = { base: rect(0, 0, 4000000, 4000000), board: [], tracks: [], minWidth: 200000, thermals: [pad] };
  const engine = new CopperNativeRun();
  const result = engine.run({ ...plan, obstacles: [] });
  assert.deepEqual(result.report.thermal, [{ source: "71", count: 4, min: 4, max: 4, ok: true }]);
  assert.ok(math.contains(result.curves, { x: 2600000, y: 2000000 }));
  assert.equal(math.contains(result.curves, { x: 2420000, y: 2420000 }), false);
  assert.ok(result.curves.every(region => [region.outer, ...region.holes].every(ring => ring.every(edge => !edge.center))));
  const blocked = engine.run({
    ...plan, obstacles: [{ curves: rect(2510000, 1900000, 400000, 200000), clearance: 0 }],
  });
  assert.deepEqual(blocked.report.thermal, [{ source: "71", count: 0, min: 4, max: 4, ok: false }]);
  const narrowed = engine.run({
    ...plan, minWidth: 0, obstacles: [{ curves: rect(2550000, 2030000, 50000, 70000), clearance: 0 }],
  });
  assert.deepEqual(narrowed.report.thermal, [{ source: "71", count: 0, min: 4, max: 4, ok: false }]);
  assert.equal(math.contains(narrowed.curves, { x: 2600000, y: 2000000 }), false);

  // 连接不足撤回整组；过浅的既有铜不能作为接入窗。
  const shallowLanding = engine.run({
    ...plan, minWidth: 0, obstacles: [{ curves: rect(2700350, 1900000, 150000, 200000), clearance: 0 }],
  });
  assert.deepEqual(shallowLanding.report.thermal, [{ source: "71", count: 0, min: 4, max: 4, ok: false }]);

  const filtered = engine.run({
    ...plan, base: [...plan.base, ...rect(5000000, 0, 1000000, 1000000)],
    obstacles: [], islandMinArea: 0,
  });
  assert.equal(filtered.curves.length, 1);
  assert.equal(filtered.report.islands?.removed, 1);
  assert.deepEqual(filtered.report.thermal, result.report.thermal);
});

test("AD neck removal trims the closed end between clearances without widening the rule or severing a contact", () => {
  const engine = new CopperNativeRun(), clip = new ClipRegionBool();
  const plan = { base: rect(-1500000, 0, 3000000, 1600000), board: [], tracks: [], minWidth: 127000,
    obstacles: [[-500000, 500000], [500000, 500000], [0, 0]].map(([x,y]) =>
      ({ curves: [{ outer: math.circle({x,y}, 150000), holes: [] }], clearance: 254000 })) };
  const plain = engine.run(plan).curves;
  const neck = engine.run({ ...plan, altiumRemoveNecks: true });
  const tip = rect(-10000, 440000, 20000, 20000);
  assert.equal(neck.report.min_width_dbu, 127000);
  assert.equal(neck.curves.length, 1);
  assert.ok(clip.run("intersection", plain, tip).length);
  assert.equal(clip.run("intersection", neck.curves, tip).length, 0);
  assert.equal(clip.run("difference", neck.curves, plain).length, 0);
  const anchored = engine.run({ ...plan, altiumRemoveNecks: true, anchors: tip, islandMinArea: 0 });
  assert.ok(clip.run("intersection", anchored.curves, tip).length);
  const limit = Math.floor((area(plain) + area(neck.curves)) / 2);
  const filtered = { ...plan, altiumRemoveNecks: true, minPolygonArea: limit };
  assert.equal(engine.run(filtered).curves.length, 0);
  const root = rect(-50000, 1200000, 100000, 100000);
  assert.deepEqual(engine.run({ ...filtered, anchors: root }).curves, plain);
  assert.equal(engine.run({ ...filtered, anchors: root, minPolygonArea: Math.ceil(area(plain)) + 1 }).curves.length, 0);
  const corridor = { ...plan, obstacles: [], base: rect(0, 0, 2000000, 160000) };
  assert.deepEqual(engine.run({ ...corridor, altiumRemoveNecks: true }).curves, engine.run(corridor).curves);
});

test("a whole connected AD rectangle at the nominal area limit keeps the checked inset copper only", () => {
  const engine = new CopperNativeRun();
  const plan = { altium: true, base: rect(0, 0, 635000, 2540000), board: [], tracks: [], obstacles: [],
    minWidth: 152400, altiumRemoveNecks: true, anchors: rect(50000, 50000, 300000, 300000) };
  const limit = { ...plan, minPolygonArea: 635000 * 2540000 };
  const raw = engine.run(plan).curves;
  assert.equal(raw.length, 1);
  assert.ok(Math.abs(math.area(raw[0].outer)) < limit.minPolygonArea);
  assert.deepEqual(engine.run(limit).curves, raw);
  assert.equal(engine.run({ ...limit, minPolygonArea: limit.minPolygonArea + 1 }).curves.length, 0);
  assert.equal(engine.run({ ...limit, altium: false }).curves.length, 0);
  assert.equal(engine.run({ ...limit, anchors: [] }).curves.length, 0);
  assert.equal(engine.run({ ...limit, obstacles: [{ curves: rect(0, 2000000, 500000, 800000), clearance: 0 }] }).curves.length, 0);
});

test("same-net ACTUAL connects an island only with positive copper overlap, never across holes", () => {
  const engine = new CopperNativeRun(), plan = { base: rect(0, 0, 500000, 500000), board: [], tracks: [],
    obstacles: [], minWidth: 0, islandMinArea: 0 };
  const peer = rect(-1000000, -1000000, 3000000, 3000000);
  assert.equal(engine.run({ ...plan, connectedCopper: peer }).curves.length, 1);
  const hole = math.reverseRing(rect(-50000, -50000, 600000, 600000)[0].outer);
  assert.equal(engine.run({ ...plan, connectedCopper: [{ ...peer[0], holes: [hole] }] }).curves.length, 0);
  assert.equal(engine.run({ ...plan, connectedCopper: rect(500000, 0, 500000, 500000) }).curves.length, 0);
  assert.equal(engine.run({ ...plan, connectedCopper: peer, minPolygonArea: 1e12 }).curves.length, 0);
});

test("AD outer area threshold removes small connected islands, preserves holes and keeps equality", () => {
  const engine = new CopperNativeRun();
  const large = rect(0, 0, 2000000, 2000000);
  large[0].holes.push(math.reverseRing(rect(200000, 200000, 1600000, 1600000)[0].outer));
  const plan = { base: [...large, ...rect(3000000, 0, 1000000, 1000000)], board: [], tracks: [],
    minWidth: 0, obstacles: [], anchors: rect(3200000, 100000, 100000, 100000) };
  const base = engine.run(plan);
  assert.equal(base.report.islands?.connected, 1);
  const threshold = Math.abs(math.area(base.curves.find(r => r.holes.length)!.outer));
  const result = engine.run({ ...plan, minPolygonArea: threshold });
  assert.equal(result.curves.length, 1);
  assert.equal(result.curves[0].holes.length, 1);
  assert.equal(result.report.islands?.removed, 1);
  assert.equal(engine.run({ ...plan, minPolygonArea: threshold + 1 }).curves.length, 0);
  assert.equal(engine.run({ ...plan, minPolygonArea: threshold, islandMinArea: 0 }).curves.length, 0);
});

test("Clipper2 WASM island diagnostics distinguish copper contact from an edge touch and preserve both islands", () => {
  const connected = rect(0, 0, 1000000, 1000000);
  const isolated = rect(2000000, 0, 1000000, 1000000);
  const plan = {
    base: [...connected, ...isolated], board: [], tracks: [], obstacles: [], minWidth: 0,
    anchors: [...rect(100000, 100000, 200000, 200000), ...rect(3000000, 0, 100000, 100000)],
  };
  const engine = new CopperNativeRun();
  const result = engine.run(plan);
  assert.equal(result.curves.length, 2);
  assert.deepEqual(result.report.islands, {
    connected: 1, isolated: 1, regions: [{ index: 0, connected: true }, { index: 1, connected: false }],
  });
  assert.equal(engine.run({ ...plan, islandMinArea: 0 }).curves.length, 1);
  const actualArea = area([result.curves[1]]);
  assert.equal(engine.run({ ...plan, islandMinArea: actualArea }).curves.length, 2);
  assert.equal(engine.run({ ...plan, islandMinArea: actualArea + 1 }).curves.length, 1);
});
