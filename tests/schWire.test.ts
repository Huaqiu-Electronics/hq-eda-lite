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
  deleteSchWire,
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

test("U2 pin hotspots align with file portinst (mapLocal Y)", () => {
  const scene = loadHqschScene(SAMPLE, { dark: false });
  const page = scene.pages.find((p) => p.title === "PAGE1") || scene.pages[0];
  assert.ok(page);
  const u2 = page.groups.find((g) => g.kind === "symbol" && g.title === "U2");
  assert.ok(u2 && u2.pins && u2.pins.length >= 8, "U2 symbol group");
  const byNum = new Map((u2.pins || []).map((p) => [String(p.number), p]));
  // 符号局部 Y 取反后落到纸面：pin5 VOUT (1225,-1040)，pin6 LV (1335,-1080)
  const p5 = byNum.get("5");
  const p6 = byNum.get("6");
  assert.ok(p5 && p6);
  assert.equal(Math.round(p5.x), 1225);
  assert.equal(Math.round(p5.y), -1040);
  assert.equal(Math.round(p6.x), 1335);
  assert.equal(Math.round(p6.y), -1080);
});

test("U2 pin5/pin6 stubs T-join existing -VAA and form junctions", () => {
  const work = tmpCopy(SAMPLE);
  const before = countSchWires(work, "PAGE1", "SCHEMATIC1");
  // pin5 VOUT (1225,-1040) 向下接到 -VAA y=-980；管脚朝左，竖线不沿管脚柱
  placeSchWire(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    x1: 1225,
    y1: -1040,
    x2: 1225,
    y2: -980,
    net: "DEMO_U2_5",
    snap_to_grid: false,
  });
  // pin6 LV (1335,-1080) 向右 T 到 -VAA 竖线 x=1450
  placeSchWire(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    x1: 1335,
    y1: -1080,
    x2: 1450,
    y2: -1080,
    net: "DEMO_U2_6",
    snap_to_grid: false,
  });
  assert.equal(countSchWires(work, "PAGE1", "SCHEMATIC1"), before + 2);

  const scene = loadHqschScene(work, { dark: false });
  const page = scene.pages.find((p) => p.title === "PAGE1") || scene.pages[0];
  assert.ok(page);
  const hasSeg = (x1: number, y1: number, x2: number, y2: number) =>
    page.prims.some((p) => {
      if (p.kind !== "line" || p.role !== "wire" || !p.pts || p.pts.length < 2) return false;
      const a = p.pts[0];
      const b = p.pts[1];
      return (
        (a.x === x1 && a.y === y1 && b.x === x2 && b.y === y2) ||
        (a.x === x2 && a.y === y2 && b.x === x1 && b.y === y1)
      );
    });
  assert.ok(hasSeg(1225, -1040, 1225, -980), "pin5 vertical stub");
  assert.ok(hasSeg(1335, -1080, 1450, -1080), "pin6 horizontal stub");

  const u2 = page.groups.find((g) => g.kind === "symbol" && g.title === "U2");
  const lv = u2?.pins?.find((p) => String(p.number) === "6");
  assert.ok(lv);
  assert.equal(Math.round(lv.x), 1335);
  assert.equal(Math.round(lv.y), -1080);

  const jn = page.prims.filter((p) => p.role === "junction");
  const at = (x: number, y: number) =>
    jn.some((p) => p.pts && Math.round(p.pts[0].x) === x && Math.round(p.pts[0].y) === y);
  assert.ok(at(1225, -980), "T-junction at pin5 onto -VAA");
  assert.ok(at(1450, -1080), "T-junction at pin6 onto -VAA");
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
    assert.equal(countSchWires(work, "PAGE1", "SCHEMATIC1"), before);
    const query = await fetch("http://127.0.0.1:" + port + "/api/sch/wires?session=" + sid + "&net=HTTP_WIRE");
    assert.equal((await query.json()).wires.length, 1);
  } finally {
    if (sessions.currentId) sessions.close(sessions.currentId);
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
});

