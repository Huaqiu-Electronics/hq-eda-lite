import assert from "node:assert/strict";
import { test } from "node:test";
import { CopperRingCodec } from "../src/board/copper/ringCodec";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";
import { ClipRegionBool } from "../src/geometry/clipRegionBool";
import { CurveMath } from "../src/geometry/curveMath";
import { RingRestore } from "../src/geometry/ringRestore";

test("PCBRING1 bytes match the 64-bit reference checksum and detect a flipped coordinate", () => {
  const codec = new CopperRingCodec();
  const points = Array.from({ length: 513 }, (_, i) => ({ x: 2147483647 - i * 8191, y: -2147483647 + i }));
  const data = codec.encode(points);
  let reference = 14695981039346656037n;
  for (let i = 0; i < data.length; i++) if (i < 16 || i >= 24)
    reference = BigInt.asUintN(64, (reference ^ BigInt(data[i])) * 1099511628211n);
  assert.equal(data.readBigUInt64LE(16), reference);
  assert.deepEqual(codec.decode(data), points);
  data[24] ^= 4;
  assert.throws(() => codec.decode(data), /checksum/);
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
