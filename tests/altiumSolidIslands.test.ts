import test from "node:test";
import assert from "node:assert/strict";
import { solidIslands } from "../src/altium/write/copper";
import type { AltiumPt } from "../src/altium/types";

function pt(xMm: number, yMm: number): AltiumPt {
  return { xMm, yMm, isArc: false, cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false };
}

// 两瓣绕向相反。拆分实铜后不能再用负向的那一瓣挖去其它同网铜。
test("crossing solid copper has two positive domains sharing the exact intersection", () => {
  const ring = [pt(1, 1), pt(5, 5), pt(1, 5), pt(5, 1)];
  const before = structuredClone(ring);
  for (const order of [ring, [...ring].reverse()]) {
    const domains = solidIslands(order);
    assert.equal(domains.length, 2);
    for (const part of domains) {
      assert.equal(part.length, 3);
      assert.ok(part.some(p => p.xMm === 3 && p.yMm === 3));
      const [a, b, c] = part;
      assert.equal((b!.xMm-a!.xMm)*(c!.yMm-a!.yMm)-(b!.yMm-a!.yMm)*(c!.xMm-a!.xMm), 8);
    }
  }
  assert.deepEqual(ring, before);
});

test("single domains, native arcs and bridged holes keep their source contours", () => {
  const ring = [pt(0, 0), pt(10, 0), pt(10, 10), pt(0, 10)];
  // 外环逆时针、孔顺时针，同一桥边往返，不能把孔拆成一个新岛。
  const keyhole = [...ring, pt(0, 0), pt(2, 2), pt(2, 4), pt(4, 4), pt(4, 2), pt(2, 2)];
  const arc = [pt(0, 0), { ...pt(4, 4), isArc: true }, pt(0, 4), pt(4, 0)];
  // 两个同向三角形只共用一个端点，非零填充没有异号相消。
  const touching = [pt(0, 0), pt(2, 0), pt(0, 2), pt(0, 0), pt(-2, 0), pt(0, -2)];
  for (const input of [ring, keyhole, arc, touching]) assert.deepEqual(solidIslands(input), [input]);
});
