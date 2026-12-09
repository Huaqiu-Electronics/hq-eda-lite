import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LiteServer } from "../src/http/server";
import { loadHqschScene } from "../src/sch/fromHqsch";
import { SessionHub } from "../src/session/hub";
import {
  deleteSchSymbol,
  listSchSymbols,
  moveSchSymbol,
  placeSchSymbol,
  rotateSchSymbol,
} from "../src/sch/hqschSymbolEdit";

const SAMPLE = path.join(__dirname, "../samples/Sample.HQSch");
const MUSIC = path.join(__dirname, "../samples/music.HQSch");

test("power symbol 名称 uses the Name attribute, not the symbol definition", () => {
  const scene = loadHqschScene(MUSIC, { dark: false });
  const page = scene.pages.find((p) => p.navTitle === "SCHEMATIC1/PAGE1");
  assert.ok(page);
  const vcc = page.groups.find(
    (g) =>
      g.symbolKind === "power" &&
      g.detail === "VCC" &&
      g.props?.some((r) => r.key === "名称" && r.value === "+3V3")
  );
  assert.ok(vcc);
  const placed = page.groups.find((g) => g.detail === "GND_FIELD_SIGNAL");
  if (placed) {
    assert.equal(placed.props?.find((r) => r.key === "名称")?.value, "gnd");
  }
});

function tmpCopy(src: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqsch-sym-"));
  const dest = path.join(dir, path.basename(src));
  fs.copyFileSync(src, dest);
  return dest;
}

test("placeSchSymbol from design cache, list, and delete", () => {
  assert.ok(fs.existsSync(SAMPLE));
  const work = tmpCopy(SAMPLE);
  const before = listSchSymbols(work, { page: "PAGE1", symbol: "GND_FIELD_SIGNAL" }).length;

  const placed = placeSchSymbol(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    symbol: "GND_FIELD_SIGNAL",
    kind: "ground",
    x: 180,
    y: -420,
    snap_to_grid: false,
  });
  assert.equal(placed.kind, "global");
  assert.equal(placed.symbol, "GND_FIELD_SIGNAL");
  assert.equal(placed.net, "GND");
  assert.equal(placed.cacheInserted, false);
  assert.equal(placed.x, 180);
  assert.equal(placed.y, -420);
  const written = fs.readFileSync(work, "utf8");
  assert.match(written, /\(attr Name GND \(at 170 410 1\)/);

  const listed = listSchSymbols(work, {
    page: "PAGE1",
    kind: "power",
    symbol: "GND_FIELD_SIGNAL",
  });
  assert.equal(listed.length, before + 1);
  assert.ok(listed.some((s) => s.id === placed.id && s.net === "GND"));

  const removed = deleteSchSymbol(work, { id: placed.id, page: "PAGE1" });
  assert.equal(removed.deleted.length, 1);
  assert.equal(removed.deleted[0].id, placed.id);
  assert.equal(
    listSchSymbols(work, { page: "PAGE1", symbol: "GND_FIELD_SIGNAL" }).length,
    before
  );
});

test("POST /api/sch/symbol lists, places, and deletes with SSE", async () => {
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
  const base = "http://127.0.0.1:" + port;

  try {
    const created = (await (
      await fetch(base + "/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ board: work, readonly: false }),
      })
    ).json()) as { session: { id: string } };
    const sid = created.session.id;

    const listed = (await (
      await fetch(base + "/api/sch/symbol?session=" + sid + "&page=PAGE1&symbol=VCC_ARROW")
    ).json()) as { ok: boolean; count: number; symbols: Array<{ symbol: string }> };
    assert.equal(listed.ok, true);
    assert.ok(listed.count >= 1);
    assert.equal(listed.symbols[0].symbol, "VCC_ARROW");

    const events: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("SSE timeout")), 8000);
      void (async () => {
        try {
          const res = await fetch(base + "/api/sch/events?session=" + sid);
          assert.equal(res.status, 200);
          const reader = res.body!.getReader();
          const dec = new TextDecoder();
          let buf = "";
          let gotPlace = false;
          let gotDelete = false;
          const pump = async (): Promise<void> => {
            while (!gotPlace || !gotDelete) {
              const { done, value } = await reader.read();
              if (done) break;
              buf += dec.decode(value, { stream: true });
              let idx;
              while ((idx = buf.indexOf("\n\n")) >= 0) {
                const chunk = buf.slice(0, idx);
                buf = buf.slice(idx + 2);
                let type = "message";
                let data = "";
                for (const line of chunk.split("\n")) {
                  if (line.startsWith("event:")) type = line.slice(6).trim();
                  if (line.startsWith("data:")) data += line.slice(5).trim();
                }
                if (type === "scene.reload") {
                  events.push(data);
                  if (data.includes("sch.symbol.place")) gotPlace = true;
                  if (data.includes("sch.symbol.delete")) gotDelete = true;
                }
              }
            }
            reader.cancel().catch(() => undefined);
            clearTimeout(timer);
            resolve();
          };
          void pump();

          const placeRes = await fetch(base + "/api/sch/symbol", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              session: sid,
              page: "PAGE1",
              symbol: "GND_FIELD_SIGNAL",
              kind: "ground",
              x: 210,
              y: -410,
              snap_to_grid: false,
            }),
          });
          assert.equal(placeRes.status, 201);
          const placeJson = (await placeRes.json()) as {
            symbol: { id: number; net: string; kind: string };
          };
          assert.equal(placeJson.symbol.kind, "global");
          assert.equal(placeJson.symbol.net, "GND");

          const delRes = await fetch(base + "/api/sch/symbol/delete", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ session: sid, id: placeJson.symbol.id, page: "PAGE1" }),
          });
          assert.equal(delRes.status, 200);
          const delJson = (await delRes.json()) as { count: number };
          assert.equal(delJson.count, 1);
        } catch (e) {
          clearTimeout(timer);
          reject(e);
        }
      })();
    });

    assert.ok(events.some((d) => d.includes("sch.symbol.place")));
    assert.ok(events.some((d) => d.includes("sch.symbol.delete")));
  } finally {
    for (const id of [...sessions.map.keys()]) sessions.close(id);
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
});

