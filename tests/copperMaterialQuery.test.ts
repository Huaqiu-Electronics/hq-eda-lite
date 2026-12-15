import assert from "node:assert/strict";
import { test } from "node:test";
import { EngineeringMaterial } from "../src/geometry/engineeringMaterial";
import { CurveMath } from "../src/geometry/curveMath";
import type { CurvePoint, CurveSet } from "../src/geometry/curveTypes";

const math = new CurveMath();
// 整体扫描只作回归基准，不使用分带、环包围盒或生产索引。
function reference(material: CurveSet, point: CurvePoint) {
  let winding = 0;
  const x = BigInt(point.x), y = BigInt(point.y);
  for (const region of material) for (const ring of [region.outer, ...region.holes]) {
    for (const { a, b } of ring) {
      const ax = BigInt(a.x), ay = BigInt(a.y), bx = BigInt(b.x), by = BigInt(b.y);
      const cross = (bx - ax) * (y - ay) - (by - ay) * (x - ax);
      if (!cross && (x - ax) * (x - bx) <= 0n && (y - ay) * (y - by) <= 0n) return 0;
      if (ay <= y && by > y && cross > 0n) winding++;
      if (ay > y && by <= y && cross < 0n) winding--;
    }
  }
  return winding ? 1 : -1;
}

// 将矩形每边分成 32 段，强制覆盖水平边、共享端点和多个分带。
function square(r: number) {
  const points: CurvePoint[] = [];
  for (const [a, b] of [[-1,-1], [1,-1], [1,1], [-1,1]]) {
    for (let i = 0; i < 32; i++) points.push({ x: r * (a - b * i / 16), y: r * (b + a * i / 16) });
  }
  return math.lines(points);
}

test("local material preserves exact boundary, hole and nested island states across revisions", () => {
  const query = new EngineeringMaterial();
  const outer = square(1600000000), hole = math.reverseRing(square(800000000));
  const island = { outer: square(16000000), holes: [] };
  const board = [{ outer, holes: [hole] }, island];
  // 共享未变原环，移除内部岛时不能沿用上一版的绕数。
  for (const material of [board, [board[0]], [island], []]) {
    for (const x of [-1600000001, -1600000000, -800000000, -1, 0, 16000000, 800000001, 1600000000]) {
      for (const y of [-1600000000, -800000000, -1, 0, 1, 16000000, 800000000, 1600000001]) {
        assert.equal(query.state(material, { x, y }), reference(material, { x, y }));
      }
    }
  }
  assert.throws(() => query.state(board, { x: 0.5, y: 0 }), /point_integer/);
  assert.throws(() => query.state([{ outer: math.circle({ x: 0, y: 0 }, 100), holes: [] }],
    { x: 200, y: 0 }), /material_line/);
});

test("edge windows preserve order and identity even when long edges exceed the band budget", () => {
  const query = new EngineeringMaterial();
  const zigzag = math.lines(Array.from({ length: 128 }, (_, i) => ({ x: i * 10, y: i % 2 ? 500 : -500 })));
  for (const outer of [square(1600), zigzag]) {
    const material = [{ outer, holes: [] }];
    // 窗口包括零高度闭界、跨带窗口及覆盖整环的范围。
    for (const [minY, maxY] of [[0,0], [-1,1], [-501,501], [-2000,2000], [1600,1600]]) {
      const box = { minX: -10, maxX: 1600, minY, maxY };
      const edges = query.edges(material, box);
      const expected = outer.filter(({ a, b }) => Math.min(a.x,b.x) <= box.maxX &&
        Math.max(a.x,b.x) >= box.minX && Math.min(a.y,b.y) <= maxY && Math.max(a.y,b.y) >= minY);
      assert.equal(edges.length, expected.length);
      edges.forEach((edge, i) => assert.equal(edge, expected[i]));
      assert.equal(query.state(material, { x: 153, y: minY }), reference(material, { x: 153, y: minY }));
    }
  }
});
