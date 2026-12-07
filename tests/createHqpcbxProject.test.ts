import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CREATE_PROJECT_FAIL,
  CREATE_PROJECT_OK,
  DEFAULT_PROJECT_NAME,
  LOAD_PROJECT_OK,
  LOAD_PROJECT_PENDING,
  closeOpenedProject,
  createHqpcbxProject,
  defaultProjectDirectory,
  loadHqpcbxSources,
} from "../orm";
import { LiteServer } from "../src/http/server";
import { SessionHub } from "../src/session/hub";

const NETLIST = `<?xml version="1.0" encoding="UTF-8"?>
<netlist>
  <package name="R0603" footprint="R0603">
    <pinmap>
      <pin name="A" number="1" />
      <pin name="B" number="2" />
    </pinmap>
  </package>
  <component name="R1" package="R0603" instance="R1" />
  <component name="R2" package="R0603" instance="R2" />
  <net name="GND">
    <node comp="R1" pinnum="1" />
    <node comp="R2" pinnum="2" />
  </net>
</netlist>
`;

test("default project directory is the user hqpcbprojects folder", () => {
  assert.equal(defaultProjectDirectory(), path.join(os.homedir(), "hqpcbprojects"));
  assert.equal(DEFAULT_PROJECT_NAME, "hqpcb_demo.hqpcbx");
});

