import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { LiteServer } from "../src/http/server";
import { SessionHub } from "../src/session/hub";
import {
  listSchPins,
  listSchWires,
  nearestPointOnSchWires,
} from "../src/sch/schQuery";

const SAMPLE = path.join(__dirname, "../samples/Sample.HQSch");

test("listSchPins finds U2 pin5/6 hotspots", () => {
  assert.ok(fs.existsSync(SAMPLE));
  const p5 = listSchPins(SAMPLE, { ref: "U2", number: "5" });
  assert.equal(p5.length, 1);
  assert.equal(p5[0].name, "VOUT");
  assert.equal(Math.round(p5[0].x), 1225);
  assert.equal(Math.round(p5[0].y), -1100);
  assert.equal(p5[0].side, "left");

  const p6 = listSchPins(SAMPLE, { ref: "U2", name: "LV" });
  assert.equal(p6.length, 1);
  assert.equal(p6[0].number, "6");
  assert.equal(Math.round(p6[0].x), 1335);
  assert.equal(Math.round(p6[0].y), -1060);
  assert.equal(p6[0].side, "right");
});

test("listSchWires and nearestPointOnSchWires for -VAA", () => {
  const segs = listSchWires(SAMPLE, { net: "-VAA", page: "PAGE1" });
  assert.ok(segs.length >= 2, "expected -VAA segments");
  const hitH = nearestPointOnSchWires(segs, 1140, -1100);
  assert.ok(hitH);
  assert.equal(hitH!.net, "-VAA");
  // 投影到水平 -VAA y=-980
  assert.ok(Math.abs(hitH!.y + 980) < 0.6 || Math.abs(hitH!.x - 1210) < 0.6 || Math.abs(hitH!.x - 1450) < 0.6);

  const hitV = nearestPointOnSchWires(segs, 1400, -1060);
  assert.ok(hitV);
  assert.equal(Math.round(hitV!.x), 1450);
  assert.equal(Math.round(hitV!.y), -1060);
});

test("GET /api/sch/pins and GET /api/sch/wires via HTTP", async () => {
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
        body: JSON.stringify({ board: SAMPLE, readonly: true }),
      })
    ).json() as { session: { id: string } };
    const sid = created.session.id;

    const pins = await (
      await fetch(
        "http://127.0.0.1:" +
          port +
          "/api/sch/pins?session=" +
          sid +
          "&ref=U2&number=6"
      )
    ).json() as { ok: boolean; pins: Array<{ name: string; x: number; y: number }> };
    assert.equal(pins.ok, true);
    assert.equal(pins.pins.length, 1);
    assert.equal(pins.pins[0].name, "LV");
    assert.equal(Math.round(pins.pins[0].x), 1335);

    const wires = await (
      await fetch(
        "http://127.0.0.1:" +
          port +
          "/api/sch/wires?session=" +
          sid +
          "&net=" +
          encodeURIComponent("-VAA")
      )
    ).json() as {
      ok: boolean;
      wires: Array<{ net: string; ends: Array<{ x: number; y: number }> }>;
    };
    assert.equal(wires.ok, true);
    assert.ok(wires.wires.length >= 1);
    assert.ok(wires.wires.every((w) => w.net === "-VAA"));
    assert.ok(wires.wires[0].ends.length === 2);
  } finally {
    for (const id of [...sessions.map.keys()]) sessions.close(id);
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
});
