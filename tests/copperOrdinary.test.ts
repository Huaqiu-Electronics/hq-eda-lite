import { before, test } from "node:test";
import assert from "node:assert/strict";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";
import { ClipRegionBool } from "../src/geometry/clipRegionBool";
import { CurveMath } from "../src/geometry/curveMath";
import { OrdinaryCopper } from "../src/board/copper/ordinaryCopper";
import type { CopperContact } from "../src/board/copper/planObjects";
import { RegionDifference } from "../src/geometry/regionDifference";
import type { CurveRegion } from "../src/geometry/curveTypes";
import { InteriorCuts } from "../src/geometry/interiorCuts";
import { RingRestore } from "../src/geometry/ringRestore";

before(() => ClipperRuntime.load());
const math = new CurveMath();
const rect = (x: number, y: number, w: number, h: number) => [{
  outer: math.lines([{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }]), holes: [],
}];

test("inner-hole closures retain original contributions, holes in cuts, and boundary fallback", () => {
  const clip = new ClipRegionBool(), source: CurveRegion = rect(0, 0, 10000000, 10000000)[0];
  source.holes = rect(1000000, 1000000, 1000000, 1000000).map(r => r.outer);
  const cuts = new InteriorCuts(clip, source), restore = new RingRestore(clip, 100000);
  const all = [];
  const donut: CurveRegion = rect(4000000, 4000000, 2000000, 2000000)[0];
  donut.holes = rect(4500000, 4500000, 1000000, 1000000).map(r => r.outer);
  for (const batch of [rect(1500000, 1500000, 2000000, 2000000), [donut],
    rect(3000000, 3000000, 1500000, 1500000), rect(-100000, 6000000, 2000000, 2000000)]) {
    all.push(...batch); cuts.append(batch);
    const local = cuts.material(), complete = clip.run("difference", [source], all);
    assert.deepEqual(clip.run("difference", local, complete), []);
    assert.deepEqual(clip.run("difference", complete, local), []);
    const actual = restore.material(local), expected = clip.offset(complete, 100000);
    assert.deepEqual(clip.run("difference", actual, expected), []);
    assert.deepEqual(clip.run("difference", expected, actual), []);
  }
  assert.ok(restore.reused > 0);
});

test("component differences reuse distant islands and preserve holes and nested islands", () => {
  const clip = new ClipRegionBool();
  const left: CurveRegion = rect(0, 0, 1000000, 1000000)[0];
  left.holes = rect(200000, 200000, 600000, 600000).map(r => r.outer);
  const source = [left, ...rect(400000, 400000, 100000, 100000), ...rect(3000000, 0, 1000000, 1000000)];
  const parts = new RegionDifference(clip, source, []);
  parts.material([]);
  // 多岛分开求差不能证明整区顺序和孔归属一致。
  assert.equal(parts.initialDifference(), undefined);
  const cut = rect(0, 0, 300000, 1000000);
  parts.invalidate(cut);
  const local = parts.material(cut), complete = clip.run("difference", source, cut);
  assert.deepEqual(clip.run("difference", local, complete), []);
  assert.deepEqual(clip.run("difference", complete, local), []);
  assert.equal(parts.updates, 4);
  assert.equal(parts.reused, 2);
});

test("initial difference requires the exact ordered inputs and preserves empty material", () => {
  const clip = new ClipRegionBool(), base = rect(0, 0, 1000000, 1000000);
  const empty = new RegionDifference(clip, base, base);
  // 尚未计算与被完全裁空是不同状态；后者可以安全复用空集合。
  assert.equal(empty.initialDifference(), undefined);
  empty.material([]);
  assert.deepEqual(empty.initialDifference(), []);
  // 空间索引剔除远端障碍后，仍须按原完整配方发布。
  const filtered = new RegionDifference(clip, base, rect(2000000, 0, 500000, 500000));
  filtered.material([]);
  assert.equal(filtered.initialDifference(), undefined);
});

