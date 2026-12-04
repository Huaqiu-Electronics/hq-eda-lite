import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LiteServer } from "../src/http/server";
import { SessionHub } from "../src/session/hub";
import {
  countSchWires,
  normalizeSchWireGeometry,
  placeSchWire,
  readWireById,
} from "../src/sch/hqschEdit";
import { loadHqschScene } from "../src/sch/fromHqsch";

const SAMPLE = path.join(__dirname, "../samples/Sample.HQSch");

function tmpCopy(src: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqsch-wire-"));
  const dest = path.join(dir, path.basename(src));
  fs.copyFileSync(src, dest);
  return dest;
}

test("normalizeSchWireGeometry snaps and flips Y for file coords", () => {
  const g = normalizeSchWireGeometry({
    x1: 103,
    y1: -207,
    x2: 297,
    y2: -207,
    snap_to_grid: true,
    grid: 10,
  });
  assert.deepEqual(g.points, [
    { x: 100, y: -210 },
    { x: 300, y: -210 },
  ]);
  assert.deepEqual(g.filePoints, [
    { x: 100, y: 210 },
    { x: 300, y: 210 },
  ]);
});

test("normalizeSchWireGeometry rejects diagonal", () => {
  assert.throws(
    () =>
      normalizeSchWireGeometry({
        x1: 0,
        y1: 0,
        x2: 10,
        y2: 10,
        snap_to_grid: false,
      }),
    /horizontal or vertical/
  );
});

test("placeSchWire appends orthogonal wire into Sample.HQSch copy", () => {
  assert.ok(fs.existsSync(SAMPLE), "missing " + SAMPLE);
  const work = tmpCopy(SAMPLE);
  const before = countSchWires(work, "PAGE1", "SCHEMATIC1");
  const placed = placeSchWire(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    x1: 100,
    y1: -200,
    x2: 300,
    y2: -200,
    net: "NET_API_DEMO",
    snap_to_grid: true,
  });
  assert.equal(placed.schematic, "SCHEMATIC1");
  assert.equal(placed.page, "PAGE1");
  assert.equal(placed.net, "NET_API_DEMO");
  assert.equal(placed.segments.length, 1);
  assert.equal(countSchWires(work, "PAGE1", "SCHEMATIC1"), before + 1);

  const wireId = placed.segments[0].id;
  const raw = readWireById(work, wireId, "PAGE1", "SCHEMATIC1");
  assert.ok(raw);
  assert.equal(raw!.nm, "NET_API_DEMO");
  assert.deepEqual(raw!.start, { x: 100, y: 200 });
  assert.deepEqual(raw!.end, { x: 300, y: 200 });

  const scene = loadHqschScene(work, { dark: false });
  const page = scene.pages.find((p) => p.title === "PAGE1") || scene.pages[0];
  assert.ok(page);
  const hit = page.prims.some(
    (p) =>
      p.kind === "line" &&
      p.role === "wire" &&
      p.pts &&
      p.pts.length >= 2 &&
      p.pts[0].x === 100 &&
      p.pts[0].y === -200 &&
      p.pts[1].x === 300 &&
      p.pts[1].y === -200
  );
  assert.ok(hit, "scene should contain placed wire with Y-down coords");
});

test("placeSchWire polyline creates multiple segments", () => {
  const work = tmpCopy(SAMPLE);
  const before = countSchWires(work, "PAGE1", "SCHEMATIC1");
  const placed = placeSchWire(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    points: [
      [50, -50],
      [150, -50],
      [150, -150],
    ],
    net: "POLY_DEMO",
    snap_to_grid: false,
  });
  assert.equal(placed.segments.length, 2);
  assert.equal(countSchWires(work, "PAGE1", "SCHEMATIC1"), before + 2);
});

test("POST /api/sch/wire places wire via HTTP session", async () => {
  const work = tmpCopy(SAMPLE);
  const before = countSchWires(work, "PAGE1", "SCHEMATIC1");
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
    assert.equal(created.ok, true);
    const sid = created.session.id;

    const res = await fetch("http://127.0.0.1:" + port + "/api/sch/wire", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        session: sid,
        schematic: "SCHEMATIC1",
        page: "PAGE1",
        x1: 400,
        y1: -100,
        x2: 500,
        y2: -100,
        net: "HTTP_WIRE",
        snap_to_grid: false,
      }),
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.wire.net, "HTTP_WIRE");
    assert.equal(body.wire.start.x, 400);
    assert.equal(body.wire.start.y, -100);
    assert.equal(countSchWires(work, "PAGE1", "SCHEMATIC1"), before + 1);
  } finally {
    if (sessions.currentId) sessions.close(sessions.currentId);
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
});
