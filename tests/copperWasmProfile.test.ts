import { before, test } from "node:test";
import assert from "node:assert/strict";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";
import { ClipRegionBool } from "../src/geometry/clipRegionBool";
import { CurveMath } from "../src/geometry/curveMath";
import { CopperNativeRun } from "../src/board/copper/nativeRun";

before(() => ClipperRuntime.load());
const math = new CurveMath();
const disk = (x: number, radius: number) => [{ outer: math.circle({ x, y: 0 }, radius), holes: [] }];

test("translated obstacle offsets match independent integer geometry across quadrants", () => {
  const shared = new ClipRegionBool(), reference = new ClipRegionBool();
  for (const x of [0, 1234567, -999999, 1900000000, -1900000000]) {
    const y = -x;
    for (const outer of [
      math.circle({ x, y }, 125000), math.circle({ x, y }, 120000.5),
      math.lines([{ x, y }, { x: x + 123400, y }, { x: x + 123400, y: y + 80000 }, { x, y: y + 80000 }]),
    ]) {
      const body = [{ outer, holes: [] }];
      for (const gap of [0, 16032, 100000, 206032]) {
        assert.deepEqual(shared.primitiveOffset(body, gap), reference.offset(body, gap));
      }
    }
  }
});

test("scoped WASM input matches independent offsets and cannot survive exceptions", () => {
  const clip = new ClipRegionBool(), independent = new ClipRegionBool();
  const body = disk(-500000, 200000);
  // 零偏移和负偏移不能覆盖正偏移使用的原始路径。
  assert.throws(() => clip.withOffsetSource(body, () => {
    for (const delta of [20000, 0, -15000, 40000]) {
      assert.deepEqual(clip.offset(body, delta), independent.offset(body, delta));
    }
    assert.equal(clip.profile.offset_source_hits, 3);
    assert.equal(clip.profile.offset_input_hits, 1);
    throw Error("end scope");
  }), /end scope/);
  // 离开只读借用作用域后，同一数组可以替换为不同形状。
  body[0] = disk(100000, 50000)[0];
  assert.deepEqual(clip.offset(body, 20000), independent.offset(body, 20000));
  assert.equal(clip.profile.offset_input_hits, 1);
});

test("multiple rings retain direct holes and nested islands", () => {
  const clip = new ClipRegionBool(), independent = new ClipRegionBool();
  const body = [...clip.run("difference", disk(0, 900000), disk(0, 600000)), ...disk(0, 200000)];
  clip.withOffsetSource(body, () => {
    for (const delta of [10000, 25000]) {
      assert.deepEqual(clip.offset(body, delta), independent.offset(body, delta));
    }
  });
  // 多环路径只能复用并集，不能直接套用单个外环的 WASM 输入。
  assert.equal(clip.profile.offset_source_hits, 1);
  assert.equal(clip.profile.offset_input_hits, 0);
});

test("readonly input scope reuses integer and WASM rings but never survives the scope", () => {
  const clip = new ClipRegionBool(), independent = new ClipRegionBool();
  const body = disk(0, 500000);
  clip.withInputCache(() => {
    const first = clip.run("union", body);
    assert.deepEqual(clip.run("union", body), first);
    // 新集合容器保留原环身份，验证环级缓存而不只是集合级缓存。
    assert.deepEqual(clip.run("intersection", [body[0]], body), first);
  });
  assert.ok(clip.profile.input_set_hits > 0);
  assert.ok(clip.profile.input_ring_hits > 0);
  assert.ok(clip.profile.wasm_ring_hits > 0);
  body[0] = disk(1000000, 100000)[0];
  assert.deepEqual(clip.run("union", body), independent.run("union", body));
});

test("each zone owns an independent WASM profile", () => {
  const engine = new CopperNativeRun();
  const plan = { base: disk(0, 1000000), board: [], obstacles: [], tracks: [], minWidth: 0 };
  const first = engine.run(plan).report.wasm_profile!;
  const snapshot = { ...first };
  const second = engine.run({ ...plan, minWidth: 50000 }).report.wasm_profile!;
  assert.notEqual(first, second);
  assert.deepEqual(first, snapshot);
  assert.ok(first.boolean_calls > 0 && first.input_vertices > 0 && first.output_vertices > 0);
  assert.ok(Object.values(second).every(value => Number.isFinite(value) && value >= 0));
});

test("higher ACTUAL offsets reuse only matching geometry and clearance", () => {
  const runner = new CopperNativeRun();
  const actual = disk(3000000, 100000);
  const high = { id: "1", base: actual, actual, clearance: 10000 };
  const plan = { base: disk(0, 1000000), board: [], obstacles: [], tracks: [], minWidth: 0, higherCopper: [high] };
  const run = () => runner.run(plan).report.higher_offset_cache!;
  assert.equal(run().misses, 1);
  assert.equal(run().hits, 1);
  high.clearance = 20000;
  assert.equal(run().misses, 1);
  actual[0] = disk(3200000, 120000)[0];
  assert.equal(run().misses, 1);
  assert.equal(run().hits, 1);
  const small = new CopperNativeRun(new ClipRegionBool(), 1);
  assert.equal(small.run(plan).report.higher_offset_cache!.skipped, 1);
  assert.deepEqual(small.run(plan).curves, runner.run(plan).curves);
  actual.length = 0;
  assert.equal(run().empty, 1);
});
