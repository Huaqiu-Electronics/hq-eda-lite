import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LiteServer } from "../src/http/server";
import { SessionHub } from "../src/session/hub";
import {
  createHqschLib,
  createLibPart,
  createLibSymbol,
  listLibEntries,
} from "../src/sch/hqschLibEdit";
import { placeSchPart } from "../src/sch/hqschPartEdit";
import { loadHqschScene } from "../src/sch/fromHqsch";

const SAMPLE = path.join(__dirname, "../samples/Sample.HQSch");

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "hqsch-lib-"));
}

function tmpCopy(src: string): string {
  const dir = tmpDir();
  const dest = path.join(dir, path.basename(src));
  fs.copyFileSync(src, dest);
  return dest;
}

test("createHqschLib + createLibPart/symbol and place from lib", () => {
  const dir = tmpDir();
  const libPath = path.join(dir, "Demo.HQSchLib");
  const created = createHqschLib({ path: libPath });
  assert.equal(created.created, true);
  assert.ok(fs.existsSync(libPath));

  const part = createLibPart(libPath, "hqschlib", {
    name: "DEMO_R",
    refdes: "R",
    pins: [
      { number: "1", name: "~", x: -20, y: 0, side: "left" },
      { number: "2", name: "~", x: 20, y: 0, side: "right" },
    ],
  });
  assert.equal(part.name, "DEMO_R");
  assert.equal(part.refdes, "R");

  const sym = createLibSymbol(libPath, "hqschlib", {
    name: "VCC_DEMO",
    kind: "power",
  });
  assert.equal(sym.kind, "global");

  const entries = listLibEntries(libPath);
  assert.ok(entries.some((e) => e.kind === "package" && e.name === "DEMO_R"));
  assert.ok(entries.some((e) => e.kind === "global" && e.name === "VCC_DEMO"));

  assert.throws(
    () => createLibPart(libPath, "hqschlib", { name: "DEMO_R" }),
    /already exists/
  );

  const work = tmpCopy(SAMPLE);
  const placed = placeSchPart(work, {
    libPath,
    part: "DEMO_R",
    x: 100,
    y: -200,
    snap_to_grid: false,
  });
  assert.equal(placed.pkg, "DEMO_R");
  assert.match(placed.ref, /^R\d+$/);
  assert.equal(placed.cacheInserted, true);

  const scene = loadHqschScene(work, { dark: false });
  const page = scene.pages.find((p) => p.title === "PAGE1") || scene.pages[0];
  assert.ok(page);
  assert.ok(
    page.groups.some((g) => g.title === placed.ref || g.detail === "DEMO_R"),
    "scene should show placed new part"
  );
});

test("POST /api/sch/lib/part into session cache broadcasts SSE", async () => {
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

    const reload = await new Promise<{ reason?: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("SSE timeout")), 5000);
      const req = http.get(
        "http://127.0.0.1:" + port + "/api/sch/events?session=" + encodeURIComponent(sid),
        (res) => {
          let buf = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            buf += chunk;
            const parts = buf.split("\n\n");
            buf = parts.pop() || "";
            for (const frame of parts) {
              const lines = frame.split("\n");
              let event = "message";
              let data = "";
              for (const line of lines) {
                if (line.startsWith("event:")) event = line.slice(6).trim();
                if (line.startsWith("data:")) data += line.slice(5).trim();
              }
              if (event === "scene.reload" && data) {
                try {
                  const parsed = JSON.parse(data);
                  if (parsed.reason === "sch.lib.part") {
                    clearTimeout(timer);
                    req.destroy();
                    resolve(parsed);
                  }
                } catch (e) {
                  clearTimeout(timer);
                  reject(e);
                }
              }
            }
          });
        }
      );
      req.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      setTimeout(() => {
        void fetch("http://127.0.0.1:" + port + "/api/sch/lib/part", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            session: sid,
            name: "SSE_PART",
            refdes: "U",
          }),
        }).then(async (r) => {
          if (!r.ok) {
            clearTimeout(timer);
            reject(new Error("HTTP " + r.status + " " + (await r.text())));
          }
        }, reject);
      }, 50);
    });

    assert.equal(reload.reason, "sch.lib.part");
    assert.ok(!listLibEntries(work).some(e => e.name === "SSE_PART"));
    const query = await fetch("http://127.0.0.1:" + port + "/api/sch/lib?session=" + sid);
    const listed = (await query.json()).entries as ReturnType<typeof listLibEntries>;
    assert.ok(listed.some((e) => e.kind === "package" && e.name === "SSE_PART"));
  } finally {
    for (const id of [...sessions.map.keys()]) sessions.close(id);
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
});
