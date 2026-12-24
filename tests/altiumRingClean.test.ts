import assert from "node:assert/strict";
import test from "node:test";
import { cleanAltiumRing } from "../src/altium/ringClean";
import type { AltiumPt } from "../src/altium/types";

const point = ([xMm, yMm]: number[]): AltiumPt => ({
  xMm, yMm, isArc: false, cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false,
});

test("V5 Altium ring cleanup uncrosses diagonal-connected rounded rectangles", () => {
  // Power_Distribution/AD003 型输入：两条侧边在源环中被错连成对角 X。
  const source = [[5, .7], [4.5, .6], [4, 1.1], [3.5, 1.1],
    [3.5, .6], [4, .6], [4.5, 1.1], [5, 1.1]].map(point);
  const cleaned = cleanAltiumRing(source);
  assert.equal(cleaned.length, source.length);
  assert.deepEqual(cleaned.map(p => [p.xMm, p.yMm]), [
    [5, 1.1], [4.5, 1.1], [4, 1.1], [3.5, 1.1],
    [3.5, .6], [4, .6], [4.5, .6], [5, .7],
  ]);
});

test("Altium ring cleanup does not reorder native arcs", () => {
  const source = [[0, 0], [1, 0], [1, 1], [0, 1]].map(point);
  source[1]!.isArc = true;
  assert.equal(cleanAltiumRing(source), source);
});
