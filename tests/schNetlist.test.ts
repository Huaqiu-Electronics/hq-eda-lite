import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LiteServer } from "../src/http/server";
import { SessionHub } from "../src/session/hub";
import {
  buildHqpcbNetlist,
  exportHqpcbNetlist,
  formatHqpcbNetlistXml,
} from "../src/sch/exportHqpcbNetlist";

const SAMPLE = path.join(__dirname, "../samples/Sample.HQSch");
const REF_VNT = path.join(
  __dirname,
  "../../temp-samples/hqsch/Sample.vnt"
);

test("buildHqpcbNetlist exports packages/components/nets from Sample.HQSch", () => {
  assert.ok(fs.existsSync(SAMPLE), "missing " + SAMPLE);
  const doc = buildHqpcbNetlist(SAMPLE, {
    now: new Date("2026-12-04T10:00:00"),
    createSource: "Sample.HQSch",
  });
  assert.equal(doc.producer, "华秋 EDA");
  assert.equal(doc.version, "V1.0");
  assert.ok(doc.packages.length > 10, "packages");
  assert.ok(doc.components.length > 20, "components");
  assert.ok(doc.nets.length > 10, "nets");

  const refs = new Set(doc.components.map((c) => c.name));
  assert.ok(refs.has("R7"));
  assert.ok(refs.has("U1") || refs.has("U2") || refs.has("U3"));

  const gnd = doc.nets.find((n) => n.name === "GND");
  assert.ok(gnd, "GND net");
  assert.ok(gnd!.nodes.length >= 5, "GND should connect multiple pins");
  assert.ok(gnd!.nodes.every((n) => n.comp && n.pinnum));

  const xml = formatHqpcbNetlistXml(doc);
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(xml, /<PCB-Netlist Producer="华秋 EDA"/);
  assert.match(xml, /<package /);
  assert.match(xml, /<component /);
  assert.match(xml, /<net name="GND">/);
  assert.match(xml, /<node comp="/);
});

test("Sample.HQSch netlist covers most reference Sample.vnt nets", () => {
  if (!fs.existsSync(REF_VNT)) {
    // monorepo 外可选参考；缺失则跳过严格对比
    return;
  }
  const doc = buildHqpcbNetlist(SAMPLE);
  const ref = fs.readFileSync(REF_VNT, "utf8");
  const refNets = new Set(
    [...ref.matchAll(/<net name="([^"]+)"/g)].map((m) => m[1].toUpperCase())
  );
  const ours = new Set(doc.nets.map((n) => n.name.toUpperCase()));
  let hit = 0;
  for (const n of refNets) {
    if (ours.has(n)) hit++;
  }
  // 连通算法为 TS 简化版，至少命中参考网表一半以上命名网络
  assert.ok(
    hit / Math.max(1, refNets.size) >= 0.5,
    `named net overlap ${hit}/${refNets.size}`
  );

  const refComps = new Set(
    [...ref.matchAll(/<component name="([^"]+)"/g)].map((m) => m[1])
  );
  const ourComps = new Set(doc.components.map((c) => c.name));
  for (const c of refComps) {
    assert.ok(ourComps.has(c), "missing component " + c);
  }
});

test("GET /api/sch/netlist returns vnt xml and json", async () => {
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
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hqsch-netlist-"));
  const outVnt = path.join(tmp, "Sample.vnt");
  try {
    const created = await (
      await fetch("http://127.0.0.1:" + port + "/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ board: SAMPLE, readonly: true }),
      })
    ).json();
    assert.equal(created.ok, true);
    const sid = created.session.id;

    const xmlRes = await fetch(
      "http://127.0.0.1:" + port + "/api/sch/netlist?session=" + sid
    );
    assert.equal(xmlRes.status, 200);
    assert.match(xmlRes.headers.get("content-type") || "", /xml/);
    const xml = await xmlRes.text();
    assert.match(xml, /<netlist>/);
    assert.match(xml, /<PCB-Netlist/);

    const jsonRes = await fetch(
      "http://127.0.0.1:" +
        port +
        "/api/sch/netlist?session=" +
        sid +
        "&format=json"
    );
    assert.equal(jsonRes.status, 200);
    const body = await jsonRes.json();
    assert.equal(body.ok, true);
    assert.equal(body.format, "hqpcb");
    assert.ok(body.netlist.components.length > 0);

    const fileRes = await fetch("http://127.0.0.1:" + port + "/api/sch/netlist", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: sid, out: outVnt }),
    });
    assert.equal(fileRes.status, 200);
    const meta = await fileRes.json();
    assert.equal(meta.ok, true);
    assert.equal(meta.path, outVnt);
    assert.ok(fs.existsSync(outVnt));
    assert.match(fs.readFileSync(outVnt, "utf8"), /<netlist>/);

    // smoke export helper
    const { xml: again } = exportHqpcbNetlist(SAMPLE);
    assert.ok(again.includes("<component "));
  } finally {
    if (sessions.currentId) sessions.close(sessions.currentId);
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
});
