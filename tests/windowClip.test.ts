import { before } from "node:test";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";
before(() => ClipperRuntime.load());
import assert from "node:assert/strict";
import { test } from "node:test";
import { CurveMath } from "../src/geometry/curveMath";
import { WindowClip } from "../src/geometry/windowClip";
import { ClipRegionBool } from "../src/geometry/clipRegionBool";
import type { CurveRing, CurveSet } from "../src/geometry/curveTypes";

const math = new CurveMath();
const clip = new WindowClip();
const turf = new ClipRegionBool();

/** 用点列构造闭合线段环。 */
function ring(...points: [number, number][]): CurveRing {
  return points.map((p, i) => ({ a: { x: p[0], y: p[1] }, b: { x: points[(i + 1) % points.length][0], y: points[(i + 1) % points.length][1] } }));
}

/** 环形面积（带符号），用于比较裁剪前后 hole 与窗口求交是否一致。 */
function ringArea(r: CurveRing) {
  return math.area(r);
}

test("WindowClip 保留完全在窗口内的环", () => {
  const hole = ring([10, 10], [20, 10], [20, 20], [10, 20]);
  const out = clip.clip(hole, { minX: 0, minY: 0, maxX: 30, maxY: 30 });
  assert.ok(out);
  assert.equal(out!.length, 4);
  assert.ok(Math.abs(ringArea(out!) - 100) < 1e-9);
});

test("WindowClip 小环直接原样返回（交给 BoxIndex 处理）", () => {
  const hole = ring([100, 100], [110, 100], [110, 110], [100, 110]);
  const out = clip.clip(hole, { minX: 0, minY: 0, maxX: 50, maxY: 50 });
  assert.equal(out, hole);
});

test("WindowClip 大环完全在窗口外时裁剪为空", () => {
  // 一个边数超过阈值的大环，完全位于窗口右侧。
  const pts: [number, number][] = [];
  for (let i = 0; i < 80; i++) pts.push([100 + i, 100 + (i % 3)]);
  const hole = ring(...pts);
  const out = clip.clip(hole, { minX: 0, minY: 0, maxX: 50, maxY: 50 });
  assert.equal(out, undefined);
});

test("WindowClip 裁剪跨越窗口的环，求交结果与 Clipper2 WASM 一致", () => {
  // 一个跨越窗口右边界的大矩形 hole，窗口只覆盖其左半部分。
  const hole = ring([0, 0], [100, 0], [100, 100], [0, 100]);
  const window = { minX: 10, minY: 10, maxX: 40, maxY: 40 };
  const clipped = clip.clip(hole, window)!;
  assert.ok(clipped);

  // 构造含该 hole 的 region，比较「完整 hole」与「裁剪 hole」下 window 与 region 的交集。
  const outer = ring([0, 0], [1000, 0], [1000, 1000], [0, 1000]);
  const win = [{ outer: ring([10, 10], [40, 10], [40, 40], [10, 40]), holes: [] as CurveRing[] }];

  const fullRegion: CurveSet = [{ outer, holes: [hole] }];
  const clippedRegion: CurveSet = [{ outer, holes: [clipped] }];

  const a = turf.run("intersection", win, fullRegion);
  const b = turf.run("intersection", win, clippedRegion);
  const area = (set: CurveSet) => set.reduce((s, r) => s + ringArea(r.outer), 0);
  assert.ok(Math.abs(area(a) - area(b)) < 1e-6, `面积不一致: ${area(a)} vs ${area(b)}`);
});

test("WindowClip 凹多边形裁剪后求交结果仍一致", () => {
  // 凹 hole（L 形），跨越窗口。
  const hole = ring([0, 0], [60, 0], [60, 30], [30, 30], [30, 60], [0, 60]);
  const window = { minX: 10, minY: 10, maxX: 50, maxY: 50 };
  const clipped = clip.clip(hole, window)!;
  assert.ok(clipped);

  const outer = ring([-100, -100], [200, -100], [200, 200], [-100, 200]);
  const win = [{ outer: ring([10, 10], [50, 10], [50, 50], [10, 50]), holes: [] as CurveRing[] }];
  const a = turf.run("intersection", win, [{ outer, holes: [hole] }]);
  const b = turf.run("intersection", win, [{ outer, holes: [clipped] }]);
  const area = (set: CurveSet) => set.reduce((s, r) => s + ringArea(r.outer), 0);
  assert.ok(Math.abs(area(a) - area(b)) < 1e-6, `凹多边形面积不一致: ${area(a)} vs ${area(b)}`);
});
