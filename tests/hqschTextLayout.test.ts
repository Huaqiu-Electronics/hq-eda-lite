import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadHqschScene } from "../src/sch/fromHqsch";

function sceneFrom(body: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqsch-txt-"));
  const file = path.join(dir, "t.hqsch");
  fs.writeFileSync(file, body, "utf8");
  return loadHqschScene(file, { dark: false }).pages[0];
}

const HQ = `(hqsch (version 4) (root T)
  (ftable (f 8 (h 10)) (f 13 (h 7)))
  (cache
    (package R
      (lib L)
      (cell R-A
        (nview ""
          (pin (hot 0 -10 1) (nm ~) (pos 1) (start 0 -5 1) (type 4))
          (pin (hot 0 20 1) (nm ~) (pos 2) (start 0 15 1) (type 4))
        )
      )
    )
  )
  (schematic T
    (page PAGE1
      (part R5
        (dev A) (lib L) (pkg R) (at 910 1190 1) (rot 0) (mirror 0) (ref R5) (value 10k)
        (attrs
          (attr "Part Reference" R5 (at -21 2 1) (tj 2) (dt 1) (fid 8))
          (attr Value 10k (at 9 2 1) (tj 2) (dt 1) (fid 8))
        )
      )
      (textinst
        (text
          (at 870 1248 1)
          (s "03 / VBUS") (tj 0)
          (min 916 1248 1)
          (max 870 1260 1)
          (fid 7)
        )
      )
      (net ""
        (wire
          (id 1) (nm NRST) (start 1210 640 1) (end 1275 640 1)
          (alias
            (c 0.831373 0.188235 0.188235 1)
            (nm NRST)
            (at 1220 639.595 1)
            (fid 7)
          )
        )
      )
    )
  )
)`;

test("part props and page text use box top-left like Jupiter2", () => {
  const page = sceneFrom(HQ);
  const r5 = page.groups.find((g) => g.title === "R5");
  assert.ok(r5);
  const texts = page.prims.filter((p) => p.groupId === r5.id && p.kind === "text");
  const ref = texts.find((t) => t.text === "R5");
  const val = texts.find((t) => t.text === "10k");
  assert.ok(ref && val);
  assert.equal(ref.textAlign, "left");
  assert.equal(ref.textBaseline, "top");
  const rp = ref.pts![0];
  const vp = val.pts![0];
  assert.equal(rp.x, 889);
  assert.equal(rp.y, -1188);
  assert.equal(vp.x, 919);
  assert.equal(vp.y, -1188);

  const zone = page.prims.find((p) => p.kind === "text" && p.text === "03 / VBUS");
  assert.ok(zone);
  const zp = zone.pts![0];
  assert.equal(zp.x, 870);
  assert.equal(zp.y, -1260);
  assert.equal(zone.textAlign, "left");
  assert.equal(zone.textBaseline, "top");

  const alias = page.prims.find((p) => p.text === "NRST");
  assert.ok(alias);
  const ap = alias.pts![0];
  assert.equal(alias.textBaseline, "bottom");
  assert.equal(ap.x, 1220);
  assert.equal(ap.y, -639.595);
});