test("deleteSchWire removes wire by id and by endpoints", () => {
  const work = tmpCopy(SAMPLE);
  const before = countSchWires(work, "PAGE1", "SCHEMATIC1");
  const placed = placeSchWire(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    x1: 120,
    y1: -180,
    x2: 280,
    y2: -180,
    net: "NET_DEL",
    snap_to_grid: false,
  });
  const id = placed.segments[0].id;
  assert.equal(countSchWires(work, "PAGE1", "SCHEMATIC1"), before + 1);
  assert.ok(readWireById(work, id, "PAGE1", "SCHEMATIC1"));

  const removed = deleteSchWire(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    id,
  });
  assert.equal(removed.deleted.length, 1);
  assert.equal(removed.deleted[0].id, id);
  assert.equal(removed.deleted[0].net, "NET_DEL");
  assert.deepEqual(removed.deleted[0].start, { x: 120, y: -180 });
  assert.equal(countSchWires(work, "PAGE1", "SCHEMATIC1"), before);
  assert.equal(readWireById(work, id, "PAGE1", "SCHEMATIC1"), null);

  const placed2 = placeSchWire(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    x1: 50,
    y1: -50,
    x2: 90,
    y2: -50,
    net: "NET_DEL2",
    snap_to_grid: false,
  });
  assert.equal(placed2.segments.length, 1);
  deleteSchWire(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    x1: 50,
    y1: -50,
    x2: 90,
    y2: -50,
  });
  assert.equal(countSchWires(work, "PAGE1", "SCHEMATIC1"), before);
});

test("POST /api/sch/wire broadcasts scene.reload on SCH SSE", async () => {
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

  const created = await (
    await fetch("http://127.0.0.1:" + port + "/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ board: work, readonly: false }),
    })
  ).json();
  const sid = created.session.id;

  const reload = await new Promise<{ reason?: string; kind?: string }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("SSE scene.reload timeout")), 5000);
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
              clearTimeout(timer);
              req.destroy();
              try {
                resolve(JSON.parse(data));
              } catch (e) {
                reject(e);
              }
            }
          }
        });
        res.on("error", (e) => {
          clearTimeout(timer);
          reject(e);
        });
      }
    );
    req.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });

    // 等 hello 后再编辑，避免竞态丢事件
    setTimeout(() => {
      void fetch("http://127.0.0.1:" + port + "/api/sch/wire", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          session: sid,
          schematic: "SCHEMATIC1",
          page: "PAGE1",
          x1: 10,
          y1: -10,
          x2: 80,
          y2: -10,
          net: "SSE_WIRE",
          snap_to_grid: false,
        }),
      }).then(async (r) => {
        if (!r.ok) {
          clearTimeout(timer);
          reject(new Error("wire HTTP " + r.status + " " + (await r.text())));
        }
      }, reject);
    }, 50);
  });

  try {
    assert.equal(reload.reason, "sch.wire");
    assert.equal(reload.kind, "sch");
  } finally {
    if (sessions.currentId) sessions.close(sessions.currentId);
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
});

test("DELETE /api/sch/wire broadcasts scene.reload and removes wire", async () => {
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

  const created = await (
    await fetch("http://127.0.0.1:" + port + "/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ board: work, readonly: false }),
    })
  ).json();
  const sid = created.session.id;

  const placedRes = await fetch("http://127.0.0.1:" + port + "/api/sch/wire", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      session: sid,
      schematic: "SCHEMATIC1",
      page: "PAGE1",
      x1: 20,
      y1: -20,
      x2: 70,
      y2: -20,
      net: "DEL_SSE",
      snap_to_grid: false,
    }),
  });
  assert.equal(placedRes.status, 201);
  const placedBody = await placedRes.json();
  const wireId = placedBody.wire.id;
  assert.ok(wireId);

  const reload = await new Promise<{ reason?: string; kind?: string }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("SSE scene.reload timeout")), 5000);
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
                if (parsed.reason === "sch.wire.delete") {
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
        res.on("error", (e) => {
          clearTimeout(timer);
          reject(e);
        });
      }
    );
    req.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });

    setTimeout(() => {
      void fetch("http://127.0.0.1:" + port + "/api/sch/wire/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session: sid, id: wireId }),
      }).then(async (r) => {
        if (!r.ok) {
          clearTimeout(timer);
          reject(new Error("delete HTTP " + r.status + " " + (await r.text())));
        }
      }, reject);
    }, 50);
  });

  try {
    assert.equal(reload.reason, "sch.wire.delete");
    assert.equal(reload.kind, "sch");
    assert.equal(countSchWires(work, "PAGE1", "SCHEMATIC1"), before);
    assert.equal(readWireById(work, wireId, "PAGE1", "SCHEMATIC1"), null);
  } finally {
    if (sessions.currentId) sessions.close(sessions.currentId);
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
});
