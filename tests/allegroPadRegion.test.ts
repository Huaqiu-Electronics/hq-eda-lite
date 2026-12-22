import assert from "node:assert/strict";
import test from "node:test";
import {
  loadPadGeometryOuterEdges, loadPadGeometryOuterRings, padContourPoints, type PadContourEdge,
} from "../src/board/padContour";
import type { GerbvImage } from "../src/export/gerbvNative";
import { emitLargePadRegion } from "../src/export/gerbvPadRegion";

// Divide the chord into equal parts, then return to the start with a clockwise quarter circle.
function circularSegment(divisions: number): PadContourEdge[] {
  const edges: PadContourEdge[] = [];
  for (let seq = 0; seq < divisions; seq++) {
    const y1 = Math.round(1e6 * seq / divisions);
    const y2 = Math.round(1e6 * (seq + 1) / divisions);
    edges.push({ seq, st: 1, x1: 1e6 - y1, y1, x2: 1e6 - y2, y2, cx: 0, cy: 0, rad: 0, cw: false });
  }
  edges.push({ seq: divisions, st: 2, x1: 0, y1: 1e6, x2: 1e6, y2: 0, cx: 0, cy: 0, rad: 1e6, cw: true });
  return edges;
}

function pad(edges: PadContourEdge[]) {
  return { customSegments: edges, customPts: padContourPoints(edges),
    angle: 90, mirrored: true, x: 3e6, y: 4e6 };
}

test("AM4 counts the closure once and uses a region above the legacy limit", () => {
  const calls: object[][] = [];
  const img = { appendRegionLpc(cmds: object[]) { calls.push(cmds); } } as unknown as GerbvImage;
  // The quarter circle contributes nine chords, including the one ending at the start.
  const small = pad(circularSegment(41)), large = pad(circularSegment(42));
  assert.equal(small.customPts.length, 50);
  assert.equal(large.customPts.length, 51);
  assert.equal(emitLargePadRegion(img, small), false);
  assert.equal(emitLargePadRegion(img, large), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.length, 44);
});

test("native segments survive row reordering, mirror, rotation and translation", () => {
  const edges = circularSegment(50);
  const rows: Record<string, Record<string, string>[]> = {
    pad_geometry_contour: [{ id: "c", pad_geometry_id: "g", contour_type: "1", seq_no: "0" }],
    pad_geometry_contour_segment: edges.map(e => ({
      contour_id: "c", seq_no: String(e.seq), segment_type: String(e.st),
      x1: String(e.x1), y1: String(e.y1), x2: String(e.x2), y2: String(e.y2),
      cx: String(e.cx), cy: String(e.cy), clockwise: String(+e.cw), radius: String(e.rad),
    })).reverse(),
  };
  const project = { rows: (table: string) => rows[table] ?? [] };
  const native = loadPadGeometryOuterEdges(project).get("g")!;
  assert.deepEqual(native, edges);
  assert.equal(loadPadGeometryOuterRings(project).get("g")!.length, 59);
  const cmds: object[] = [];
  const img = { appendRegionLpc(chain: object[]) { cmds.push(...chain); } } as unknown as GerbvImage;
  assert.equal(emitLargePadRegion(img, pad(native)), true);
  // Mirror reverses the sweep. The arc must close on the first point without an extra line.
  assert.equal(cmds.length, 52);
  assert.deepEqual(cmds[0], { t: "L", x: 3, y: 3 });
  assert.deepEqual(cmds[51], { t: "A", cx: 3, cy: 4, x: 3, y: 3, cw: false });
});

test("a broken copper contour cannot silently close across missing geometry", () => {
  const edges = circularSegment(50);
  edges[6]!.x2++;
  const img = { appendRegionLpc() { assert.fail("unexpected region"); } } as unknown as GerbvImage;
  assert.throws(() => emitLargePadRegion(img, pad(edges)), /Invalid custom copper pad contour at segment 6/);
});
