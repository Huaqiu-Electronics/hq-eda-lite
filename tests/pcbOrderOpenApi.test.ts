import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { LiteServer } from "../src/http/server";
import { SessionHub } from "../src/session/hub";

test("Swagger and the Gerber endpoint agree on order preview, content and failures", async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "pcb-order-docs-"));
  const board = path.join(temp, "board.hqpcbx");
  fs.copyFileSync(path.resolve(__dirname, "../samples/04_all_basics.hqpcbx"), board);
  const sessions = new SessionHub({ mode: "multi", baseUrl: "http://127.0.0.1" });
  const app = new LiteServer({ assets: path.resolve(__dirname, "../pcbview"), sessions });
  const server = http.createServer((req, res) => {
    app.dispatch(req, res).catch(e => { res.writeHead(500); res.end(String(e)); });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => { server.close(); fs.rmSync(temp, { recursive: true, force: true }); });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const base = "http://127.0.0.1:" + addr.port;
  const route = "/api/pcb/gerber";
  const live = await (await fetch(base + "/openapi.json")).json();
  const saved = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../openapi.json"), "utf8"));
  const { post } = live.paths[route];
  const request = post.requestBody.content["application/json"];
  const savedRequest = saved.paths[route].post.requestBody.content["application/json"];
  assert.deepEqual(request.examples.preview, savedRequest.examples.preview);
  assert.deepEqual(request.examples.open, savedRequest.examples.open);
  assert.deepEqual(request.schema.properties.orderPackage, savedRequest.schema.properties.orderPackage);
  assert.deepEqual(request.schema.oneOf, savedRequest.schema.oneOf);
  assert.deepEqual(post.responses, saved.paths[route].post.responses);
  for (const key of ["PcbOrderFacts", "PcbOrderPackage", "GerberExportError"]) {
    assert.ok(live.components.schemas[key]);
    assert.deepEqual(live.components.schemas[key], saved.components.schemas[key]);
  }
  const responses = post.responses["200"].content["application/json"].examples;
  assert.ok(!("data" in responses.preview.value.files[0]));
  const file = responses.open.value.files[0];
  assert.equal(Buffer.from(file.data, "base64").length, file.bytes);
  const session = sessions.create(board, { readonly: false }).id;
  const send = (body: object) => fetch(base + route, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const preview = await (await send({ ...request.examples.preview.value, session })).json();
  const full = await (await send({ ...request.examples.open.value, session })).json();
  assert.equal(preview.ok, true);
  assert.equal(full.ok, true);
  assert.match(preview.digest, /^[a-f0-9]{64}$/);
  assert.equal(full.digest, preview.digest);
  assert.deepEqual(full.facts, preview.facts);
  for (const key of saved.components.schemas.PcbOrderFacts.required) assert.ok(key in preview.facts);
  assert.ok(full.files.length > 0);
  assert.deepEqual(preview.files, full.files.map(({ name, bytes, data }) => {
    assert.equal(Buffer.from(data, "base64").length, bytes);
    return { name, bytes };
  }));
  const out = path.join(temp, "test.zip");
  for (const [body, status] of [
    [{ session: "unknown-session", orderPackage: "preview" }, 400],
    [{ session, orderPackage: "open", out }, 500],
  ] as const) {
    const res = await send(body);
    assert.equal(res.status, status);
    const error = await res.json();
    assert.equal(error.ok, false);
    assert.ok(error.error);
  }
  assert.equal(fs.existsSync(out), false);
  const download = await send({ session });
  assert.equal(download.headers.get("content-type"), "application/zip");
  await download.arrayBuffer();
  const disk = await (await send({ session, out })).json();
  assert.equal(disk.path, out);
  assert.equal(disk.bytes, fs.statSync(out).size);
});
