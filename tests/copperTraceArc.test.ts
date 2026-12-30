import assert from "node:assert/strict";
import { before, test } from "node:test";
import { CopperCurveCodec } from "../src/board/copper/curveCodec";
import { CopperGeometry } from "../src/board/copper/copperGeometry";
import { CurveMath } from "../src/geometry/curveMath";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";
import { checkEngineeringOutput } from "../src/geometry/engineeringOutput";
import { engineeringRound, engineeringArcCount, ENGINEERING_GUARD_DBU } from "../src/geometry/engineeringPrecision";
import { RegionCheck } from "../src/geometry/regionCheck";
import { RegionNormalize } from "../src/geometry/regionNormalize";

before(() => ClipperRuntime.load());
const codec = new CopperCurveCodec(), math = new CurveMath();
test("AD quantized short arcs use the chord only within the source radius error budget", () => {
  const row = { segment_type: 2, x1_mm: 916566080, y1_mm: 382254000, x2_mm: 916569301, y2_mm: 382254002,
    cx_mm: 916567690, cy_mm: 382254001, radius_mm: 2540000, clockwise: 0 };
  assert.deepEqual(codec.edge(row, true), { a: { x: row.x1_mm, y: row.y1_mm }, b: { x: row.x2_mm, y: row.y2_mm } });
  assert.ok(codec.edge({ ...row, radius_mm: 500000 }, true).center);
  assert.ok(codec.edge({ ...row, cy_mm: row.cy_mm + 2 }, true).center);
});

test("AD input resolves retraced boundaries without changing stored segments or accepting invalid outputs", () => {
  const points = [[0, 0], [10000, 0], [10000, 10000], [0, 10000], [0, 5000], [100, 5100], [-100, 5100]];
  const segments = points.map(([x1, y1], i) => {
    const [x2, y2] = points[(i + 1) % points.length];
    return { segment_type: 1, x1, y1, x2, y2 };
  });
  const data = [[{ role: 1, segments }]], before = structuredClone(data);
  assert.throws(() => codec.sourceRegions(data, () => "kicad"), /self_intersection/);
  assert.throws(() => codec.regions(data, true), /self_intersection/);
  const resolved = codec.sourceRegions(data, () => "altium");
  assert.ok(math.contains(resolved, { x: 5000, y: 5000 }));
  assert.deepEqual(data, before);
});

test("AD point-touching triangular void preserves the boundary and excluded area", () => {
  // YYIOP-3.0, translated to local integer coordinates.
  const points = [[1640841,2719466], [3841400,2719466], [3841400,5633781], [3841400,6866316],
    [3841398,8422909], [3841398,8935781], [3513316,8935781], [2835982,8941072],
    [3173586,8938433], [2841273,8935781], [2835982,8941072], [2404182,8935781],
    [2398891,8941072], [2206275,8184576], [1640841,7997375]];
  const segments = points.map(([x1, y1], i) => {
    const [x2, y2] = points[(i + 1) % points.length];
    return { segment_type: 1, x1, y1, x2, y2 };
  });
  const data = [[{ role: 1, segments }]];
  assert.throws(() => codec.regions(data), /ring_self_intersection/);
  const material = codec.sourceRegions(data, () => "altium");
  assert.equal(material.length, 1);
  const { outer, holes } = material[0];
  assert.equal(math.area(outer) + holes.reduce((sum, hole) => sum + math.area(hole), 0),
    (26265588620973 - 1772299815) / 2);
  assert.ok(!math.contains(material, { x: 2900000, y: 8938000 }));
  assert.ok(math.contains(material, { x: 2900000, y: 8935000 }));
  const plan = { base: material, board: [], obstacles: [], tracks: [], minWidth: 0 };
  const geometry = new CopperGeometry();
  assert.throws(() => geometry.run({ ...plan, base: [{ outer, holes }] }), /ring_self_intersection/);
  const filled = geometry.run(structuredClone(plan)).curves;
  assert.ok(!math.contains(filled, { x: 2900000, y: 8938000 }));
  assert.ok(math.contains(filled, { x: 2900000, y: 8000000 }));
});

const arc = { segment_type: 2, x1_mm: 7000000, y1_mm: 5000000, x2_mm: 5000000, y2_mm: 7000000,
  cx_mm: 6414214, cy_mm: 6414214, radius_mm: 2000000, clockwise: 0 };

test("copper decodes trace midpoint arcs and retains center-based contour arcs", () => {
  const edge = codec.edge(arc, true);
  assert.ok(math.distance(edge.center, { x: 5000000, y: 5000000 }) < 3);
  assert.ok(Math.abs(edge.radius - 2000000) < 3);
  assert.ok(math.distance(math.at(edge, 0.5), { x: arc.cx_mm, y: arc.cy_mm }) < 1);
  const reversed = codec.edge({ ...arc, x1_mm: arc.x2_mm, y1_mm: arc.y2_mm, x2_mm: arc.x1_mm, y2_mm: arc.y1_mm }, true);
  assert.equal(reversed.clockwise, true);
  const centered = { ...arc, cx_mm: 5000000, cy_mm: 5000000 };
  assert.deepEqual(codec.edge(centered, true).center, { x: 5000000, y: 5000000 });
  assert.deepEqual(codec.edge({ segment_type: 2, x1: 7, y1: 5, x2: 5, y2: 7, cx: 5, cy: 5, radius: 2, sweep_angle_deg: 90 }).center, { x: 5, y: 5 });
});

