import assert from "node:assert/strict";
import { test } from "node:test";
import { CopperCurveCodec } from "../src/board/copper/curveCodec";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";
import { ClipRegionBool } from "../src/geometry/clipRegionBool";
import { CurveMath } from "../src/geometry/curveMath";
import { RingRestore } from "../src/geometry/ringRestore";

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
