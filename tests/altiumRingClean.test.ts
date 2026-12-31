import assert from "node:assert/strict";
import test from "node:test";
import { cleanAltiumRing } from "../src/altium/ringClean";
import type { AltiumPt } from "../src/altium/types";

const point = ([xMm, yMm]: number[]): AltiumPt => ({
  xMm, yMm, isArc: false, cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false,
});

test("self-intersections retain both lobes, source direction and every crossing edge", () => {
  const source = [[5, .7], [4.5, .6], [4, 1.1], [3.5, 1.1],
    [3.5, .6], [4, .6], [4.5, 1.1], [5, 1.1]].map(point);
  assert.deepEqual(cleanAltiumRing(source), source);
  // 删除交叉边端点虽可得到简单环，却会丢掉另一侧的有效铜面。
  const crossed = [[0, 0], [4, 4], [0, 4], [4, 0]].map(point);
  assert.deepEqual(cleanAltiumRing(crossed), crossed);
});

test("only adjacent identical stored vertices collapse, including the closure", () => {
  const ring = [[0, 0], [1, 0], [1, 0.000001], [0, 0], [2, 3]].map(point);
  const repeated = [ring[0]!, point([0, 0.0000001]), ...ring.slice(1), ring[0]!];
  assert.deepEqual(cleanAltiumRing(repeated), ring);
});

test("Altium ring cleanup does not reorder native arcs", () => {
  const source = [[0, 0], [1, 0], [1, 1], [0, 1]].map(point);
  source[1]!.isArc = true;
  assert.equal(cleanAltiumRing(source), source);
});