test("ring identity is scoped to its hole role and content fallback remains available", () => {
  const clip = new ClipRegionBool(), restore = new RingRestore(clip, 10000);
  const outer = rect(0, 0, 1000000, 1000000)[0].outer;
  const inner = rect(200000, 200000, 500000, 500000)[0].outer;
  const raw = [{ outer, holes: [inner] }];
  const first = restore.material(raw);
  // 重复借用同一对不可变原环时，外环和孔应分别跳过一次序列化。
  assert.deepEqual(restore.material(raw), first);
  assert.equal(restore.identityHits, 2);
  // 深拷贝只能命中内容缓存；原孔改作外环必须重新扩张。
  assert.deepEqual(restore.material(structuredClone(raw)), first);
  assert.equal(restore.identityHits, 2);
  assert.equal(restore.reused, 4);
  const island = [{ outer: inner, holes: [] }];
  assert.deepEqual(restore.material(island), clip.offset(island, 10000));
  assert.equal(restore.created, 3);
});

test("ordinary source ledger preserves the old full-area recipe across batches and isolated callers", () => {
  for (const radius of [0, 100000]) {
    const clip = new ClipRegionBool(), guard = clip.constructionGuard;
    const base = rect(0, 0, 10000000, 10000000), hole = rect(3500000, 3500000, 1000000, 1000000);
    const thermal = rect(7000000, 2000000, 1000000, 1000000);
    const safe = clip.offset(base, -guard), eroded = clip.offset(base, -guard - radius);
    const blockers = clip.offset(hole, guard), opened = [...clip.offset(hole, guard + radius), ...thermal];
    const original = structuredClone({ safe, eroded, blockers, opened, thermal });
    const field = new OrdinaryCopper(clip, { safe, eroded, blockers, openedBlockers: opened,
      thermalOpenings: thermal, radius, guard });
    const reference = () => {
      const allowed = clip.run("difference", safe, blockers);
      if (!allowed.length) return allowed;
      return radius ? clip.run("intersection", clip.offset(clip.run("difference", eroded, opened), radius), allowed)
        : clip.run("difference", allowed, thermal);
    };
    assert.deepEqual(field.material(), reference());
    // 零轮发布只复用完整差集；后续拒绝来源到达后，命中次数不能再增长。
    assert.deepEqual(field.publish(), reference());
    assert.equal(field.initialHits, radius ? 2 : 1);
    assert.ok(field.timing.publish_safe_ms >= 0);
    const objects: CopperContact[] = [2000000, 8000000].map((x, i) => ({
      id: String(i + 1), kind: "via", net: 1, layer: 0, body: rect(x, 4800000, 500000, 500000),
      clearance: 100000, baseClearance: 100000,
      connection: { pattern: "full", min: 0, max: 0, width: 0, oversize: 0 }, source: { x },
    }));
    for (const object of objects) {
      field.append([object]);
      blockers.push(...clip.offset(object.body, object.clearance + guard));
      if (radius) opened.push(...clip.offset(object.body, object.clearance + guard + radius));
      assert.deepEqual(field.material(), reference());
    }
    const stable = field.material(), ledger = field.ledger();
    objects[0].clearance = 999999;
    ledger[0].body.length = 0;
    assert.deepEqual(field.material(), stable);
    const published = field.publish();
    // 新增来源必须同时让安全域和腐蚀域退出零轮快速路径。
    assert.equal(field.initialHits, radius ? 2 : 1);
    assert.deepEqual(published, reference());
    // 双向几何对照只在回归执行，正式发布保留完整来源物化和 Full 复核。
    assert.deepEqual(clip.run("difference", stable, published), []);
    assert.deepEqual(clip.run("difference", published, stable), []);
    assert.equal(field.ledger()[0].clearance, 100000);
    assert.throws(() => field.append([objects[0]]), /ordinary_source_duplicate/);
    assert.deepEqual(field.material(), stable);
    assert.deepEqual({ safe, eroded, thermal }, { safe: original.safe, eroded: original.eroded, thermal: original.thermal });
  }
});
