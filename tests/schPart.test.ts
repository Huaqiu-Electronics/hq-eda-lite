import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LiteServer } from "../src/http/server";
import { SessionHub } from "../src/session/hub";
import {
  deleteSchPart,
  listSchParts,
  moveSchPart,
  placeSchPart,
  rotateSchPart,
} from "../src/sch/hqschPartEdit";
import { loadHqschScene } from "../src/sch/fromHqsch";
import { listSchPins } from "../src/sch/schQuery";

const SAMPLE = path.join(__dirname, "../samples/Sample.HQSch");
const HQ_LIB = path.join(__dirname, "../samples/libs/RC0603FR-075K1L.HQSchLib");
const KICAD_LIB = path.join(__dirname, "../samples/libs/Device_R.kicad_sym");

function tmpCopy(src: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqsch-part-"));
  const dest = path.join(dir, path.basename(src));
  fs.copyFileSync(src, dest);
  return dest;
}

test("placeSchPart from design cache / HQSchLib / kicad_sym and delete", () => {
  assert.ok(fs.existsSync(SAMPLE));
  assert.ok(fs.existsSync(HQ_LIB));
  assert.ok(fs.existsSync(KICAD_LIB));
  const work = tmpCopy(SAMPLE);
  const before = listSchParts(work, { page: "PAGE1" }).length;

  const fromCache = placeSchPart(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    pkg: "LM358N",
    x: 100,
    y: -100,
    snap_to_grid: false,
  });
  assert.equal(fromCache.source, "cache");
  assert.equal(fromCache.pkg, "LM358N");
  assert.match(fromCache.ref, /^U\d+$/);
  assert.equal(fromCache.cacheInserted, false);

  const fromHq = placeSchPart(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    libPath: HQ_LIB,
    part: "RC0603FR-075K1L",
    x: 220,
    y: -100,
    snap_to_grid: false,
  });
  assert.equal(fromHq.source, "hqschlib");
  assert.equal(fromHq.pkg, "RC0603FR-075K1L");
  assert.equal(fromHq.cacheInserted, true);
  assert.match(fromHq.ref, /^R\d+$/);
  const placedText = fs.readFileSync(work, "utf8");
  const placedAt = placedText.indexOf("(part " + fromHq.ref + "\n");
  const placedSlice = placedText.slice(placedAt, placedAt + 2500);
  assert.match(
    placedSlice,
    new RegExp("\\(attr \"Part Reference\" " + fromHq.ref + " \\(at -3 -35 ")
  );

  const fromKi = placeSchPart(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    libPath: KICAD_LIB,
    part: "R",
    x: 340,
    y: -100,
    snap_to_grid: false,
  });
  assert.equal(fromKi.source, "kicad_sym");
  assert.ok(fromKi.pkg === "R" || fromKi.pkg.endsWith("_R") || fromKi.pkg.includes("R"));
  assert.match(fromKi.ref, /^R\d+$/);

  const listed = listSchParts(work, { page: "PAGE1" });
  assert.equal(listed.length, before + 3);
  assert.ok(listed.some((p) => p.ref === fromHq.ref));

  const scene = loadHqschScene(work, { dark: false });
  const page = scene.pages.find((p) => p.title === "PAGE1") || scene.pages[0];
  assert.ok(page);
  assert.ok(
    page.groups.some((g) => g.title === fromHq.ref || g.detail === "RC0603FR-075K1L"),
    "scene should contain HQSchLib part"
  );

  const removed = deleteSchPart(work, { ref: fromHq.ref, page: "PAGE1" });
  assert.equal(removed.deleted.length, 1);
  assert.equal(removed.deleted[0].ref, fromHq.ref);
  assert.equal(listSchParts(work, { page: "PAGE1" }).length, before + 2);
});

