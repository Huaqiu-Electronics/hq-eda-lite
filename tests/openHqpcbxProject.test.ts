import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { RTreeDAO } from "../orm/RTreeJS";
import {
  OPEN_PROJECT_DAMAGED,
  OPEN_PROJECT_FAIL,
  OPEN_PROJECT_OK,
  closeOpenedProject,
  openHqpcbxText,
  readDictionaryScript,
} from "../orm/openHqpcbxProject";
import { LiteServer } from "../src/http/server";
import { SessionHub } from "../src/session/hub";

const SAMPLE = path.join(__dirname, "../samples/04_all_basics.hqpcbx");

function minimal(rows = "dict_version|1.0", extra = ""): string {
  return [
    "file:hq-pcbx|version:1.0|encoding:utf-8mb4",
    "begin:project_meta|key:TEXT:''|value:TEXT:''",
    rows,
    "end:project_meta",
    extra,
    "file:finish",
    "",
  ].filter((line) => line !== undefined).join("\n");
}

test("dictionary script version matches the bundled initialization file", () => {
  const script = readDictionaryScript();
  assert.equal(script.version, "1.0");
  assert.match(script.sql, /CREATE TABLE "trace_segment"/);
  assert.equal(path.basename(script.path), "HQPCBLite_Table_Initialization.sql");
});

test("complete project text builds dictionary tables and an RTree", () => {
  const text = minimal(
    "dict_version|1.0",
    [
      "begin:trace_segment|id:INTEGER:-1|layer_id:INTEGER:0|x1_mm:INTEGER:0|y1_mm:INTEGER:0|x2_mm:INTEGER:0|y2_mm:INTEGER:0|width_mm:INTEGER:0|raw_geom_json:TEXT:''",
      '100|1|0|0|1000000|0|200000|{"netId":2}',
      "end:trace_segment",
      "begin:component_instance|id:INTEGER:-1|refdes:TEXT:''|x_mm:INTEGER:0|y_mm:INTEGER:0|layer_id:INTEGER:0",
      "200|R1|12000000|-12000000|1",
      "end:component_instance",
    ].join("\n"),
  );
  const opened = openHqpcbxText(text);
  assert.equal(opened.message, OPEN_PROJECT_OK, opened.detail);
  assert.equal(opened.ok, true);
  assert.equal(opened.dictVersion, "1.0");
  assert.ok((opened.rowCount ?? 0) >= 3);
  assert.equal(opened.rtreeCount, 2);
  const db = opened.database!;
  try {
    const meta = db.prepare("SELECT value FROM project_meta WHERE key = 'dict_version'").get() as { value: string };
    assert.equal(meta.value, "1.0");
    const part = db.prepare("SELECT refdes, x_mm, y_mm FROM component_instance WHERE id = 200").get() as {
      refdes: string;
      x_mm: number | bigint;
      y_mm: number | bigint;
    };
    assert.equal(part.refdes, "R1");
    assert.equal(Number(part.x_mm), 12000000);
    assert.equal(Number(part.y_mm), -12000000);
    const dao = new RTreeDAO(db);
    const hits = dao.selectIntersecting(-1, 2_000_000, -1, 1);
    assert.equal(hits.length, 1);
    assert.equal(hits[0]!.id, 100);
    assert.equal(hits[0]!.net, 2);
    assert.equal(hits[0]!.layer, 1);
  } finally {
    db.close();
  }
});

test("incomplete project text is rejected as damaged", () => {
  const sample = fs.readFileSync(SAMPLE, "utf8");
  assert.equal(openHqpcbxText(sample.slice(0, 400)).message, OPEN_PROJECT_DAMAGED);
  assert.equal(openHqpcbxText(minimal("schema_version|1.0")).message, OPEN_PROJECT_DAMAGED);
  assert.equal(openHqpcbxText("file:hq-pcbx|version:1.0|encoding:utf-8mb4\nfile:finish\n").message, OPEN_PROJECT_DAMAGED);
  const unclosed = sample.replace(/\r?\nfile:finish\s*$/, "");
  assert.equal(openHqpcbxText(unclosed).message, OPEN_PROJECT_DAMAGED);
});

