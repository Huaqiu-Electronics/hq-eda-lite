import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadHqschScene } from "../src/sch/fromHqsch";

function sceneFrom(body: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqsch-arc-"));
  const file = path.join(dir, "arc.hqsch");
  fs.writeFileSync(file, body, "utf8");
  return loadHqschScene(file).pages[0];
}

const HQ = `(hqsch (version 4) (root T)
  (cache
    (package P
      (lib L)
      (cell C
        (nview ""
          (arc (start 0 0 1) (end 0 -5 1) (min -2.5 -5 1) (max 2.5 0 1))
          (arc (start 40 10 1) (end 20 20 1) (min 0 0 1) (max 40 20 1))
          (arc (start 20 0 1) (end 20 20 1) (min 0 0 1) (max 40 20 1))
        )
      )
    )
  )
  (schematic T
    (page PAGE1
      (part L1 (lib L) (pkg P) (at 0 0 1) (rot 0) (mirror 0) (ref L1))
    )
  )
)`;

test("symbol arcs follow start and end angles", () => {
  const page = sceneFrom(HQ);
  const polys = page.prims.filter((p) => p.kind === "poly");
  assert.equal(polys.length, 3);

  const coil = polys[0].pts;
  assert.equal(coil[0].x, 0);
  assert.equal(coil[0].y, 0);
  assert.equal(coil[coil.length - 1].x, 0);
  assert.equal(coil[coil.length - 1].y, -5);
  const coilMid = coil[Math.floor(coil.length / 2)];
  assert.ok(coilMid.x > 2, "semicircle bulges toward positive x");
  assert.ok(Math.abs(coilMid.y + 2.5) < 0.2);

  const quarter = polys[1].pts;
  const qMid = quarter[Math.floor(quarter.length / 2)];
  assert.ok(Math.abs(qMid.x - 11.056) < 0.05);
  assert.ok(Math.abs(qMid.y - 1.056) < 0.05);

  const wrapped = polys[2].pts;
  const wMid = wrapped[Math.floor(wrapped.length / 2)];
  assert.ok(Math.abs(wMid.x - 0) < 0.05, "sweep passes the negative-x vertex");
  assert.ok(Math.abs(wMid.y - 10) < 0.05);
});