test("POST /api/sch/part and delete broadcast scene.reload", async () => {
  const work = tmpCopy(SAMPLE);
  const sessions = new SessionHub({ mode: "multi", baseUrl: "http://127.0.0.1" });
  const lite = new LiteServer({
    assets: path.join(__dirname, "../pcbview"),
    plugins: path.join(__dirname, "../plugins"),
    sessions,
  });
  const server = http.createServer((req, res) => {
    lite.dispatch(req, res).catch((error) => {
      res.writeHead(500);
      res.end(String(error));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  try {
    const created = await (
      await fetch("http://127.0.0.1:" + port + "/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ board: work, readonly: false }),
      })
    ).json();
    const sid = created.session.id;

    const events: Array<{ type: string; data: string }> = [];
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("SSE timeout")), 8000);
      void (async () => {
        try {
          const res = await fetch(
            "http://127.0.0.1:" + port + "/api/sch/events?session=" + sid
          );
          assert.equal(res.status, 200);
          const reader = res.body!.getReader();
          const dec = new TextDecoder();
          let buf = "";
          let gotPlace = false;
          let gotDelete = false;

          const pump = async (): Promise<void> => {
            while (!gotPlace || !gotDelete) {
              const { done, value } = await reader.read();
              if (done) break;
              buf += dec.decode(value, { stream: true });
              let idx;
              while ((idx = buf.indexOf("\n\n")) >= 0) {
                const chunk = buf.slice(0, idx);
                buf = buf.slice(idx + 2);
                const lines = chunk.split("\n");
                let type = "message";
                let data = "";
                for (const line of lines) {
                  if (line.startsWith("event:")) type = line.slice(6).trim();
                  if (line.startsWith("data:")) data += line.slice(5).trim();
                }
                events.push({ type, data });
                if (type === "scene.reload") {
                  try {
                    const payload = JSON.parse(data || "{}") as { reason?: string };
                    if (payload.reason === "sch.part.place") gotPlace = true;
                    if (payload.reason === "sch.part.delete") gotDelete = true;
                  } catch {
                    /* ignore */
                  }
                }
              }
            }
            reader.cancel().catch(() => undefined);
            clearTimeout(timer);
            resolve();
          };

          void pump();

          const placeRes = await fetch("http://127.0.0.1:" + port + "/api/sch/part", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              session: sid,
              libPath: HQ_LIB,
              part: "RC0603FR-075K1L",
              x: 150,
              y: -250,
              snap_to_grid: false,
            }),
          });
          assert.equal(placeRes.status, 201);
          const placeJson = (await placeRes.json()) as {
            part: { id: number; ref: string };
          };
          assert.ok(placeJson.part.id);
          assert.ok(placeJson.part.ref);

          const delRes = await fetch(
            "http://127.0.0.1:" + port + "/api/sch/part/delete",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ session: sid, id: placeJson.part.id }),
            }
          );
          assert.equal(delRes.status, 200);
          const delJson = (await delRes.json()) as { count: number };
          assert.equal(delJson.count, 1);
        } catch (e) {
          clearTimeout(timer);
          reject(e);
        }
      })();
    });

    assert.ok(
      events.some((e) => e.type === "scene.reload" && e.data.includes("sch.part.place")),
      "SSE sch.part.place"
    );
    assert.ok(
      events.some((e) => e.type === "scene.reload" && e.data.includes("sch.part.delete")),
      "SSE sch.part.delete"
    );
  } finally {
    for (const id of [...sessions.map.keys()]) sessions.close(id);
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
});