test("trace midpoint decoding handles major arcs, full circles and rejects collinear points", () => {
  const major = codec.edge({ ...arc, cx_mm: 3000000, cy_mm: 5000000 }, true);
  assert.ok(Math.abs(math.sweep(major)) > Math.PI);
  const full = codec.edge({ ...arc, x2_mm: 7000000, y2_mm: 5000000, cx_mm: 3000000, cy_mm: 5000000 }, true);
  assert.deepEqual(full.center, { x: 5000000, y: 5000000 });
  assert.equal(full.radius, 2000000);
  assert.throws(() => codec.edge({ ...arc, cx_mm: 6000000, cy_mm: 6000000 }, true), /native_track_support/);
});

test("midpoint trace arcs produce the same copper clearance as their center representation", () => {
  const geometry = new CopperGeometry();
  const base = [{ outer: math.lines([{ x: 0, y: 0 }, { x: 10000000, y: 0 },
    { x: 10000000, y: 10000000 }, { x: 0, y: 10000000 }]), holes: [] }];
  const fill = (row: typeof arc) => geometry.run({ base, board: [], obstacles: [], minWidth: 0,
    tracks: [geometry.track({ ...row, width_dbu: 200000, clearanceDbu: 200000 })] }).curves;
  const midpoint = fill(arc), center = fill({ ...arc, cx_mm: 5000000, cy_mm: 5000000 });
  for (const point of [{ x: 6414214, y: 6414214 }, { x: 5000000, y: 5000000 }, { x: 7000000, y: 5000000 }])
    assert.equal(math.contains(midpoint, point), math.contains(center, point));
  assert.equal(math.contains(midpoint, { x: 6414214, y: 6414214 }), false);
  assert.equal(math.contains(midpoint, { x: 5000000, y: 5000000 }), true);
});

test("engineering publication accepts shared endpoints without changing values; BASE remains strict", () => {
  const material = [{ outer: math.lines([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 },
    { x: 5, y: 5 }, { x: 0, y: 10 }, { x: -5, y: 5 }, { x: 5, y: 5 }]), holes: [] }];
  const original = structuredClone(material);
  assert.equal(checkEngineeringOutput(material), material);
  assert.deepEqual(material, original);
  assert.throws(() => new RegionCheck().normalize(material), /ring_self_intersection/);
  const segments = material[0].outer.map(({a,b}, seq_no) =>
    ({ seq_no, segment_type: 1, x1: a.x, y1: a.y, x2: b.x, y2: b.y }));
  assert.deepEqual(codec.regions([[{ role: 1, segments }]], true), material);
});

test("V5 input normalization removes zero lines and fits arc support within the curve budget", () => {
  const normalizer = new RegionNormalize();
  const rectangle = math.lines([{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }]);
  rectangle.push({ a: { x: 0, y: 0 }, b: { x: 0, y: 0 } });
  const cleaned = normalizer.clean(rectangle);
  assert.equal(cleaned.length, 4);
  assert.doesNotThrow(() => new RegionCheck().ring(cleaned));

  const supported = normalizer.clean([
    { a: { x: 0, y: 0 }, b: { x: 1000, y: 0 } },
    { a: { x: 1000, y: 0 }, b: { x: 1000, y: 1000 }, center: { x: 991, y: 500 }, radius: 500, clockwise: false },
    { a: { x: 1000, y: 1000 }, b: { x: 0, y: 1000 } },
    { a: { x: 0, y: 1000 }, b: { x: 0, y: 0 } },
  ]);
  assert.doesNotThrow(() => new RegionCheck().ring(supported));
  assert.ok(Math.abs(math.distance(supported[1].a, supported[1].center!) - supported[1].radius!) <= 2);
  assert.ok(Math.abs(math.distance(supported[1].b, supported[1].center!) - supported[1].radius!) <= 2);
});

test("engineering publication rejects overlap, crossing, fractional coordinates and invalid holes", () => {
  const material = (points: { x: number; y: number }[]) => [{ outer: math.lines(points), holes: [] }];
  assert.throws(() => checkEngineeringOutput(material([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 5, y: 0 }, { x: 5, y: 10 }])), /overlapping/);
  assert.throws(() => checkEngineeringOutput(material([{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }, { x: 8, y: 0 }])), /self_intersection/);
  assert.throws(() => checkEngineeringOutput(material([{ x: 0.2, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 10 }])), /dto_value_changed/);
  const outer = math.lines([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }]);
  const hole = math.reverseRing(math.lines([{ x: 20, y: 0 }, { x: 25, y: 0 }, { x: 25, y: 5 }, { x: 20, y: 5 }]));
  assert.throws(() => checkEngineeringOutput([{ outer, holes: [hole] }]), /hole_outside/);
});

test("engineering rounding and arc budget match V5 llround and ArcApprox", () => {
  assert.equal(engineeringRound(-0.5), -1);
  assert.equal(engineeringRound(0.5), 1);
  assert.equal(engineeringArcCount(100000, 2 * Math.PI), 32);
  assert.equal(engineeringArcCount(100000, Math.PI / 2), 8);
  assert.equal(ENGINEERING_GUARD_DBU, 6032);
});
