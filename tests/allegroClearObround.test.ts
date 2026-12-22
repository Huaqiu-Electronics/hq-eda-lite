import assert from "node:assert/strict";
import test from "node:test";
import type { SegInput } from "../src/export/geomSample";
import { allegroClearObround, canFlashHole } from "../src/export/gerbvPourApertures";
import type { GerbvImage } from "../src/export/gerbvNative";

/** Clockwise boundary in DBU, offset from the axes to catch centre/diameter mixups. */
function boundary(left = 100000, right = 500000): SegInput[] {
  const arc = { st: 2, cx: 300000, rad: 200000, cw: true };
  return [
    { ...arc, cy: 400000, x1: left, y1: 400000, x2: right, y2: 400000 },
    { st: 1, x1: right, y1: 400000, x2: right, y2: -200000 },
    { ...arc, cy: -200000, x1: right, y1: -200000, x2: left, y2: -200000 },
    { st: 1, x1: left, y1: -200000, x2: left, y2: 400000 },
  ];
}

test("CLEAR O is independent of the first segment and winding", () => {
  const forward = boundary();
  // Reversing a ring swaps every endpoint as well as the sweep of each arc.
  const backward = forward.slice().reverse().map((s) => ({
    ...s, x1: s.x2, y1: s.y2, x2: s.x1, y2: s.y1, cw: false,
  }));
  for (const ring of [forward, backward]) {
    for (let i = 0; i < ring.length; i++) {
      const shifted = [...ring.slice(i), ...ring.slice(0, i)];
      assert.deepEqual(allegroClearObround(shifted),
        { shape: "obround", x: 0.3, y: 0.1, w: 0.4, h: 1 });
    }
  }
});

test("independently rounded arc ends must admit a common radius and centre", () => {
  // One DBU can be lost when x, r and x+r are rounded separately.
  assert.deepEqual(allegroClearObround(boundary(100000, 499999)), allegroClearObround(boundary()));
  assert.equal(allegroClearObround(boundary(100001, 499999)), null);
  assert.equal(allegroClearObround(boundary(99998)), null);
});

test("open, inward, mismatched, non-tangent and transverse contours retain native arcs", () => {
  for (const edit of [
    { x2: 500001 }, { cw: false }, { rad: 199999 }, { cy: 400001 },
    { cx: 300001 }, { sweepAngleDeg: 90 }, { st: 3 },
  ]) {
    const ring = boundary();
    Object.assign(ring[0]!, edit);
    assert.equal(allegroClearObround(ring), null);
  }
  // Changing only the sweeps produces concave caps with the same endpoints.
  const inward = boundary().map((s) => ({ ...s, cw: false }));
  assert.equal(allegroClearObround(inward), null);
  const transverse = boundary().map((s) => ({
    ...s, x1: -s.y1, x2: -s.y2, y1: s.x1, y2: s.x2, cx: -(s.cy ?? 0), cy: s.cx,
  }));
  assert.equal(allegroClearObround(transverse), null);
  // An interrupted boundary (e.g. a thermal spoke) cannot be reduced to a full clear.
  const interrupted = boundary();
  interrupted.splice(1, 1, { st: 1, x1: 500000, y1: 400000, x2: 500000, y2: 100000 },
    { st: 1, x1: 500000, y1: 0, x2: 500000, y2: -200000 });
  assert.equal(allegroClearObround(interrupted), null);
});

test("a rectangular aperture cannot substitute for missing obround support", () => {
  // Emitting a bounding rectangle here would erase copper around all four corners.
  const rectOnly = { addFlashRect() { return this; } } as GerbvImage;
  assert.equal(canFlashHole(rectOnly, allegroClearObround(boundary())!), false);
});