test("rotateSchPart advances rot and rebakes portinst", () => {
  const work = tmpCopy(SAMPLE);
  const placed = placeSchPart(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    pkg: "LM358N",
    x: 100,
    y: -100,
    snap_to_grid: false,
  });
  const before = fs.readFileSync(work, "utf8");
  const idMark = "(id " + placed.id + ")";
  const slice = before.slice(before.indexOf(idMark), before.indexOf(idMark) + 80000);
  const hot = /\(hot\s+(-?[\d.]+)\s+(-?[\d.]+)/.exec(slice);
  assert.ok(hot);
  const rotated = rotateSchPart(work, { id: placed.id, page: "PAGE1" });
  assert.equal(rotated.parts.length, 1);
  assert.equal(rotated.parts[0].previousRot, 0);
  assert.equal(rotated.parts[0].rot, 1);
  const listed = listSchParts(work, { page: "PAGE1", ref: placed.ref });
  assert.equal(listed[0].rot, 1);
  const after = fs.readFileSync(work, "utf8");
  const afterAt = after.indexOf(idMark);
  const afterSlice = after.slice(afterAt, afterAt + 80000);
  const hot2 = /\(hot\s+(-?[\d.]+)\s+(-?[\d.]+)/.exec(afterSlice);
  assert.ok(hot2);
  // portinst stores a Y-up offset. Verify the rotation against both the file and viewer.
  assert.equal(Number(hot2[1]), -Number(hot[2]));
  assert.equal(Number(hot2[2]), Number(hot[1]));
  const pins = listSchPins(work, { page: "PAGE1", ref: placed.ref });
  const baked = [...afterSlice.matchAll(/\(hot\s+(-?[\d.]+)\s+(-?[\d.]+)/g)].slice(0, pins.length);
  assert.deepEqual(pins.map(p => p.number), ["1", "2", "3", "4", "8"]);
  assert.deepEqual(pins.map(p => [p.x, p.y]),
    baked.map(m => [100 + Number(m[1]), -100 - Number(m[2])]));
  const abs = rotateSchPart(work, { ref: placed.ref, page: "PAGE1", rot: 0 });
  assert.equal(abs.parts[0].rot, 0);
});

test("moveSchPart translates the instance origin and leaves local pins", () => {
  const work = tmpCopy(SAMPLE);
  const placed = placeSchPart(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    pkg: "LM358N",
    x: 100,
    y: -100,
    snap_to_grid: false,
  });
  const before = fs.readFileSync(work, "utf8");
  const idMark = "(id " + placed.id + ")";
  const slice = before.slice(before.indexOf(idMark), before.indexOf(idMark) + 80000);
  const ats = [...slice.matchAll(/\(at\s+(-?[\d.]+)\s+(-?[\d.]+)/g)];
  const hot = /\(hot\s+(-?[\d.]+)\s+(-?[\d.]+)/.exec(slice);
  assert.ok(ats.length >= 2);
  assert.ok(hot);
  const moved = moveSchPart(work, { id: placed.id, page: "PAGE1", x: 250, y: -40 });
  assert.equal(moved.parts[0].previousX, 100);
  assert.equal(moved.parts[0].previousY, -100);
  assert.equal(moved.parts[0].x, 250);
  assert.equal(moved.parts[0].y, -40);
  const listed = listSchParts(work, { page: "PAGE1", ref: placed.ref });
  assert.equal(listed[0].x, 250);
  assert.equal(listed[0].y, -40);
  const after = fs.readFileSync(work, "utf8");
  const afterSlice = after.slice(after.indexOf(idMark), after.indexOf(idMark) + 80000);
  const ats2 = [...afterSlice.matchAll(/\(at\s+(-?[\d.]+)\s+(-?[\d.]+)/g)];
  const hot2 = /\(hot\s+(-?[\d.]+)\s+(-?[\d.]+)/.exec(afterSlice);
  assert.equal(Number(ats2[0][1]), 250);
  assert.equal(Number(ats2[0][2]), 40);
  assert.equal(Number(ats2[1][1]), Number(ats[1][1]));
  assert.equal(Number(ats2[1][2]), Number(ats[1][2]));
  assert.ok(hot2);
  assert.equal(hot2[1], hot[1]);
  assert.equal(hot2[2], hot[2]);
  const rel = moveSchPart(work, { ref: placed.ref, page: "PAGE1", dx: 10, dy: 20 });
  assert.equal(rel.parts[0].x, 260);
  assert.equal(rel.parts[0].y, -20);
  assert.throws(() => moveSchPart(work, { id: placed.id, page: "PAGE1" }), /provide x and y/);
});

test("pin name and number follow canvas side after rotate", () => {
  const work = tmpCopy(SAMPLE);
  const placed = placeSchPart(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    pkg: "LM358N",
    x: 100,
    y: -100,
    snap_to_grid: false,
  });

  function labels(rotFile: string) {
    const scene = loadHqschScene(rotFile, { dark: false });
    const page = scene.pages.find((p) =>
      p.groups.some((g) => g.title === placed.ref)
    );
    assert.ok(page);
    const group = page.groups.find((g) => g.title === placed.ref);
    assert.ok(group);
    const pin = (name: string) => {
      const row = group.pins?.find((p) => p.name === name);
      assert.ok(row, name);
      return row;
    };
    const text = (value: string) => {
      const prim = page.prims.find(
        (p) => p.groupId === group.id && p.kind === "text" && p.text === value
      );
      assert.ok(prim, value);
      return prim;
    };
    return { pin, text };
  }

  const flat = labels(work);
  const out = flat.pin("OUTA");
  const outName = flat.text("OUTA");
  assert.ok(!outName.textAngle);
  assert.equal(outName.textAlign, "right");
  assert.equal(outName.textBaseline, "alphabetic");
  assert.ok(outName.pts[0].x < out.x0);
  const outFh = outName.fontHt && outName.fontHt > 0 ? outName.fontHt : 8;
  assert.ok(Math.abs(outName.pts[0].y - (out.y0 + outFh * 0.36)) < 0.6);
  const outNum = flat.text("1");
  assert.ok(!outNum.textAngle);
  assert.equal(outNum.textAlign, "center");
  assert.equal(outNum.textBaseline, "top");
  const outMidY = (out.y0 + out.y) / 2;
  const numFh = outNum.fontHt && outNum.fontHt > 0 ? outNum.fontHt : 8;
  assert.ok(
    Math.abs(outNum.pts[0].y - (outMidY - 2 - numFh)) < 0.6
  );

  const vcc = flat.pin("VCC");
  const vccName = flat.text("VCC");
  assert.equal(vccName.textAngle, -90);
  assert.ok(Math.abs(vccName.pts[0].x - vcc.x0) < 0.5);
  assert.ok(vccName.pts[0].y > vcc.y0);
  const vccNum = flat.text(vcc.number);
  assert.equal(vccNum.textAngle, -90);
  const vccMidX = (vcc.x0 + vcc.x) / 2;
  assert.ok(vccNum.pts[0].x < vccMidX);

  const vee = flat.pin("VEE/GND");
  const veeName = flat.text("VEE/GND");
  assert.equal(veeName.textAngle, -90);
  assert.ok(Math.abs(veeName.pts[0].x - vee.x0) < 0.5);
  assert.ok(veeName.pts[0].y < vee.y0);

  rotateSchPart(work, { id: placed.id, page: "PAGE1", schematic: "SCHEMATIC1" });
  const turned = labels(work);
  const outTurned = turned.pin("OUTA");
  const outNameTurned = turned.text("OUTA");
  assert.equal(outNameTurned.textAngle, -90);
  assert.ok(Math.abs(outNameTurned.pts[0].x - outTurned.x0) < 0.5);
  assert.ok(outNameTurned.pts[0].y > outTurned.y0);
  const outNumTurned = turned.text("1");
  assert.equal(outNumTurned.textAngle, -90);
  const midX = (outTurned.x0 + outTurned.x) / 2;
  assert.ok(outNumTurned.pts[0].x < midX);
});
