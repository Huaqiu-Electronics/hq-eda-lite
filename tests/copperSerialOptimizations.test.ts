import assert from "node:assert/strict";
import { test } from "node:test";
import { CopperCurveCodec } from "../src/board/copper/curveCodec";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";
import { ClipRegionBool } from "../src/geometry/clipRegionBool";
import { CurveMath } from "../src/geometry/curveMath";
import { RingRestore } from "../src/geometry/ringRestore";
import { BoxIndex } from "../src/geometry/boxIndex";
import { checkEngineeringOutput, signedDoubleArea } from "../src/geometry/engineeringOutput";
import { engineeringPathStroke, type StrokePath } from "../src/geometry/engineeringStroke";
import { packOffset, unpackOffset } from "../src/board/copper/packedOffset";
import { trackJob } from "../src/service/copper/layerCompute";

test("long ordered contours retain integer coordinates and reject a displaced endpoint", () => {
  const codec = new CopperCurveCodec();
  const points = Array.from({ length: 513 }, (_, i) => ({ x: 2147483647 - i * 8191, y: -2147483647 + i }));
  const segments = points.map(({ x, y }, i) => {
    const next = points[(i + 1) % points.length];
    return { segment_type: 1, seq_no: i, x1: x, y1: y, x2: next.x, y2: next.y };
  });
  assert.deepEqual(codec.ring({ role: 1, segments }, true).map(e => e.a), points);
  segments[257].x2 ^= 4;
  assert.throws(() => codec.ring({ role: 1, segments }, true), /open_contour/);
});

test("ring restoration matches full ordered expansion after holes change, reorder or disappear", async () => {
  await ClipperRuntime.load();
  const math = new CurveMath(), clip = new ClipRegionBool(), cache = new RingRestore(clip, 30000);
  const outer = math.lines([{ x: -2000000, y: -1500000 }, { x: 2000000, y: -1500000 },
    { x: 1700000, y: 1400000 }, { x: -1700000, y: 1300000 }]);
  const hole = (x: number) => math.reverseRing(clip.run("union",
    [{ outer: math.circle({ x, y: 0 }, 250000), holes: [] }])[0].outer);
  for (const holes of [[hole(500000), hole(-500000)], [hole(-500000), hole(500000)], [hole(500001)], []]) {
    const material = [{ outer, holes }];
    assert.deepEqual(cache.material(material), clip.growRegions(material, 30000));
  }
  assert.ok(cache.reused >= 5);
});

test("large box indexes preserve closed boundaries, duplicates and original candidate order", () => {
  const math = new CurveMath();
  let seed = 74046;
  const sample = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % 400) - 200;
  const boxes = Array.from({ length: 2049 }, () => {
    const x = sample(), y = sample();
    return { minX: x, minY: y, maxX: x + 20, maxY: y + 10 };
  });
  boxes.push(boxes[0], { minX: -Infinity, maxX: Infinity, minY: 0, maxY: 0 });
  const index = new BoxIndex(boxes);
  for (const b of boxes.slice(0, 100)) {
    const q = { ...b, minX: b.maxX, minY: b.maxY };
    assert.deepEqual(index.query(q), boxes.flatMap((box, i) => math.overlap(box, q) ? [i] : []));
  }
});

test("large signed DBU contours still reject interior crossings and positive length overlap", () => {
  const math = new CurveMath();
  const vertices = Array.from({ length: 9000 }, (_, i) => {
    const angle = i * Math.PI * 2 / 9000;
    return { x: Math.round(2100000000 * Math.cos(angle)), y: Math.round(2100000000 * Math.sin(angle)) };
  });
  const outer = math.lines(vertices);
  const area = outer.reduce((s, {a,b}) => s + BigInt(a.x) * BigInt(b.y) - BigInt(a.y) * BigInt(b.x), 0n);
  assert.equal(signedDoubleArea(outer), area);
  assert.equal(signedDoubleArea(math.reverseRing(outer)), -area);
  assert.doesNotThrow(() => checkEngineeringOutput([{ outer, holes: [] }]));
  const invalid = [...vertices];
  [invalid[4480], invalid[4481]] = [invalid[4481], invalid[4480]];
  assert.throws(() => checkEngineeringOutput([{ outer: math.lines(invalid), holes: [] }]), /ring_self_intersection/);
  assert.throws(() => checkEngineeringOutput([{ outer, holes: [] }, { outer, holes: [] }]), /overlapping_edges/);
});

test("packed intersection restores winding, direct holes and duplicate vertices without moving endpoints", async () => {
  await ClipperRuntime.load();
  const math = new CurveMath(), clip = new ClipRegionBool();
  const square = (n: number) => math.lines([{ x: -n, y: -n }, { x: n, y: -n },
    { x: n, y: n }, { x: -n, y: n }]);
  const left = [{ outer: square(1700000000), holes: [] }];
  const outer = math.reverseRing(square(2000000000));
  outer.unshift({ a: outer[0].a, b: outer[0].a });
  const right = [{ outer, holes: [square(1000000000)] }, { outer: square(5000000), holes: [] }];
  const packed = clip.intersectionTarget(packOffset(right, Infinity)!);
  assert.equal(packed.count, 2);
  assert.deepEqual(packed.intersect(left), clip.run("intersection", left, right));
  assert.deepEqual(clip.intersectionTarget(new Float64Array()).intersect(left), []);
});

test("track precomputation matches ordinary mixed arc strokes at each radius and cap", async () => {
  await ClipperRuntime.load();
  const clip = new ClipRegionBool();
  const edge = { a: { x: -300000, y: -100000 }, b: { x: 0, y: -100000 } };
  for (const endCap of ["round", "butt"] as const) for (const startCap of ["round", "butt"] as const) {
    const path: StrokePath = { closed: false, startCap, endCap, halfWidth: 30000, edges: [edge,
      { a: edge.b, b: { x: 100000, y: 0 }, center: { x: 0, y: 0 }, radius: 100000, clockwise: false }] };
    const data = await trackJob([{ edge, path, radius: 60000 }], 70001);
    let i = 0;
    for (const delta of [0, 35000]) {
      const width = 60000 + clip.constructionGuard + delta;
      assert.equal(data[i++], width);
      const size = data[i++];
      const expected = clip.run("union", engineeringPathStroke(path, width, clip.curveError));
      assert.deepEqual(unpackOffset(data.subarray(i, i + size)), expected);
      assert.deepEqual(clip.strokePath(path, width), expected);
      i += size;
    }
    assert.equal(i, data.length);
  }
});