test("create writes a dictionary project and keeps later saves on the same file", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqpcb-new-"));
  const netlist = path.join(dir, "board.vnt");
  fs.writeFileSync(netlist, NETLIST, "utf8");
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
  const file = path.join(dir, "demo.hqpcbx");
  try {
    const res = await fetch("http://127.0.0.1:" + port + "/api/pcb/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        directory: dir,
        name: "demo.hqpcbx",
        layerCount: 4,
        unit: "mil",
        netlist,
        stackComponents: true,
        footprintLibraries: [
          { path: path.join(dir, "lib-a"), enable: true },
          { path: path.join(dir, "lib-b"), enable: false },
        ],
      }),
    });
    const body = await res.json() as {
      ok: boolean;
      message: string;
      path?: string;
      layerCount?: number;
      unit?: string;
      rtreeCount?: number;
      componentCount?: number;
      netCount?: number;
      readonly?: boolean;
      session?: { id?: string; board?: string; readonly?: boolean };
    };
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.message, CREATE_PROJECT_OK);
    assert.equal(body.path, file);
    assert.equal(body.session?.board, file);
    assert.equal(body.readonly, false);
    assert.equal(body.session?.readonly, false);
    assert.equal(body.layerCount, 4);
    assert.equal(body.unit, "mil");
    assert.equal(body.componentCount, 2);
    assert.equal(body.netCount, 1);
    assert.equal(body.rtreeCount, 2);
    const text = fs.readFileSync(file, "utf8");
    assert.match(text, /dict_version\|1\.0/);
    assert.match(text, /file:finish/);
    assert.match(text, /Conductor4/);
    assert.match(text, /lib-a\|1/);
    assert.match(text, /lib-b\|0/);
    assert.match(text, /GND\|R1\|R0603\|1\|A\|R0603/);
    assert.match(text, /R1\|R1\|R0603\|0\|0\|0\|1/);
    assert.match(text, /R2\|R2\|R0603\|0\|0\|0\|1/);

    const session = body.session?.id || "";
    sessions.documents.edit(file, (board) => {
      const row = board.rows("project_meta").find((item) => item.key === "unit");
      if (!row) throw new Error("missing unit");
      row.value = "mil-saved";
    });
    const saved = await fetch("http://127.0.0.1:" + port + "/api/pcb/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session }),
    });
    const savedBody = await saved.json() as { ok: boolean; board?: string };
    assert.equal(savedBody.ok, true, JSON.stringify(savedBody));
    assert.equal(path.resolve(savedBody.board || ""), path.resolve(file));
    assert.match(fs.readFileSync(file, "utf8"), /mil-saved/);
  } finally {
    closeOpenedProject(file);
    for (const rec of sessions.list()) sessions.close(rec.id);
    fs.rmSync(dir, { recursive: true, force: true });
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("create rejects a bad layer count and spreads components when stacking is off", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqpcb-new-"));
  const netlist = path.join(dir, "board.vnt");
  fs.writeFileSync(netlist, NETLIST, "utf8");
  try {
    const rejected = createHqpcbxProject({ directory: dir, name: "bad.hqpcbx", layerCount: 1 });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.message, CREATE_PROJECT_FAIL);
    assert.equal(fs.existsSync(path.join(dir, "bad.hqpcbx")), false);

    const created = createHqpcbxProject({
      directory: dir,
      name: "spread.hqpcbx",
      netlist,
      stackComponents: false,
    });
    assert.equal(created.ok, true, created.detail);
    assert.equal(created.name, "spread.hqpcbx");
    const text = fs.readFileSync(created.path || "", "utf8");
    assert.match(text, /R1\|R1\|R0603\|0\|0\|0\|1/);
    assert.match(text, /R2\|R2\|R0603\|10000000\|0\|0\|1/);
    assert.equal(created.opened?.rtreeCount, 2);

    const again = createHqpcbxProject({ directory: dir, name: "spread.hqpcbx" });
    assert.equal(again.ok, true, again.detail);
    assert.equal(again.message, CREATE_PROJECT_OK);
    assert.match(fs.readFileSync(created.path || "", "utf8"), /R2\|R2\|R0603\|10000000\|/);

    const placeholder = path.join(dir, "empty.vnt");
    fs.writeFileSync(placeholder, "not a netlist yet\n", "utf8");
    const noted = createHqpcbxProject({
      directory: dir,
      name: "empty-net.hqpcbx",
      netlist: placeholder,
      footprintLibraries: [{ path: path.join(dir, "missing-lib"), enable: true }],
    });
    assert.equal(noted.ok, true, noted.detail);
    assert.equal(noted.netlistLoaded, false);
    assert.match(fs.readFileSync(noted.path || "", "utf8"), /empty\.vnt/);
  } finally {
    closeOpenedProject(path.join(dir, "spread.hqpcbx"));
    closeOpenedProject(path.join(dir, "empty-net.hqpcbx"));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("missing netlist and footprint paths are stored and loaded after they exist", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqpcb-later-"));
  const netlist = path.join(dir, "later.vnt");
  const library = path.join(dir, "footprints");
  try {
    const created = createHqpcbxProject({
      directory: dir,
      name: "later.hqpcbx",
      netlist,
      footprintLibraries: [{ path: library, enable: true }],
    });
    assert.equal(created.ok, true, created.detail);
    assert.equal(created.netlistLoaded, false);
    assert.equal(created.footprintCount, 0);
    assert.equal(created.libraries?.[0]?.exists, false);
    const pending = fs.readFileSync(created.path || "", "utf8");
    assert.match(pending, /netlist_path\|/);
    assert.match(pending, /later\.vnt/);
    assert.match(pending, /footprints\|1/);
    assert.doesNotMatch(pending, /\|R1\|/);

    const waiting = loadHqpcbxSources(created.path || "", {});
    assert.equal(waiting.ok, true, waiting.detail);
    assert.equal(waiting.message, LOAD_PROJECT_PENDING);
    assert.equal(waiting.netlistLoaded, false);

    fs.mkdirSync(library, { recursive: true });
    fs.writeFileSync(path.join(library, "SOT23.kicad_mod"), "(footprint SOT23)\n", "utf8");
    fs.writeFileSync(netlist, NETLIST, "utf8");
    const loaded = loadHqpcbxSources(created.path || "", {});
    assert.equal(loaded.ok, true, loaded.detail);
    assert.equal(loaded.message, LOAD_PROJECT_OK);
    assert.equal(loaded.netlistLoaded, true);
    assert.equal(loaded.componentCount, 2);
    assert.equal(loaded.footprintCount, 1);
    assert.equal(loaded.opened?.rtreeCount, 2);
    const text = fs.readFileSync(created.path || "", "utf8");
    assert.match(text, /GND\|R1\|R0603\|1\|A\|R0603/);
    assert.match(text, /R1\|R1\|R0603\|/);
    assert.match(text, /SOT23\|SOT23\|/);
  } finally {
    closeOpenedProject(path.join(dir, "later.hqpcbx"));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
