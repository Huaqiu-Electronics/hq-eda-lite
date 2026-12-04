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
  placeSchPart,
} from "../src/sch/hqschPartEdit";
import { loadHqschScene } from "../src/sch/fromHqsch";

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
