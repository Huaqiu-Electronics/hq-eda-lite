import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadHqschScene } from "../src/sch/fromHqsch";

function sceneFrom(body: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqsch-sec-"));
  const file = path.join(dir, "sec.hqsch");
  fs.writeFileSync(file, body, "utf8");
  return loadHqschScene(file, { dark: false }).pages[0];
}

const HQ = `(hqsch (version 4) (root T)
  (cache
    (package MCU
      (lib L)
      (cell MCU-A
        (nview ""
          (rect
            (c 0 0 0 1)
            (fs 0) (fm 1)
            (fc 1 1 0.76 1)
            (min 0 0 1)
            (max 140 540 1)
          )
          (pin (hot -20 390 1) (nm PE2) (pos 1) (start 0 390 1) (type 1))
        )
      )
      (cell MCU-B
        (nview ""
          (rect
            (c 0 0 0 1)
            (fs 0) (fm 1)
            (fc 1 1 0.76 1)
            (min 0 0 1)
            (max 80 110 1)
          )
          (pin (hot 100 50 1) (nm VSS) (pos 87) (start 80 50 1) (type 7))
        )
      )
    )
  )
  (schematic T
    (page PAGE1
      (part U1B
        (dev B) (lib L) (pkg MCU) (at 0 0 1) (rot 0) (mirror 0) (ref U1B)
        (portinst (pos 87) (hot 100 50 1) (nm VSS) (start 80 50 1) (type 7) (nc 1))
      )
      (part U1A
        (dev A) (lib L) (pkg MCU) (at 200 0 1) (rot 0) (mirror 0) (ref U1A)
        (portinst (pos 1) (hot -20 390 1) (nm PE2) (start 0 390 1) (type 1) (nc 1))
      )
    )
  )
)`;

test("multi-cell part uses (dev) section, (fc) fill, and noconnect X", () => {
  const page = sceneFrom(HQ);
  const u1b = page.groups.find((g) => g.title === "U1B");
  const u1a = page.groups.find((g) => g.title === "U1A");
  assert.ok(u1b);
  assert.ok(u1a);

  const bodyOf = (gid: number) =>
    page.prims.filter((p) => p.groupId === gid && p.kind === "rect");
  const bRects = bodyOf(u1b.id);
  const aRects = bodyOf(u1a.id);
  assert.equal(bRects.length, 1);
  assert.equal(aRects.length, 1);

  const span = (r: (typeof bRects)[0]) => ({
    w: Math.abs(r.pts[1].x - r.pts[0].x),
    h: Math.abs(r.pts[1].y - r.pts[0].y),
  });
  assert.deepEqual(span(bRects[0]), { w: 80, h: 110 });
  assert.deepEqual(span(aRects[0]), { w: 140, h: 540 });
  assert.equal(bRects[0].filled, true);
  assert.equal(bRects[0].fillColor, "#ffffc2");
  assert.equal(aRects[0].fillColor, "#ffffc2");

  const xMarks = (gid: number, hx: number, hy: number) =>
    page.prims.filter((p) => {
      if (p.groupId !== gid || p.kind !== "line" || p.pts.length < 2) return false;
      const a = p.pts[0];
      const b = p.pts[1];
      const cx = (a.x + b.x) / 2;
      const cy = (a.y + b.y) / 2;
      return Math.abs(cx - hx) < 0.01 && Math.abs(cy - hy) < 0.01 &&
        Math.abs(Math.abs(a.x - b.x) - 5) < 0.01;
    });
  assert.equal(xMarks(u1b.id, 100, 50).length, 2);
  assert.equal(xMarks(u1a.id, 180, 390).length, 2);
  assert.equal(u1b.pins?.find((p) => p.number === "87")?.noConnect, true);
  assert.equal(u1a.pins?.find((p) => p.number === "1")?.noConnect, true);
});
