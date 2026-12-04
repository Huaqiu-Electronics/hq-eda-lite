import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LiteServer } from "../src/http/server";
import { SessionHub } from "../src/session/hub";
import {
  addSchPage,
  deleteSchPage,
  listSchPages,
  renameSchPage,
} from "../src/sch/hqschPageEdit";
import { loadHqschScene } from "../src/sch/fromHqsch";

const SAMPLE = path.join(__dirname, "../samples/Sample.HQSch");

function tmpCopy(src: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqsch-page-"));
  const dest = path.join(dir, path.basename(src));
  fs.copyFileSync(src, dest);
  return dest;
}

test("addSchPage, renameSchPage and deleteSchPage update HQSch and scene pages", () => {
  const work = tmpCopy(SAMPLE);
  const before = listSchPages(work);
  assert.ok(before.some((p) => p.page === "PAGE1"));

  const added = addSchPage(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE2",
    paper: "B",
  });
  assert.equal(added.page, "PAGE2");
  assert.ok(added.pages.includes("PAGE1") && added.pages.includes("PAGE2"));

  const renamed = renameSchPage(work, {
    schematic: "SCHEMATIC1",
    page: "PAGE2",
    name: "DEMO_PAGE",
  });
  assert.equal(renamed.from, "PAGE2");
  assert.equal(renamed.to, "DEMO_PAGE");
  assert.ok(renamed.pages.includes("DEMO_PAGE"));
  assert.ok(!renamed.pages.includes("PAGE2"));

  const scene = loadHqschScene(work, { dark: false });
  const titles = scene.pages.map((p) => p.title);
  assert.ok(titles.some((t) => t.includes("DEMO_PAGE")));
  assert.ok(!titles.some((t) => /PAGE2/.test(t || "")));

  const deleted = deleteSchPage(work, {
    schematic: "SCHEMATIC1",
    page: "DEMO_PAGE",
  });
  assert.equal(deleted.page, "DEMO_PAGE");
  assert.ok(!deleted.pages.includes("DEMO_PAGE"));
  assert.ok(deleted.pages.includes("PAGE1"));
  assert.throws(
    () => deleteSchPage(work, { schematic: "SCHEMATIC1", page: "PAGE1" }),
    /last page/
  );

  const scene2 = loadHqschScene(work, { dark: false });
  assert.ok(!scene2.pages.some((p) => (p.title || "").includes("DEMO_PAGE")));
});

test("POST /api/sch/pages and rename broadcast scene.reload", async () => {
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
  const work = tmpCopy(SAMPLE);
  try {
    const created = await (
      await fetch("http://127.0.0.1:" + port + "/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ board: work }),
      })
    ).json() as { session: { id: string } };
    const sid = created.session.id;

    const events: Array<{ type: string; data: string }> = [];
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("SSE timeout")), 8000);
      void (async () => {
        try {
          const res = await fetch(
            "http://127.0.0.1:" + port + "/api/sch/events?session=" + sid
          );
          assert.equal(res.status, 200);
          const reader = res.body!.getReader();
          const dec = new TextDecoder();
          let buf = "";
          let gotAdd = false;
          let gotRename = false;
          let gotDelete = false;

          const pump = async (): Promise<void> => {
            while (!gotAdd || !gotRename || !gotDelete) {
              const { done, value } = await reader.read();
              if (done) break;
              buf += dec.decode(value, { stream: true });
              let idx;
              while ((idx = buf.indexOf("\n\n")) >= 0) {
                const chunk = buf.slice(0, idx);
                buf = buf.slice(idx + 2);
                const lines = chunk.split("\n");
                let type = "message";
                let data = "";
                for (const line of lines) {
                  if (line.startsWith("event:")) type = line.slice(6).trim();
                  if (line.startsWith("data:")) data += line.slice(5).trim();
                }
                events.push({ type, data });
                if (type === "scene.reload") {
                  try {
                    const payload = JSON.parse(data || "{}") as { reason?: string };
                    if (payload.reason === "sch.page.add") gotAdd = true;
                    if (payload.reason === "sch.page.rename") gotRename = true;
                    if (payload.reason === "sch.page.delete") gotDelete = true;
                  } catch {
                    /* ignore */
                  }
                }
              }
            }
            reader.cancel().catch(() => undefined);
            clearTimeout(timer);
            resolve();
          };

          void pump();

          const addRes = await fetch("http://127.0.0.1:" + port + "/api/sch/pages", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              session: sid,
              schematic: "SCHEMATIC1",
              page: "PAGE2",
              paper: "A4",
            }),
          });
          assert.equal(addRes.status, 201);
          const addJson = (await addRes.json()) as { page: string };
          assert.equal(addJson.page, "PAGE2");

          const renRes = await fetch(
            "http://127.0.0.1:" + port + "/api/sch/page/rename",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                session: sid,
                page: "PAGE2",
                name: "DEMO_PAGE",
              }),
            }
          );
          assert.equal(renRes.status, 200);
          const renJson = (await renRes.json()) as { to: string };
          assert.equal(renJson.to, "DEMO_PAGE");

          const delRes = await fetch(
            "http://127.0.0.1:" + port + "/api/sch/page/delete",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                session: sid,
                schematic: "SCHEMATIC1",
                page: "DEMO_PAGE",
              }),
            }
          );
          assert.equal(delRes.status, 200);
          const delJson = (await delRes.json()) as { page: string; pages: string[] };
          assert.equal(delJson.page, "DEMO_PAGE");
          assert.ok(!delJson.pages.includes("DEMO_PAGE"));
        } catch (e) {
          clearTimeout(timer);
          reject(e);
        }
      })();
    });

    assert.ok(
      events.some((e) => e.type === "scene.reload" && e.data.includes("sch.page.add")),
      "SSE sch.page.add"
    );
    assert.ok(
      events.some(
        (e) => e.type === "scene.reload" && e.data.includes("sch.page.rename")
      ),
      "SSE sch.page.rename"
    );
    assert.ok(
      events.some(
        (e) => e.type === "scene.reload" && e.data.includes("sch.page.delete")
      ),
      "SSE sch.page.delete"
    );

    const listed = await (
      await fetch("http://127.0.0.1:" + port + "/api/sch/pages?session=" + sid)
    ).json() as { pages: Array<{ page: string }> };
    assert.ok(!listed.pages.some((p) => p.page === "DEMO_PAGE"));
    assert.ok(listed.pages.some((p) => p.page === "PAGE1"));
  } finally {
    for (const id of [...sessions.map.keys()]) sessions.close(id);
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  }
});
