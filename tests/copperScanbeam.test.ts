import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { MainModule, PolyPath64 } from "clipper2-wasm/dist/clipper2z";
import { scanbeamModule } from "../src/geometry/clipperScanbeam";

const original = readFileSync(require.resolve("clipper2-wasm/dist/umd/clipper2z.wasm"));

test("scanbeam specialization is restricted to the pinned binary and leaves the source intact", () => {
  const input = Buffer.from(original);
  assert.ok(scanbeamModule(input));
  assert.deepEqual(input, original);
  input[input.length - 1] ^= 1;
  assert.equal(scanbeamModule(input), undefined);
  assert.equal(scanbeamModule(input.subarray(0, 17191)), undefined);
});

// 直接对照 npm 原版，比较未经过 Lite 环排序、方向修正或采样的原生输出。
function execute(m: MainModule, subject: number[][], clips: number[][], tree: boolean,
  operation: "Difference" | "Intersection" | "Union" = "Difference") {
  const engine = new m.Clipper64(), paths = new m.Paths64();
  const output = tree ? new m.PolyPath64() : new m.Paths64();
  const add = (input: number[][]) => {
    paths.clear();
    for (const coords of input) {
      const path = m.MakePath64(coords);
      try { paths.push_back(path); } finally { path.delete(); }
    }
    return paths;
  };
  try {
    engine.AddSubject(add(subject));
    engine.AddClip(add(clips));
    const kind = m.ClipType[operation], fill = m.FillRule.NonZero;
    if ("count" in output) {
      const collect = (root: PolyPath64): unknown[] => Array.from({ length: root.count() }, (_, i) => {
        const node = root.child(i);
        return [node.isHole(), node.polygon().view().slice(), collect(node)];
      });
      assert.ok(engine.ExecutePoly(kind, fill, output));
      return collect(output);
    }
    assert.ok(engine.ExecutePath(kind, fill, output));
    return Array.from({ length: output.size() }, (_, i) => {
      const path = output.get(i);
      try { return path.view().slice(); } finally { path.delete(); }
    });
  } finally { output.delete(); paths.delete(); engine.delete(); }
}

test("ordered, single inversion, ties and multiple crossings match stock Clipper paths and trees", async () => {
  const factory = require("clipper2-wasm");
  const stock = await factory(), fast = await factory({ wasmBinary: scanbeamModule(original) });
  const board = [[-1000, -1000, 1000, -1000, 1000, 1000, -1000, 1000]];
  const stripe = (bottom: number, top: number, width = 10) =>
    [bottom, 900, top, -900, top + width, -900, bottom + width, 900];
  const cases = [
    // Only the middle pair reaches its maximum. Both long sloping sides have
    // already been advanced to this scanline when the short pair disappears.
    [stripe(-800, -650), [-20, 400, 0, -400, 20, 400], stripe(800, 650)],
    // Horizontal plateaus, multiple maxima and empty gaps in the active list.
    [stripe(-900, -850), [-600, 700, -600, -650, -400, -650, -400, -100,
      -100, -100, -100, -650, 0, -650, 0, 700], stripe(200, 250),
      [400, 200, 420, -650, 600, -650, 600, 200], stripe(850, 800)],
    // Consecutive heights alternate between ordered and crossing active edges.
    [stripe(-750, 750), stripe(750, -750), stripe(-900, -880), stripe(900, 880),
      [-120, 500, -80, 400, -60, -500, 50, -500, 50, 500]],
    [stripe(-20, -20), stripe(0, 0)], [stripe(-20, -10), stripe(0, 0)],
    [stripe(-20, -9), stripe(0, 0)], [stripe(-20, 100), stripe(0, 0), stripe(40, 40)],
    [stripe(-20, -20), stripe(0, 0), stripe(40, -100)],
    [stripe(-20, 10), stripe(0, -30), stripe(40, 100), stripe(80, 40)],
    [[-50, 50, 50, -50, 50, 50, -50, -50]], [stripe(-20, 0), stripe(-20, 0)],
  ];
  for (const tree of [false, true]) for (const cuts of cases) {
    for (const op of ["Difference", "Intersection", "Union"] as const) {
      assert.deepEqual(execute(fast, board, cuts, tree, op), execute(stock, board, cuts, tree, op));
    }
  }
  let seed = 20261228;
  const random = (max: number) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % max);
  for (let trial = 0; trial < 300; trial++) {
    const scale = trial % 3 ? 1 : 1000000;
    const cuts = Array.from({ length: 1 + random(16) }, () => {
      const x = random(2200) - 1100, y = random(2200) - 1100;
      const dx = random(1200) - 600, w = 1 + random(200), h = 1 + random(900);
      return [x, y, x + w, y, x + w + dx, y + h, x + dx, y + h].map(n => n * scale);
    });
    const base = board.map(row => row.map(n => n * scale)), tree = trial % 2 === 0;
    for (const op of ["Difference", "Intersection", "Union"] as const)
      assert.deepEqual(execute(fast, base, cuts, tree, op), execute(stock, base, cuts, tree, op), op + " case " + trial);
  }
});