test("dictionary version without a matching initialization script fails the open", () => {
  const opened = openHqpcbxText(minimal("dict_version|9.9"));
  assert.equal(opened.ok, false);
  assert.equal(opened.message, OPEN_PROJECT_FAIL);
  assert.match(opened.detail || "", /9\.9/);
});

test("net names that start with a slash stay in their own column", () => {
  const opened = openHqpcbxText(minimal(
    "dict_version|1.0",
    [
      "begin:constraint_net|id:INTEGER:-1|netname:TEXT:''|netclass:TEXT:''",
      "3|/12Vext|power",
      "end:constraint_net",
    ].join("\n"),
  ));
  assert.equal(opened.message, OPEN_PROJECT_OK, opened.detail);
  const db = opened.database!;
  try {
    const row = db.prepare("SELECT id, netname, netclass FROM constraint_net").get() as {
      id: number | bigint;
      netname: string;
      netclass: string;
    };
    assert.equal(Number(row.id), 3);
    assert.equal(row.netname, "/12Vext");
    assert.equal(row.netclass, "power");
  } finally {
    db.close();
  }
});

test("duplicate primary keys fail after the file is structurally complete", () => {
  const opened = openHqpcbxText(minimal("dict_version|1.0\ndict_version|1.0"));
  assert.equal(opened.message, OPEN_PROJECT_FAIL, opened.detail);
});

test("sample hqpcbx opens into dictionary tables and a spatial index", () => {
  const opened = openHqpcbxText(fs.readFileSync(SAMPLE, "utf8"));
  assert.equal(opened.message, OPEN_PROJECT_OK, opened.detail);
  assert.equal(opened.dictVersion, "1.0");
  assert.ok((opened.rtreeCount ?? 0) > 0, "rtree rows " + opened.rtreeCount);
  const db = opened.database!;
  try {
    const parts = db.prepare("SELECT COUNT(*) AS n FROM component_instance").get() as { n: number | bigint };
    assert.equal(Number(parts.n), 3);
    const nets = db.prepare("SELECT netname FROM constraint_net ORDER BY id").all() as { netname: string }[];
    assert.deepEqual(nets.map((row) => row.netname), ["GND", "SIG", "VCC"]);
    const dao = new RTreeDAO(db);
    const hits = dao.selectAtPoint(20_000_000, -12_000_000);
    assert.ok(hits.some((hit) => hit.type === 31), "trace segment should cover the SIG run");
  } finally {
    db.close();
  }
});

