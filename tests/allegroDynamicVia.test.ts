import test from "node:test";
import assert from "node:assert/strict";
import { createGerbvPadState } from "../src/export/gerbvPadState";
import { createGerbvPadFlash } from "../src/export/gerbvPadFlash";

test("DYNAMIC via requires an incident segment node or actual same-net island copper", () => {
  // The intermediate node is not a start or end of the parent route.
  const rows: Record<string, object[]> = {
    trace_path: [{ id: "p", net_id: "7", layer_id: "2", x1_mm: "0", y1_mm: "0", x2_mm: "3000000", y2_mm: "0" }],
    trace_segment: [
      { id: "a", layer_id: "2", x1_mm: "0", y1_mm: "0", x2_mm: "1000000", y2_mm: "0" },
      { id: "b", layer_id: "2", x1_mm: "1000000", y1_mm: "0", x2_mm: "3000000", y2_mm: "0" },
    ],
    object_node: [
      { id: "1", object_id: "p" },
      { id: "2", object_id: "a", parent_node_id: "1" },
      { id: "3", object_id: "b", parent_node_id: "1" },
    ],
  };
  const context = {
    proj: { rows: (table: string) => rows[table] ?? [] },
    exportProfile: { vendor: "allegro" }, kicadPlot: {},
    dynamicSuppressLayerIds: new Set([1, 2]),
    netIdPresent: (net: string) => Boolean(net && net !== "0"),
    viaOnIslandCopper: (layer: number, x: number, y: number, net: string) =>
      layer === 2 && x === 4 && y === 0 && net === "7",
  } as unknown as Parameters<typeof createGerbvPadState>[0];
  const { viaSuppressConnected: connected } = createGerbvPadState(context);
  assert.ok(connected(2, "2", 1, 0, "7", 0.2));
  assert.ok(connected(2, "2", 4, 0, "7", 0.2));
  // A passing segment, a different layer and a different net are not connections.
  assert.ok(!connected(2, "2", 2, 0.008, "7", 0.2));
  assert.ok(!connected(2, "2", 1, 0.000001, "7", 0.2));
  assert.ok(!connected(2, "2", 1, 0, "9", 0.2));
  assert.ok(!connected(1, "1", 1, 0, "7", 0.2));
});

test("Allegro angled oval uses the CCW world angle on either major axis", () => {
  const flash = createGerbvPadFlash({ exportProfile: { vendor: "allegro" } } as
    Parameters<typeof createGerbvPadFlash>[0], 0, 0, () => {});
  const calls: number[][] = [];
  const img = { addFlashHorizOval: (...args: number[]) => calls.push(args) } as
    unknown as Parameters<typeof flash>[0];
  for (const [w,h] of [[1100000,600000],[600000,1100000]]) {
    flash(img, { layer: 0, x: 0, y: 0, w, h, shape: "oval", angle: 135 } as
      Parameters<typeof flash>[1], false, undefined, false);
  }
  // Projecting the local horizontal and vertical axes gives opposite slopes.
  const axis = 0.25 / Math.sqrt(2);
  assert.equal(calls.length, 2);
  for (const [i, args] of calls.entries()) {
    assert.equal(args[2], 0.6);
    assert.ok(Math.abs(args[3]! - axis) < 1e-12);
    assert.ok(Math.abs(args[4]! - (i ? axis : -axis)) < 1e-12);
    assert.equal(args[5], -args[3]!);
    assert.equal(args[6], -args[4]!);
  }
});
