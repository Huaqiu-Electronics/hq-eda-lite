import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LiteServer } from "../src/http/server";
import { SessionHub } from "../src/session/hub";
import { createEmptyHqsch } from "../src/sch/createHqsch";
import { SchSceneDoc } from "../src/sch/types";

test("SCH sessions edit in memory, track pages and only persist on successful save", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sch-document-"));
  const source = path.join(dir, "draft.HQSch");
  const copy = path.join(dir, "copy.HQSch");
  createEmptyHqsch({ hqsch: source, paper: "A4" });
  const original = fs.readFileSync(source);
  const sessions = new SessionHub({ mode: "single" });
  const lite = new LiteServer({
    assets: path.join(__dirname, "../pcbview"), plugins: path.join(__dirname, "../plugins"), sessions,
  });
  const server = http.createServer(lite.handler());
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    if (sessions.currentId) sessions.close(sessions.currentId);
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const base = "http://127.0.0.1:" + address.port + "/api/sch/";
  let session = sessions.create(source).id;
  async function post(api: string, data: object, ok = true) {
    const res = await fetch(base + api, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session, ...data }),
    });
    const body = await res.json();
    assert.equal(res.ok, ok, JSON.stringify(body));
    return body;
  }
  async function scene(theme = "light"): Promise<SchSceneDoc> {
    const res = await fetch(base + "scene?session=" + session + "&theme=" + theme);
    assert.equal(res.status, 200);
    return res.json();
  }
  assert.equal((await scene()).dirty, false);
  await post("page/delete", { page: "PAGE1" }, false);
  assert.equal((await scene()).dirty, false);
  await post("pages", { page: "SECOND" });
  await post("page/rename", { page: "SECOND", name: "RENAMED" });
  for (const theme of ["dark", "light"]) {
    const doc = await scene(theme);
    assert.equal(doc.dirty, true);
    assert.deepEqual(doc.pages.map(p => p.dirty), [false, true]);
    assert.ok(doc.pages[1].title.includes("RENAMED"));
  }
  await post("wire", { page: "PAGE1", x1: 10, y1: 10, x2: 30, y2: 10, net: "LIVE" });
  assert.deepEqual((await scene()).pages.map(p => p.dirty), [true, true]);
  const png = await fetch(base + "png?session=" + session + "&page=RENAMED&scale=1");
  assert.equal(png.status, 200);
  assert.ok((await png.arrayBuffer()).byteLength > 100);
  const byPath = await fetch(base + "scene?path=" + encodeURIComponent(source));
  assert.equal((await byPath.json()).pages.length, 2);
  const snapshot = (await post("save", { exportOnly: true })).text;
  assert.match(snapshot, /LIVE/);
  assert.match(snapshot, /RENAMED/);
  assert.deepEqual(fs.readFileSync(source), original);
  const bad = path.join(dir, "directory.HQSch");
  fs.mkdirSync(bad);
  await post("save", { path: bad }, false);
  assert.equal((await scene()).dirty, true);
  assert.equal((await post("save", { returnText: true })).text, snapshot);
  assert.equal(fs.readFileSync(source, "utf8"), snapshot);
  assert.ok((await scene()).pages.every(p => !p.dirty));
  await post("page/delete", { page: "RENAMED" });
  await post("page/delete", { page: "PAGE1" }, false);
  const deleted = await scene();
  assert.equal(deleted.dirty, true);
  assert.deepEqual(deleted.pages.map(p => p.dirty), [false]);
  await post("save", { path: copy });
  assert.equal((await scene()).dirty, false);
  assert.equal(fs.readFileSync(source, "utf8"), snapshot);
  assert.doesNotMatch(fs.readFileSync(copy, "utf8"), /RENAMED/);
  await post("pages", { page: "DISCARD" });
  sessions.close(session);
  session = sessions.create(copy).id;
  assert.equal((await scene()).pages.length, 1);
  assert.equal((await scene()).dirty, false);
});
