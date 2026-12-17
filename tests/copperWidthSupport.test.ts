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

test("窄补铜只能依靠本区 BASE 满足最小铜宽", () => {
  const plan = triangle(), run = new CopperNativeRun();
  assert.equal(run.run(plan).curves.length, 0);
  // 缩小最小铜宽后可以成面，且恢复不越过原始斜边。
  plan.minWidth = 100000;
  const result = run.run(plan), clip = new ClipRegionBool();
  assert.equal(result.curves.length, 1);
  assert.equal(clip.run("difference", result.curves, plan.base).length, 0);
  assert.equal(math.contains(result.curves, { x: 175000, y: 75000 }), true);
});

test("同一 BASE 的独立分量分别通过最小宽度判断", () => {
  const plan = triangle(), large = rect(300000, -500000, 1000000, 1500000);
  plan.base.push(...large);
  const result = new CopperNativeRun().run(plan);
  assert.equal(result.curves.length, 1);
  assert.equal(new ClipRegionBool().run("difference", result.curves, large).length, 0);
});

test("满足宽度的 BASE 经避让和板域裁切后仍须满足最小铜宽", () => {
  const plan = triangle();
  const narrow = plan.base;
  plan.base = rect(0, 0, 1000000, 1000000);
  assert.equal(new CopperNativeRun().run(plan).curves.length, 1);
  // 障碍左侧只剩 0.4 - 0.2 = 0.2 mm，低于 0.25 mm。
  plan.obstacles = [{ curves: rect(400000, -500000, 1000000, 2000000), clearance: 200000 }];
  assert.equal(new CopperNativeRun().run(plan).curves.length, 0);
  plan.obstacles = [];
  // 板内只剩窄三角形，板外铜不能参与宽度恢复。
  plan.board = narrow;
  assert.equal(new CopperNativeRun().run(plan).curves.length, 0);
});
