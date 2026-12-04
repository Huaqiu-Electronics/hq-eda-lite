import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { exportSchPagePng } from "../src/export/schPng";
import { LiteServer } from "../src/http/server";
import { SessionHub } from "../src/session/hub";

const SAMPLE = path.join(__dirname, "../samples/Sample.HQSch");

function tmpCopy(src: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqsch-png-"));
  const dest = path.join(dir, path.basename(src));
  fs.copyFileSync(src, dest);
  return dest;
}

test("exportSchPagePng renders Sample PAGE1 with PNG magic", () => {
  const work = tmpCopy(SAMPLE);
  const result = exportSchPagePng(work, {
    page: "PAGE1",
    scale: 1,
    theme: "light",
  });
  assert.ok(result.png.length > 100);
  assert.equal(result.png[0], 0x89);
  assert.equal(result.png[1], 0x50); // P
  assert.equal(result.png[2], 0x4e); // N
  assert.equal(result.png[3], 0x47); // G
  assert.ok(result.width >= 16 && result.height >= 16);
  assert.match(String(result.pageTitle), /PAGE1/i);

  const decoded = PNG.sync.read(result.png);
  assert.equal(decoded.width, result.width);
  assert.equal(decoded.height, result.height);
});

test("POST /api/sch/png writes out= and accepts pageIndex", async () => {
  const work = tmpCopy(SAMPLE);
  const out = path.join(path.dirname(work), "page0.png");
  const sessions = new SessionHub({
    mode: "multi",
    baseUrl: "http://127.0.0.1",
  });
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
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const created = await fetch(`${base}/api/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ board: work, readonly: true }),
    }).then((r) => r.json());
    const sid = created.session?.id;
    assert.ok(sid);

    const res = await fetch(`${base}/api/sch/png`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session: sid,
        pageIndex: 0,
        out,
        scale: 1,
      }),
    }).then((r) => r.json());
    assert.equal(res.ok, true);
    assert.equal(res.pageIndex, 0);
    assert.ok(fs.existsSync(out));
    assert.ok(fs.statSync(out).size > 100);

    const bin = await fetch(
      `${base}/api/sch/png?session=${encodeURIComponent(sid)}&page=PAGE1&scale=1`
    );
    assert.equal(bin.status, 200);
    assert.match(String(bin.headers.get("content-type")), /image\/png/i);
    const buf = Buffer.from(await bin.arrayBuffer());
    assert.equal(buf[0], 0x89);
    assert.equal(buf[1], 0x50);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
