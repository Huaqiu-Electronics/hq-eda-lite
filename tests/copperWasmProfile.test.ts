import { before, test } from "node:test";
import assert from "node:assert/strict";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";
import { ClipRegionBool } from "../src/geometry/clipRegionBool";
import { CurveMath } from "../src/geometry/curveMath";
import { CopperNativeRun } from "../src/board/copper/nativeRun";
import { packOffset } from "../src/board/copper/packedOffset";
import { nestClipperPaths } from "../src/geometry/engineeringOutput";
import { engineeringStroke, StraightStroke } from "../src/geometry/engineeringStroke";

before(() => ClipperRuntime.load());
const math = new CurveMath();
const disk = (x: number, radius: number) => [{ outer: math.circle({ x, y: 0 }, radius), holes: [] }];

test("packed DBU path conversion preserves signs, ring order and wide intermediate results", () => {
  const clip = new ClipRegionBool(), limit = 0x7fffffff;
  const corners = [{ x: -limit, y: -limit }, { x: limit, y: -limit },
    { x: limit, y: limit }, { x: -limit, y: limit }];
  const square = [{ outer: math.lines(corners), holes: [] }];
  const input = clip.packDifference(square, []);
  assert.deepEqual(clip.packedDifference(input)[0].outer.map(e => e.a), [corners[2], corners[3], corners[0], corners[1]]);
  // 正偏移临时跨出 DBU 范围，下一次转换必须报错，不能截成负坐标。
  assert.throws(() => clip.growRegions([{ outer: math.lines([
    { x: limit - 10000, y: 0 }, { x: limit, y: 0 }, { x: limit, y: 10000 }, { x: limit - 10000, y: 10000 },
  ]), holes: [] }], 2000), /geom.clip_coordinate/);
});

test("straight strokes keep the original integer body, caps and union across translations and half DBU", () => {
  let seed = 128;
  const sample = (n: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n);
  for (const error of [1000, 100, 50, 1]) {
    const clip = new ClipRegionBool(error), fast = new StraightStroke(error);
    for (let i = 0; i < 170; i++) {
      const x = (sample(3900000000) - 1950000000) + (i % 2) / 2;
      const y = i % 7 ? sample(4000000) - 2000000 : -0.5;
      const dx = i % 4 ? sample(4000000) - 2000000 : 0;
      const dy = i % 4 === 1 ? 0 : sample(4000000) - 2000000;
      const edge = { a: { x, y }, b: { x: x + dx, y: y + dy } };
      const radius = [16, 240000.5, 90000, 127000, 48.5, 1000 + sample(400000)][i % 6];
      const parts = engineeringStroke(edge, radius, error), raw = fast.paths(edge, radius);
      if (raw) assert.deepEqual(raw, parts.map(p => p.outer.flatMap(e => [e.a.x, e.a.y])));
      assert.deepEqual(clip.stroke(edge, radius), clip.run("union", parts));
    }
    const tiny = { a: { x: 0, y: 0 }, b: { x: 1, y: 0 } };
    for (const edge of [tiny, math.circle({ x: -20, y: 10 }, 2000)[0]]) {
      assert.equal(fast.paths(edge, 300), undefined);
      assert.deepEqual(clip.stroke(edge, 300), clip.run("union", engineeringStroke(edge, 300, error)));
    }
  }
});

