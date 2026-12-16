import assert from "node:assert/strict";
import { before, test } from "node:test";
import { CopperNativeRun, type CopperPlan } from "../src/board/copper/nativeRun";
import { CurveMath } from "../src/geometry/curveMath";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";
import { ClipRegionBool } from "../src/geometry/clipRegionBool";

before(() => ClipperRuntime.load());
const math = new CurveMath();
const rect = (x: number, y: number, w: number, h: number) => [{
  outer: math.lines([{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }]), holes: [],
}];

/** 0.25 mm 直角三角补铜，内切圆直径只有约 0.146 mm，单独开运算必为空。 */
function triangle(): CopperPlan {
  return { base: [{ outer: math.lines([{ x: 0, y: 0 }, { x: 250000, y: 0 }, { x: 250000, y: 250000 }]), holes: [] }],
    board: [], obstacles: [], tracks: [], minWidth: 250000 };
}

test("同网邻区为窄补铜提供制造宽度，发布仍只落在本区", () => {
  const plan = triangle(), run = new CopperNativeRun(), clip = new ClipRegionBool();
  assert.equal(run.run(plan).curves.length, 0);
  plan.widthSupport = [{ base: rect(-500000, -500000, 1500000, 1500000), blockers: [] }];
  const result = run.run(plan);
  assert.equal(result.curves.length, 1);
  assert.equal(clip.run("difference", result.curves, plan.base).length, 0);
  assert.equal(math.contains(result.curves, { x: 175000, y: 75000 }), true);
});

test("相邻支撑不能跨越断开的同网边界或被异网边界完全隔断", () => {
  const far = triangle();
  far.widthSupport = [{ base: rect(300000, -500000, 1000000, 1500000), blockers: [] }];
  assert.equal(new CopperNativeRun().run(far).curves.length, 0);
  const covered = triangle();
  covered.widthSupport = [{ base: rect(-500000, -500000, 1500000, 1500000), blockers: covered.base }];
  assert.equal(new CopperNativeRun().run(covered).curves.length, 0);
});

test("制造支撑必须承受真实异网避让和板域裁切", () => {
  const plan = triangle();
  plan.widthSupport = [{ base: rect(-500000, -500000, 1500000, 1500000), blockers: [] }];
  // 邻区存在不允许跨过覆盖本区的异网导体。间距仍按 0.2 mm 执行。
  plan.obstacles = [{ curves: rect(-500000, -500000, 1500000, 1500000), clearance: 200000 }];
  assert.equal(new CopperNativeRun().run(plan).curves.length, 0);
  plan.obstacles = [];
  // 相邻同网铜落在板外时不能用来证明板内补片的制造宽度。
  plan.board = plan.base;
  assert.equal(new CopperNativeRun().run(plan).curves.length, 0);
});