test("POST /api/pcb/open reports the menu messages and opens a session", async () => {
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
  async function post(payload: unknown) {
    const body = JSON.stringify(payload);
    const res = await fetch("http://127.0.0.1:" + port + "/api/pcb/open", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    return { status: res.status, json: await res.json() as { ok: boolean; message: string; readonly?: boolean; session?: { viewUrl?: string; readonly?: boolean }; rtreeCount?: number } };
  }
  try {
    const damaged = await post({ name: "broken.hqpcbx", text: "not a project" });
    assert.equal(damaged.json.message, OPEN_PROJECT_DAMAGED);
    assert.equal(damaged.json.ok, false);

    const opened = await post({ path: SAMPLE });
    assert.equal(opened.json.message, OPEN_PROJECT_OK, JSON.stringify(opened.json));
    assert.equal(opened.json.ok, true);
    assert.equal(opened.json.readonly, false);
    assert.equal(opened.json.session?.readonly, false);
    assert.match(opened.json.session?.viewUrl || "", /readonly=0/);
    assert.match(opened.json.session?.viewUrl || "", /openNotice=/);
    assert.match(decodeURIComponent(opened.json.session?.viewUrl || ""), /打开工程文件成功/);
    assert.ok((opened.json.rtreeCount ?? 0) > 0);
  } finally {
    sessions.close(sessions.currentId);
    closeOpenedProject(SAMPLE);
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("a second hqpcbx open gets its own scene", async () => {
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
  function textFor(refdes: string) {
    return minimal(
      "dict_version|1.0",
      [
        "begin:component_instance|id:INTEGER:-1|refdes:TEXT:''|x_mm:INTEGER:0|y_mm:INTEGER:0|layer_id:INTEGER:0",
        "200|" + refdes + "|12000000|-12000000|1",
        "end:component_instance",
      ].join("\n"),
    );
  }
  async function post(name: string, text: string) {
    const res = await fetch("http://127.0.0.1:" + port + "/api/pcb/open", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, text }),
    });
    return await res.json() as { ok: boolean; message: string; session?: { viewUrl?: string } };
  }
  async function sceneOf(viewUrl: string) {
    const id = new URL(viewUrl).searchParams.get("session");
    const res = await fetch("http://127.0.0.1:" + port + "/api/pcb/scene?session=" + id);
    assert.equal(res.status, 200);
    return Buffer.from(await res.arrayBuffer()).toString("utf8");
  }
  try {
    const first = await post("电源.hqpcbx", textFor("R1"));
    const second = await post("主板.hqpcbx", textFor("R2"));
    assert.equal(first.message, OPEN_PROJECT_OK, JSON.stringify(first));
    assert.equal(second.message, OPEN_PROJECT_OK, JSON.stringify(second));
    const firstPath = new URL(first.session?.viewUrl || "").searchParams.get("path");
    const secondPath = new URL(second.session?.viewUrl || "").searchParams.get("path");
    assert.ok(firstPath && secondPath && firstPath !== secondPath);
    const firstScene = await sceneOf(first.session?.viewUrl || "");
    const secondScene = await sceneOf(second.session?.viewUrl || "");
    assert.match(firstScene, /"refdes":"R1"/);
    assert.match(secondScene, /"refdes":"R2"/);
    assert.doesNotMatch(secondScene, /"refdes":"R1"/);
  } finally {
    for (const rec of sessions.list()) sessions.close(rec.id);
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("save writes edits back to the same hqpcbx and refuses a readonly source", async () => {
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqpcb-save-"));
  const file = path.join(dir, "board.hqpcbx");
  const original = minimal("dict_version|1.0");
  fs.writeFileSync(file, original, "utf8");
  async function open() {
    const res = await fetch("http://127.0.0.1:" + port + "/api/pcb/open", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: file }),
    });
    return await res.json() as { ok: boolean; session?: { id?: string; viewUrl?: string } };
  }
  async function save(session: string) {
    const res = await fetch("http://127.0.0.1:" + port + "/api/pcb/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session, returnText: true }),
    });
    return { status: res.status, json: await res.json() as {
      ok: boolean;
      readonly?: boolean;
      message?: string;
      suggestedName?: string;
      text?: string;
    } };
  }
  try {
    const opened = await open();
    const session = opened.session?.id || new URL(opened.session?.viewUrl || "").searchParams.get("session") || "";
    sessions.documents.edit(file, (board) => {
      const row = board.rows("project_meta").find((item) => item.key === "dict_version");
      if (!row) throw new Error("missing dict_version");
      row.value = "1.0-edited";
    });
    const written = await save(session);
    assert.equal(written.json.ok, true, JSON.stringify(written.json));
    assert.match(fs.readFileSync(file, "utf8"), /1\.0-edited/);
    assert.match(written.json.text || "", /1\.0-edited/);

    fs.chmodSync(file, 0o444);
    sessions.documents.edit(file, (board) => {
      const row = board.rows("project_meta").find((item) => item.key === "dict_version");
      if (!row) throw new Error("missing dict_version");
      row.value = "should-not-write";
    });
    const blocked = await save(session);
    assert.equal(blocked.status, 403);
    assert.equal(blocked.json.readonly, true);
    assert.equal(blocked.json.suggestedName, "board_另存.hqpcbx");
    assert.match(blocked.json.message || "", /源文件为只读，不能保存。可以另存为 board_另存\.hqpcbx。/);
    assert.match(blocked.json.text || "", /should-not-write/);
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), /should-not-write/);
  } finally {
    try { fs.chmodSync(file, 0o666); } catch { /* already removed */ }
    fs.rmSync(dir, { recursive: true, force: true });
    for (const rec of sessions.list()) sessions.close(rec.id);
    closeOpenedProject(file);
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("save as writes another hqpcbx and leaves the source file unchanged", async () => {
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqpcb-saveas-"));
  const file = path.join(dir, "board.hqpcbx");
  const dest = path.join(dir, "other.hqpcbx");
  fs.writeFileSync(file, minimal("dict_version|1.0"), "utf8");
  try {
    const opened = await (await fetch("http://127.0.0.1:" + port + "/api/pcb/open", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: file }),
    })).json() as { session?: { id?: string; viewUrl?: string } };
    const session = opened.session?.id || new URL(opened.session?.viewUrl || "").searchParams.get("session") || "";
    sessions.documents.edit(file, (board) => {
      const row = board.rows("project_meta").find((item) => item.key === "dict_version");
      if (!row) throw new Error("missing dict_version");
      row.value = "save-as-copy";
    });
    const exported = await (await fetch("http://127.0.0.1:" + port + "/api/pcb/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session, exportOnly: true }),
    })).json() as { ok: boolean; text?: string };
    assert.equal(exported.ok, true);
    assert.match(exported.text || "", /save-as-copy/);
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), /save-as-copy/);

    const saved = await (await fetch("http://127.0.0.1:" + port + "/api/pcb/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session, path: dest }),
    })).json() as { ok: boolean; board?: string };
    assert.equal(saved.ok, true, JSON.stringify(saved));
    assert.equal(path.resolve(saved.board || ""), path.resolve(dest));
    assert.match(fs.readFileSync(dest, "utf8"), /save-as-copy/);
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), /save-as-copy/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    for (const rec of sessions.list()) sessions.close(rec.id);
    closeOpenedProject(file);
    closeOpenedProject(dest);
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("save accepts a directory and a project name", async () => {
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqpcb-save-name-"));
  const file = path.join(dir, "board.hqpcbx");
  const outDir = path.join(dir, "nested", "out");
  fs.writeFileSync(file, minimal("dict_version|1.0"), "utf8");
  try {
    const opened = await (await fetch("http://127.0.0.1:" + port + "/api/pcb/open", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: file }),
    })).json() as { session?: { id?: string } };
    sessions.documents.edit(file, (board) => {
      const row = board.rows("project_meta").find((item) => item.key === "dict_version");
      if (!row) throw new Error("missing dict_version");
      row.value = "named-save";
    });
    const saved = await (await fetch("http://127.0.0.1:" + port + "/api/pcb/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "string", directory: outDir, name: "demo" }),
    })).json() as { ok: boolean; message?: string; path?: string; name?: string; board?: string; detail?: string; error?: string };
    assert.equal(saved.ok, true, JSON.stringify(saved));
    assert.equal(saved.name, "demo.hqpcbx");
    assert.equal(saved.message, "已另存为 demo.hqpcbx");
    assert.equal(path.resolve(saved.path || ""), path.join(outDir, "demo.hqpcbx"));
    assert.equal(path.resolve(saved.board || ""), path.join(outDir, "demo.hqpcbx"));
    assert.match(fs.readFileSync(path.join(outDir, "demo.hqpcbx"), "utf8"), /named-save/);
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), /named-save/);
    assert.equal(sessions.get(opened.session?.id || "")?.board, path.resolve(path.join(outDir, "demo.hqpcbx")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    for (const rec of sessions.list()) sessions.close(rec.id);
    closeOpenedProject(file);
    closeOpenedProject(path.join(outDir, "demo.hqpcbx"));
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