test("indexed clipping preserves PolyTree order, direct holes and islands inside holes", () => {
  const square = (x: number, y: number, r: number) => math.lines([
    { x: x - r, y: y - r }, { x: x + r, y: y - r }, { x: x + r, y: y + r }, { x: x - r, y: y + r },
  ]);
  const board = [{ outer: square(0, 0, 100000000), holes: [] }];
  const cuts = Array.from({ length: 160 }, (_, i) => {
    const x = (i % 16 - 8) * 10000000, y = (Math.floor(i / 16) - 5) * 10000000;
    return { outer: square(x, y, 3000000), holes: i % 3 ? [] : [square(x, y, 1000000)] };
  });
  // 远处的闭环只增加输入规模，不与板域共享扫描高度。短输入仍由原生树给出基准。
  const far = Array.from({ length: 128 }, (_, i) => ({
    outer: math.lines(Array.from({ length: 400 }, (_, j) => {
      const angle = 2 * Math.PI * j / 400;
      return { x: i * 3000000 + Math.round(1000000 * Math.cos(angle)),
        y: 200000000 + Math.round(1000000 * Math.sin(angle)) };
    })), holes: [],
  }));
  const clip = new ClipRegionBool(), expected = clip.run("difference", board, cuts);
  assert.equal(clip.profile.indexed_path_calls, 0);
  assert.equal(expected[0].holes.length, 160);
  assert.equal(expected.length, 55);
  assert.deepEqual(clip.run("difference", board, cuts.concat(far)), expected);
  assert.equal(clip.profile.indexed_path_calls, 1);
  assert.equal(clip.profile.polytree_fallbacks, 0);
  const small = cuts.slice(0, 4);
  assert.deepEqual(clip.run("difference", board, small.concat(far)), clip.run("difference", board, small));
  assert.equal(clip.profile.polytree_fallbacks, 1);
});

test("indexed nesting handles colliding low bits and exact large areas", () => {
  const s = 2 ** 32;
  const outer = math.lines([{ x: 0, y: 0 }, { x: s, y: 0 }, { x: 0, y: s }]);
  const hole = math.lines([{ x: 1, y: 1 }, { x: 1, y: 2 }, { x: 2, y: 1 }]);
  assert.deepEqual(nestClipperPaths([outer, hole]), [{ outer, holes: [hole] }]);
});

test("indexed nesting rejects ambiguous parentage and shared vertices", () => {
  const outer = math.lines([{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 0, y: 100 }]);
  const hole = math.lines([{ x: 10, y: 10 }, { x: 10, y: 20 }, { x: 20, y: 10 }]);
  assert.deepEqual(nestClipperPaths([outer, hole]), [{ outer, holes: [hole] }]);
  assert.equal(nestClipperPaths([hole, outer]), undefined);
  assert.equal(nestClipperPaths([hole]), undefined);
  assert.equal(nestClipperPaths([outer, math.reverseRing(hole)]), undefined);
  const touching = math.lines([{ x: 0, y: 0 }, { x: 10, y: 20 }, { x: 20, y: 10 }]);
  assert.equal(nestClipperPaths([outer, touching]), undefined);
});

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

test("prepared ACTUAL needs checked identity, matching radius and default precision", () => {
  const plan = { base: disk(0, 2000000), board: [], obstacles: [], tracks: [], minWidth: 80000, frozenLayer: true };
  const runner = new CopperNativeRun(), clip = new ClipRegionBool();
  const actual = runner.run({ ...plan, base: disk(0, 400000) }).curves;
  const higherCopper = [{ id: "high", base: actual, actual, clearance: 20000 }];
  const delta = higherCopper[0].clearance + clip.constructionGuard;
  const offsets = new Map([delta, delta + 40000].map(d => [d, packOffset(clip.growRegions(actual, d), Infinity)!]));
  const preparedHigher = { elapsed: 0, offsets: new Map([[actual, offsets]]) };
  const first = runner.run({ ...plan, higherCopper, preparedHigher });
  const next = runner.run({ ...plan, higherCopper });
  assert.deepEqual(next.curves, first.curves);
  assert.equal(next.report.higher_offset_cache!.hits, 2);
  assert.equal(first.curves[0].holes.length, 1);
  const wrong = new Map([[delta, new Float64Array()]]);
  const other = { elapsed: 0, offsets: new Map([[structuredClone(actual), wrong]]) };
  const newRunner = new CopperNativeRun();
  const external = newRunner.run({ ...plan, higherCopper, preparedHigher: other });
  assert.equal(external.curves[0].holes.length, 1);
  const fine = new CopperNativeRun(new ClipRegionBool(100));
  const fineActual = fine.run({ ...plan, base: disk(0, 400000) }).curves;
  const fineHigher = [{ ...higherCopper[0], actual: fineActual }];
  const invalid = { elapsed: 0, offsets: new Map([[fineActual, new Map([[20632, new Float64Array()]])]]) };
  assert.equal(fine.run({ ...plan, higherCopper: fineHigher, preparedHigher: invalid }).curves[0].holes.length, 1);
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
