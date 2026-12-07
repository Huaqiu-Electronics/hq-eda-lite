import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadHqschScene } from "../src/sch/fromHqsch";

test("page frame uses Jupiter page size and zone rulers", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqsch-frame-"));
  const file = path.join(dir, "frame.hqsch");
  fs.writeFileSync(
    file,
    `(hqsch (version 4) (root T)
  (schematic T
    (page PAGE1
      (bdvis 1) (gridvis 1)
      (sizeinfo (metric 0) (p2p 100) (h 9700) (w 15200))
      (hcnt 5) (hw 2.54) (hchar 0) (hvis 1) (hasc 0)
      (vcnt 4) (vw 2.54) (vchar 1) (vvis 1) (vasc 0)
    )
  )
)
`,
    "utf8"
  );
  const frame = loadHqschScene(file).pages[0].frame;
  assert.ok(frame);
  assert.equal(frame.x, 0);
  assert.equal(frame.y, -1400);
  assert.equal(frame.w, 1520);
  assert.equal(frame.h, 970);
  assert.equal(frame.hBand, 10);
  assert.equal(frame.vBand, 10);
  assert.deepEqual(frame.hLabels, ["1", "2", "3", "4", "5"]);
  assert.deepEqual(frame.vLabels, ["A", "B", "C", "D"]);
});
