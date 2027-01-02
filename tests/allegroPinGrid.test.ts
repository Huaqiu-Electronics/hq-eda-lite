import assert from "node:assert/strict";
import test from "node:test";
import { placedPinDbu } from "../src/allegro/write/position";
import { AllegroUnits } from "../src/allegro/units";

test("a verified instance can select either equidistant source grid point on both axes", () => {
  const units = new AllegroUnits(3, 1);
  const p = { x: -12.5, y: 6.5 };
  const original = { x: -12500000, y: 6500000 };
  for (const x of [-13, -12]) for (const y of [6, 7]) {
    assert.deepEqual(placedPinDbu(units, p, false, [x, y]), { x: x * 1e6, y: y * 1e6 });
  }
  assert.deepEqual(placedPinDbu(units, p, false), original);
  assert.deepEqual(placedPinDbu(units, p, false, [-11, 7]), original);
  assert.deepEqual(placedPinDbu(units, p, false, [-13, 8]), original);
  assert.deepEqual(placedPinDbu(units, p, true, [-12, 6]), original);
  // Immediate floating-point neighbours of the bisector must not acquire a tie.
  assert.deepEqual(placedPinDbu(units, { ...p, x: -12.500000000000002 }, false, [-12, 7]), original);
  assert.deepEqual(placedPinDbu(units, { ...p, y: 6.500000000000001 }, false, [-12, 6]), original);
});
