import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createEmptyHqsch } from "../src/sch/createHqsch";
import { loadHqschScene } from "../src/sch/fromHqsch";
import { LiteServer } from "../src/http/server";
import { SessionHub } from "../src/session/hub";

test("createEmptyHqsch writes loadable blank SCHEMATIC1/PAGE1", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqsch-new-"));
  const out = path.join(dir, "blank.HQSch");
  const created = createEmptyHqsch({ hqsch: out, paper: "B" });
  assert.equal(created.schematic, "SCHEMATIC1");
  assert.equal(created.page, "PAGE1");
  assert.equal(created.paper, "B");
  assert.ok(fs.existsSync(out));
  const scene = loadHqschScene(out, { dark: false });
  assert.equal(scene.pages.length, 1);
  assert.equal(scene.pages[0].title, "SCHEMATIC1/PAGE1");
  assert.ok(scene.pages[0].frame, "page frame from sizeinfo");
  assert.ok((scene.pages[0].frame!.w || 0) > 0);
  // no wires / parts on blank
  const wires = scene.pages[0].prims.filter((p) => p.role === "wire");
  assert.equal(wires.length, 0);
  assert.throws(() => createEmptyHqsch({ hqsch: out }), /exists/);
});

test("POST /api/sch/new creates HQSch and returns session", async () => {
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
  const out = path.join(os.tmpdir(), "hqpcb-lite-sch-new-" + Date.now() + ".HQSch");
  try {
    const res = await fetch("http://127.0.0.1:" + port + "/api/sch/new", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: out, paper: "A4", overwrite: true }),
    });
    assert.equal(res.status, 201);
    const json = (await res.json()) as {
      ok: boolean;
      hqsch: string;
      schematic: string;
      page: string;
      paper: string;
      session?: { id: string; kind: string; viewUrl: string; board: string };
    };
    assert.equal(json.ok, true);
    assert.equal(json.hqsch, out);
    assert.equal(json.schematic, "SCHEMATIC1");
    assert.equal(json.page, "PAGE1");
    assert.equal(json.paper, "A4");
    assert.ok(json.session);
    assert.equal(json.session!.kind, "sch");
    assert.equal(json.session!.board, out);
    assert.match(json.session!.viewUrl, /\/schview\?/);
    assert.match(json.session!.viewUrl, new RegExp("session=" + json.session!.id));

    const sceneRes = await fetch(
      "http://127.0.0.1:" + port + "/api/sch/scene?session=" + json.session!.id,
      { headers: { "Accept-Encoding": "gzip" } }
    );
    assert.equal(sceneRes.status, 200);
    // node fetch decompresses gzip automatically
    const scene = (await sceneRes.json()) as { pages?: Array<{ title?: string }> };
    assert.equal((scene.pages || [])[0]?.title, "SCHEMATIC1/PAGE1");
  } finally {
    for (const id of [...sessions.map.keys()]) sessions.close(id);
    try {
      fs.unlinkSync(out);
    } catch {
      /* ignore */
    }
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
});
