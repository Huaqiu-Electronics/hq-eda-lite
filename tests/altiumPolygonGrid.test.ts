import assert from "node:assert/strict";
import test from "node:test";
import { commitAsciiPolygon } from "../src/altium/asciiPrim";
import { fillAltiumPolyFromProps } from "../src/altium/primScan";
import { polygonGrid } from "../src/altium/polygonGrid";
import type { AltiumPoly } from "../src/altium/types";

// 同一组属性分别送入 Polygons6 和 ASCII 的入口，坐标单位是万分之一 mil。
function props(points: number[][]) {
  const fields = new Map([["LAYER", "TOP"], ["NET", "0"]]);
  for (const [i, p] of points.entries()) {
    fields.set("VX" + i, (p[0]! / 10000).toFixed(4) + "mil");
    fields.set("VY" + i, (p[1]! / 10000).toFixed(4) + "mil");
  }
  return fields;
}

test("a partial return on the source grid cancels before DBU rounding, including the seam", () => {
  const grid = [[0,0], [20000,0], [50001,30001], [20099,99], [20099,40000], [0,40000]];
  // 循环移位检查同一重叠边跨越首尾时是否得到相同的环。
  for (let i = 0; i < grid.length; ++i) {
    const ring = [...grid.slice(i), ...grid.slice(0,i)];
    const data = props([...ring, ring[0]!]);
    const ascii: AltiumPoly[] = [];
    assert.ok(commitAsciiPolygon(data, ["GND"], ascii, {maxMidIdx: 0, hasBottom: false}));
    const binary: AltiumPoly = {altiumLayer: 1, netName: "", name: "", pts: [], holes: [], islands: []};
    assert.ok(fillAltiumPolyFromProps(data, ["GND"], binary));
    assert.deepEqual(ascii[0]!.pts, binary.pts);
    assert.equal(binary.pts.length, 5);
    assert.deepEqual(binary.pts.map(p => Math.round(p.xMm / 0.0254 * 10000)).sort((a,b) => a-b),
      [0,0,20000,20099,20099]);
  }
});

test("keep one AU of lateral separation and same-direction vertices, delegate arcs and other units", () => {
  const data = props([[0,0], [2,0], [3,0], [40001,39998], [5,3], [0,25000]]);
  assert.equal(polygonGrid(data)?.length, 6);
  // 圆弧的切向由圆心和扫角决定，单用三个端点无法判定折返。
  data.set("KIND1", "1");
  assert.equal(polygonGrid(data), null);
  data.set("KIND1", "0");
  data.set("VY0", "0.00000254mm");
  assert.equal(polygonGrid(data), null);
});

test("compare exact directions at signed coordinate limits without losing a one-unit cross product", () => {
  // 大坐标下两个乘积的差可能只有一，双精度浮点数会丢掉这一位。
  const data = props([[-2000000000,-2000000000], [2000000000,1999999999],
    [-1999999999,-1999999999], [-2000000000,2000000000]]);
  assert.equal(polygonGrid(data)?.length, 4);
});
