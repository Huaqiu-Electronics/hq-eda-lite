import assert from "node:assert/strict";
import test from "node:test";
import { kicadGlyphRegions } from "../src/export/kicadGlyphRegions";

test("KiCad 字形按所属岛切孔，切口在整数纳米网格上往返", () => {
  const rect = (x: number, y: number, w: number, h: number) => [
    { x, y }, { x: x + w, y }, { x: x + w, y: y - h }, { x, y: y - h },
  ];
  // 孔距右侧仅 1 nm，仍须朝左接入；不允许就近切到右侧或跨岛接入。
  const rings = kicadGlyphRegions([
    { outer: rect(0, 0, 5, 5), holes: [rect(2, -1, 2.999999, 2)] },
    { outer: rect(6, 0, 1, 1), holes: [] },
  ]);
  assert.equal(rings.length, 2);
  // 闭合边也可能是切口，按环首尾相接核对两条方向相反的边。
  const edges = rings.flatMap(r => r.map((p, i) => [p, r[(i + 1) % r.length]]));
  const bridges = edges.filter(([a, b]) => a.y === b.y &&
    ((a.x === 0 && b.x === 2) || (a.x === 2 && b.x === 0)));
  assert.equal(bridges.length, 2);
  assert.deepEqual(bridges[0], [...bridges[1]].reverse());
  assert.ok(edges.some(([a, b]) => a.x === 4.999999 && b.x === 4.999999));
  assert.ok(rings.some(r => r.length === 4 && r.every(p => p.x >= 6)));
});
