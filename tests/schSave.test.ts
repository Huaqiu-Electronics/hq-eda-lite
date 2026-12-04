import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createEmptyHqsch, saveHqschFile } from "../src/sch/createHqsch";
import { LiteServer } from "../src/http/server";
import { SessionHub } from "../src/session/hub";

test("saveHqschFile copies and overwrites destination", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqsch-save-"));
  const src = path.join(dir, "a.HQSch");
  const dest = path.join(dir, "b.HQSch");
  createEmptyHqsch({ hqsch: src, paper: "B" });
  const saved = saveHqschFile(src, dest);
  assert.equal(saved.path, dest);
  assert.ok(saved.bytes > 0);
  assert.equal(fs.readFileSync(src, "utf8"), fs.readFileSync(dest, "utf8"));
  const again = saveHqschFile(src, src);
  assert.equal(again.path, src);
});

test("POST /api/sch/save confirms and save-as retargets session", async () => {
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqsch-save-api-"));
  const src = path.join(dir, "work.HQSch");
  const dest = path.join(dir, "copy.HQSch");
  createEmptyHqsch({ hqsch: src, paper: "A4" });
  try {
    const created = await (
      await fetch("http://127.0.0.1:" + port + "/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ board: src }),
      })
    ).json() as { session: { id: string; board: string } };
    const sid = created.session.id;

    const saved = await (
      await fetch("http://127.0.0.1:" + port + "/api/sch/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session: sid }),
      })
    ).json() as { ok: boolean; board: string; saved: { path: string; bytes: number } };
    assert.equal(saved.ok, true);
    assert.equal(saved.board, src);
    assert.equal(saved.saved.path, src);
    assert.ok(saved.saved.bytes > 0);

    const as = await (
      await fetch("http://127.0.0.1:" + port + "/api/sch/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session: sid, path: dest }),
      })
    ).json() as { ok: boolean; board: string; saved: { path: string } };
    assert.equal(as.ok, true);
    assert.equal(as.board, dest);
    assert.equal(as.saved.path, dest);
    assert.ok(fs.existsSync(dest));

    const got = await (
      await fetch("http://127.0.0.1:" + port + "/api/session/" + sid)
    ).json() as { session: { board: string; kind: string } };
    assert.equal(got.session.board, dest);
    assert.equal(got.session.kind, "sch");

    const exported = await (
      await fetch("http://127.0.0.1:" + port + "/api/sch/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session: sid, exportOnly: true }),
      })
    ).json() as { ok: boolean; text?: string };
    assert.equal(exported.ok, true);
    assert.match(exported.text || "", /^\(hqsch \(version 4\)/);
  } finally {
    for (const id of [...sessions.map.keys()]) sessions.close(id);
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
});
