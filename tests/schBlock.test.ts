import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LiteServer } from "../src/http/server";
import { loadHqschScene } from "../src/sch/fromHqsch";
import { SessionHub } from "../src/session/hub";
import { deleteSchBlock, listSchBlocks, moveSchBlock, placeSchBlock } from "../src/sch/hqschBlockEdit";

const MUSIC = path.join(__dirname, "../samples/music.HQSch");

function tmpCopy(src: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqsch-blk-"));
  const dest = path.join(dir, path.basename(src));
  fs.copyFileSync(src, dest);
  return dest;
}

test("listSchBlocks reads an existing hierarchy block", () => {
  const blocks = listSchBlocks(MUSIC, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    ref: "ESP32-C3FH4",
  });
  assert.ok(blocks.length >= 1);
  const blk = blocks[0];
  assert.equal(blk.cview, "ESP32-C3FH4");
  assert.equal(blk.x, 630);
  assert.equal(blk.y, -1160);
  assert.equal(blk.w, 210);
  assert.equal(blk.h, 230);
  assert.ok(blk.pins.some((p) => p.name === "+3V3"));
});

test("placeSchBlock, list, scene props, and delete by id", () => {
  const work = tmpCopy(MUSIC);
  const before = listSchBlocks(work, { page: "PAGE1", schematic: "SCHEMATIC1" }).length;
  const placed = placeSchBlock(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    ref: "BLK1",
    cview: "CHILD",
    x: 100,
    y: -200,
    w: 200,
    h: 160,
    snap_to_grid: false,
    pins: [
      { name: "+3V3", side: "left" },
      { name: "OUT", side: "right", type: 2 },
    ],
  });
  assert.equal(placed.ref, "BLK1");
  assert.equal(placed.value, "CHILD");
  assert.equal(placed.cview, "CHILD");
  assert.equal(placed.x, 100);
  assert.equal(placed.y, -200);
  assert.equal(placed.w, 200);
  assert.equal(placed.h, 160);
  assert.equal(placed.pins[0].name, "+3V3");
  assert.equal(placed.pins[0].x, 100);
  assert.equal(placed.pins[0].y, -180);
  assert.equal(placed.pins[1].x, 300);
  assert.equal(placed.pins[1].type, 2);
  const moved = moveSchBlock(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    id: placed.id,
    dx: 50,
    dy: 20,
  });
  assert.equal(moved.blocks[0].previousX, 100);
  assert.equal(moved.blocks[0].previousY, -200);
  assert.equal(moved.blocks[0].x, 150);
  assert.equal(moved.blocks[0].y, -180);
  assert.equal(moved.blocks[0].w, 200);
  assert.equal(moved.blocks[0].h, 160);
  const movedList = listSchBlocks(work, { schematic: "SCHEMATIC1", page: "PAGE1", ref: "BLK1" });
  assert.equal(movedList[0].x, 150);
  assert.equal(movedList[0].y, -180);
  assert.equal(movedList[0].pins[0].x, 150);
  assert.equal(movedList[0].pins[0].y, -160);
  assert.equal(movedList[0].pins[1].x, 350);
  assert.equal(placed.schematicCreated, true);
  assert.equal(placed.childPage, "PAGE1");

  const listed = listSchBlocks(work, { schematic: "SCHEMATIC1", page: "PAGE1", ref: "BLK1" });
  assert.equal(listed.length, 1);
  assert.equal(listSchBlocks(work, { schematic: "SCHEMATIC1", page: "PAGE1" }).length, before + 1);

  const scene = loadHqschScene(work, { dark: false });
  const page = scene.pages.find((p) => p.navTitle === "SCHEMATIC1/PAGE1");
  assert.ok(page);
  const group = page.groups.find((g) => g.symbolKind === "block" && g.title === "BLK1");
  assert.ok(group);
  assert.equal(group.props?.find((r) => r.key === "引用")?.value, "BLK1");
  assert.equal(group.props?.find((r) => r.key === "原理图名称")?.value, "CHILD");
  assert.ok(group.pins?.some((p) => p.name === "+3V3"));
  assert.ok(scene.pages.some((p) => p.navTitle === "CHILD(/BLK1)/PAGE1"));

  assert.throws(
    () =>
      placeSchBlock(work, {
        schematic: "SCHEMATIC1",
        page: "PAGE1",
        ref: "BLK1",
        cview: "CHILD",
        x: 400,
        y: -200,
      }),
    (err: { status?: number }) => err.status === 409
  );

  const removed = deleteSchBlock(work, { id: placed.id });
  assert.equal(removed.deleted.length, 1);
  assert.equal(removed.deleted[0].ref, "BLK1");
  assert.deepEqual(removed.removedSchematics, ["CHILD"]);
  assert.equal(listSchBlocks(work, { schematic: "SCHEMATIC1", page: "PAGE1", ref: "BLK1" }).length, 0);
  const after = loadHqschScene(work, { dark: false });
  assert.equal(after.pages.some((p) => p.navTitle === "CHILD(/BLK1)/PAGE1"), false);

  const linked = placeSchBlock(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE1",
    ref: "BLK3",
    cview: "ES8311",
    x: 20,
    y: -200,
    snap_to_grid: false,
  });
  assert.equal(linked.schematicCreated, false);
  const linkedScene = loadHqschScene(work, { dark: false });
  assert.ok(linkedScene.pages.some((p) => p.navTitle === "ES8311(/BLK3)/PAGE1"));
  const unlinked = deleteSchBlock(work, { id: linked.id });
  assert.deepEqual(unlinked.removedSchematics, []);
  const kept = loadHqschScene(work, { dark: false });
  assert.ok(kept.pages.some((p) => String(p.navTitle || "").startsWith("ES8311(")));
  assert.equal(kept.pages.some((p) => p.navTitle === "ES8311(/BLK3)/PAGE1"), false);
});

test("POST /api/sch/block places and deletes with SSE", async () => {
  const work = tmpCopy(MUSIC);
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
      await fetch(base + "/api/sch/block?session=" + sid + "&schematic=SCHEMATIC1&page=PAGE1&ref=ES8311")
    ).json()) as { ok: boolean; count: number; blocks: Array<{ cview: string }> };
    assert.equal(listed.ok, true);
    assert.ok(listed.count >= 1);
    assert.equal(listed.blocks[0].cview, "ES8311");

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
                  if (data.includes("sch.block.place")) gotPlace = true;
                  if (data.includes("sch.block.delete")) gotDelete = true;
                }
              }
            }
            reader.cancel().catch(() => undefined);
            clearTimeout(timer);
            resolve();
          };
          void pump();

          const placeRes = await fetch(base + "/api/sch/block", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              session: sid,
              page: "PAGE1",
              ref: "BLK2",
              cview: "CHILD",
              x: 500,
              y: -200,
              snap_to_grid: false,
            }),
          });
          assert.equal(placeRes.status, 201);
          const placeJson = (await placeRes.json()) as { block: { id: number; cview: string } };
          assert.equal(placeJson.block.cview, "CHILD");

          const delRes = await fetch(base + "/api/sch/block/delete", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ session: sid, id: placeJson.block.id }),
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

    assert.ok(events.some((d) => d.includes("sch.block.place")));
    assert.ok(events.some((d) => d.includes("sch.block.delete")));
  } finally {
    for (const id of [...sessions.map.keys()]) sessions.close(id);
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
});