test("moveSchSymbol shifts the instance and the Name anchor", () => {
  const work = tmpCopy(SAMPLE);
  const placed = placeSchSymbol(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    symbol: "GND_FIELD_SIGNAL",
    kind: "ground",
    x: 180,
    y: -420,
    snap_to_grid: false,
  });
  const before = fs.readFileSync(work, "utf8");
  const idMark = "(id " + placed.id + ")";
  const beforeSlice = before.slice(before.indexOf(idMark), before.indexOf(idMark) + 4000);
  const name = /\(attr Name [^\n]*\(at\s+(-?[\d.]+)\s+(-?[\d.]+)/.exec(beforeSlice);
  assert.ok(name);
  assert.throws(() => moveSchSymbol(work, { x: 0, y: 0 }), /provide id/);
  const moved = moveSchSymbol(work, { id: placed.id, dx: 30, dy: -10 });
  assert.equal(moved.symbols[0].previousX, 180);
  assert.equal(moved.symbols[0].previousY, -420);
  assert.equal(moved.symbols[0].x, 210);
  assert.equal(moved.symbols[0].y, -430);
  const after = fs.readFileSync(work, "utf8");
  const afterSlice = after.slice(after.indexOf(idMark), after.indexOf(idMark) + 4000);
  const name2 = /\(attr Name [^\n]*\(at\s+(-?[\d.]+)\s+(-?[\d.]+)/.exec(afterSlice);
  assert.ok(name2);
  assert.equal(Number(name2[1]), Number(name[1]) + 30);
  assert.equal(Number(name2[2]), Number(name[2]) + 10);
  const listed = listSchSymbols(work, { page: "PAGE1", symbol: "GND_FIELD_SIGNAL" });
  assert.equal(listed.find((s) => s.id === placed.id)?.x, 210);
  assert.equal(listed.find((s) => s.id === placed.id)?.y, -430);
});

test("rotateSchSymbol turns the instance and the Name anchor", () => {
  const work = tmpCopy(SAMPLE);
  const placed = placeSchSymbol(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    symbol: "GND_FIELD_SIGNAL",
    kind: "ground",
    x: 180,
    y: -420,
    snap_to_grid: false,
  });
  assert.throws(
    () => rotateSchSymbol(work, { symbol: "GND", net: "GND", page: "PAGE1" }),
    /provide id/
  );
  const rotated = rotateSchSymbol(work, { id: placed.id, delta: 1 });
  assert.equal(rotated.symbols.length, 1);
  assert.equal(rotated.symbols[0].rot, 1);
  assert.equal(rotated.symbols[0].previousRot, 0);
  const written = fs.readFileSync(work, "utf8");
  assert.match(written, /\(attr Name GND \(at 190 410 1\)/);
  const listed = listSchSymbols(work, { page: "PAGE1", symbol: "GND_FIELD_SIGNAL" });
  assert.equal(listed.find((s) => s.id === placed.id)?.rot, 1);
  const scene = loadHqschScene(work, { dark: false });
  const sym = listed.find((s) => s.id === placed.id);
  assert.ok(sym);
  const marks = scene.pages.flatMap((p) => p.prims).filter((pr) => pr.text === "F");
  const mark = marks.sort(
    (a, b) =>
      Math.hypot(a.pts[0].x - sym.x, a.pts[0].y - sym.y) -
      Math.hypot(b.pts[0].x - sym.x, b.pts[0].y - sym.y)
  )[0];
  assert.ok(mark);
  assert.ok(mark.textAngle != null && Math.abs(mark.textAngle - -90) < 0.5);
  // 局部 (15,-3) 在符号右侧；转 90° 后应到原点上方，而不是仍停在右侧。
  assert.ok(mark.pts[0].y < sym.y);
  assert.ok(Math.abs(mark.pts[0].x - sym.x) < Math.abs(mark.pts[0].y - sym.y));
});
