import assert from "node:assert/strict";
import test from "node:test";
import { kicadGlyphRegions, kicadKnockoutRegions } from "../src/export/kicadGlyphRegions";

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

test("反白字先切字孔再扣除笔画，与字孔相连的共线交点必须保留", () => {
  const rect = (l: number, t: number, r: number, b: number) =>
    [{ x: l, y: t }, { x: r, y: t }, { x: r, y: b }, { x: l, y: b }];
  const regions = kicadKnockoutRegions(rect(0, 0, 12, -10), [
    [{ outer: rect(1, -1, 6, -9), holes: [rect(3, -3, 5, -6)] }],
    [{ outer: rect(7, -2, 10, -7), holes: [] }],
  ]);
  assert.equal(regions.length, 2);
  // 字孔在相减后成为独立的实岛。原笔画左边界上的桥头仍是有效分段点。
  const counter = regions.find(r => r.every(p => p.x >= 3 && p.x <= 5));
  assert.equal(counter?.length, 4);
  assert.ok(regions.flat().some(p => p.x === 1 && (p.y === -3 || p.y === -6)));
});

test("反白框只扣一次重叠的实心笔画，洞内的其他笔画仍能挖空", () => {
  const rect = (l: number, t: number, r: number, b: number) =>
    [{ x: l, y: t }, { x: r, y: t }, { x: r, y: b }, { x: l, y: b }];
  const regions = kicadKnockoutRegions(rect(0, 0, 10, -10), [
    [{ outer: rect(1, -1, 9, -9), holes: [rect(2, -2, 8, -8)] }],
    [{ outer: rect(3, -3, 6, -6), holes: [] }, { outer: rect(4, -4, 7, -7), holes: [] }],
  ]);
  // 两个重叠方块的并集为 14，返回外框 36 和字孔中剩余的 22。
  const areas = regions.map(r => Math.abs(r.reduce((sum, p, i) => {
    const q = r[(i + 1) % r.length];
    return sum + p.x * q.y - p.y * q.x;
  }, 0)) / 2);
  assert.deepEqual(areas.sort((a, b) => a - b), [22, 36]);
});
