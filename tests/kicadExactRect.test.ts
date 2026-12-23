import assert from "node:assert/strict";
import test from "node:test";
import { axisAlignedRectMmFromSegs, plotRectOrderSegs } from "../src/export/gerbvShapeGeometry";

test("矩形重排要求精确闭合的轴向直边，保留 1 DBU 斜边及原始顺序", () => {
  const rect = [
    { st: 1, x1: 0, y1: 0, x2: 0, y2: 2000000 },
    { st: 1, x1: 0, y1: 2000000, x2: 4000000, y2: 2000000 },
    { st: 1, x1: 4000000, y1: 2000000, x2: 4000000, y2: 0 },
    { st: 1, x1: 4000000, y1: 0, x2: 0, y2: 0 },
  ];
  assert.deepEqual(axisAlignedRectMmFromSegs(rect), { cx: 2, cy: 1, w: 4, h: 2 });
  // 修改一个共同顶点保持闭合，或只改一条边造成断口，均不能套用矩形。
  for (const close of [true, false]) {
    const edges = rect.map(s => ({ ...s }));
    edges[1]!.x2--;
    if (close) edges[2]!.x1--;
    assert.equal(axisAlignedRectMmFromSegs(edges), null);
    assert.equal(plotRectOrderSegs(edges), edges);
  }
});
