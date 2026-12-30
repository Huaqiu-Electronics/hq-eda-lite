import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { BoardEdit } from "../src/board/boardEdit";
import { parseSes, importSes } from "../src/board/ses";
import { resolveQualifiedViaPadstacks } from "../src/board/viaPadstacks";
import { exportDsn } from "../src/export/dsn";
import { LiteServer } from "../src/http/server";
import { SessionHub } from "../src/session/hub";

const sample = fs.readFileSync(path.join(__dirname, "../samples/04_all_basics.hqpcbx"), "utf8");
// 故意给 placement 不同的分辨率和位置，确保导入只处理 routes。
const ses = `(session board (placement (resolution mil 1) (component R (place R1 1 1 back 90)))
  (routes (resolution um 10) (parser (string_quote "))
    (library_out (padstack Via (shape (circle F.Cu 8000 0 0))))
    (network_out
      (net "gnd"
        (wire (path F.Cu 2500 11111 -20000 11111 -20000 20000 -20000 30000 -30000))
        (wire (path B.Cu 2700 30000 -30000 40000 -30000))
        (wire (path F.Cu 2500 30000 -30000))
        (wire (path front 1800 40000 -30000 50000 -30000))
        (via Via 30000 -30000 (type protect))))))`;

test("DSN 按 nm 转 µm，转义名称，保留位号和引脚网络，拒绝无效板框", () => {
  const board = new BoardEdit(sample);
  const component = board.rows("component_instance")[0];
  component.is_mirrored = "1";
  component.angle_deg = "90";
  board.rows("constraint_net")[0].netname = 'GND (主板)';
  const text = exportDsn(board);
  assert.match(text, /60000\.000 -40000\.000/);
  assert.ok(text.includes("(place R1 12000.000 -12000.000 back 90.000)"));
  assert.ok(text.includes("(pin Round 1 -1000.000 0.000)"));
  assert.ok(text.includes('(net "GND (主板)" (pins C1-2 J1-2))'));
  assert.ok(text.includes("(via Via)"));
  assert.ok(text.includes("(padstack Via (shape (circle F.Cu 800.000))"));
  assert.ok(text.indexOf("(padstack Round") < text.indexOf("(image "));
  board.rows("area_figure_segment").length = 0;
  assert.throws(() => exportDsn(board), /板框/);
});

test("SES 使用指定单位，复用已有焊盘栈，未匹配的网络单独报告", () => {
  const board = new BoardEdit(sample);
  const stack = resolveQualifiedViaPadstacks(board)[0];
  const count = board.rows("padstack_def").length;
  const routes = parseSes(`(session b (routes (resolution mil 1000)
    (network_out (net "N (x)" (via "${stack.name}" 10000 -20000)))))`);
  assert.deepEqual(importSes(board, routes).unboundNets, ["N (x)"]);
  assert.equal(board.rows("padstack_def").length, count);
  const via = board.rows("via").at(-1)!;
  assert.equal(via.padstackdef_id, stack.id);
  assert.deepEqual([via.x_mm, via.y_mm, via.net_id], ["254000", "-508000", "0"]);
  // 不能把截断或多余输入误报为部分成功。
  for (const invalid of [ses.slice(0, -1), ses + ")", ses.replace("2500", "bad"),
    ses.replace("30000 -30000))", "30000))"), ses.replace("um 10", "um 0")])
    assert.throws(() => parseSes(invalid), /SES/);
});

async function setup(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lite-specctra-test-"));
  const file = path.join(dir, "样例.hqpcbx");
  fs.writeFileSync(file, sample);
  const sessions = new SessionHub({ mode: "multi" });
  const app = new LiteServer({ assets: path.resolve(__dirname, "../pcbview"), plugins: "", sessions });
  const server = http.createServer(app.handler());
  t.after(() => {
    server.close();
    for (const s of sessions.list()) sessions.close(s.id, "test");
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const session = sessions.create(file, {}).id;
  async function post(url: string, body: object, status = 200) {
    const res = await fetch(base + url, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body) });
    const result = await res.json();
    assert.equal(res.status, status, JSON.stringify(result));
    return result;
  }
  return { dir, file, sessions, session, post, base };
}

test("DSN 支持草稿下载、路径导出，发布包接口和运行时一致", async t => {
  const { dir, file, sessions, session, post, base } = await setup(t);
  const live = await (await fetch(base + "/openapi.json")).json();
  const saved = JSON.parse(fs.readFileSync(path.join(__dirname, "../openapi.json"), "utf8"));
  const version = JSON.parse(fs.readFileSync(path.join(__dirname, "../package.json"), "utf8")).version;
  assert.equal(live.info.version, version);
  assert.equal(saved.info.version, version);
  const ids = new Set<string>();
  for (const route of ["/api/pcb/dsn", "/api/pcb/export/dsn", "/api/pcb/import/ses"]) {
    assert.deepEqual(live.paths[route], saved.paths[route]);
    for (const method of route.endsWith("/dsn") ? ["get", "post"] : ["post"]) {
      const op = live.paths[route][method];
      assert.ok(op.responses["500"].content["application/json"].schema.required.includes("error"));
      assert.ok(op.operationId && !ids.has(op.operationId));
      ids.add(op.operationId);
    }
  }
  // Make file creation fail deterministically, even when running as root.
  const failure = await post("/api/pcb/export/dsn", { path: file, out: path.join(file, "bad.dsn") }, 500);
  assert.equal(failure.ok, false);
  assert.equal(typeof failure.error, "string");
  sessions.documents.edit(file, board => { board.rows("component_instance")[0].x_mm = "12500000"; });
  const res = await fetch(base + "/api/pcb/dsn?session=" + session);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-disposition")!, /attachment.*\.dsn/);
  assert.ok((await res.text()).includes("(place R1 12500.000"));
  // path 不读取同一文件的会话草稿。
  const out = path.join(dir, "out", "board.dsn");
  const result = await post("/api/pcb/export/dsn", { path: file, out });
  assert.equal(result.bytes, fs.statSync(out).size);
  assert.ok(fs.readFileSync(out, "utf8").includes("(place R1 12000.000"));
  await post("/api/pcb/dsn", { session, out: file }, 400);
  assert.equal(fs.readFileSync(file, "utf8"), sample);
});

test("SES 在一个事务中追加走线和过孔，可整批撤销、重做、保存，失败时回滚", async t => {
  const { dir, file, sessions, session, post } = await setup(t);
  const endpoint = "/api/pcb/import/ses";
  const readonly = sessions.create(file, { readonly: true }).id;
  await post(endpoint, { session: readonly, text: ses }, 403);
  await post(endpoint, { session, path: path.join(dir, "missing.ses") }, 404);
  await post(endpoint, { session, text: ses, path: "both.ses" }, 400);
  assert.equal(sessions.documents.get(file), undefined);
  const input = path.join(dir, "board.ses");
  fs.writeFileSync(input, ses);
  const result = await post(endpoint + "?session=" + session, { path: input });
  assert.deepEqual([result.wireCount, result.segmentCount, result.viaCount, result.inferredViaCount], [3, 4, 2, 1]);
  assert.deepEqual(result.unboundNets, []);
  assert.equal(fs.readFileSync(file, "utf8"), sample);
  const draft = () => sessions.documents.get(file)!.database;
  const board = draft().readBoard();
  const before = new BoardEdit(sample);
  assert.deepEqual(board.rows("component_instance"), before.rows("component_instance"));
  const paths = board.rows("trace_path").slice(-3);
  assert.deepEqual(paths.map(p => p.layer_id), ["0", "1", "0"]);
  assert.deepEqual([paths[0].width_mm, paths[0].x1_mm, paths[0].net_id], ["250000", "1111100", "1"]);
  assert.equal(board.children(paths[0].id).size, 2);
  assert.deepEqual(board.rows("via").slice(-2).map(v => v.x_mm), ["3000000", "4000000"]);
  const stack = resolveQualifiedViaPadstacks(board).find(s => s.name === "Via")!;
  assert.deepEqual([stack.padDbu, stack.drillDbu], [800000, 400000]);
  // 第二条路径的层错误，已经写入的第一条和分配的 ID 必须一起回滚。
  const snapshot = draft().exportText();
  await post(endpoint, { session, text: ses.replace("B.Cu", "badLayer") }, 400);
  assert.equal(draft().exportText(), snapshot);
  assert.equal(sessions.documents.historyState(file).undoDepth, 1);
  const action = (op: string) => post("/api/session/" + session + "/" + op, {});
  await action("undo");
  assert.equal(draft().exportText(), sample);
  await action("redo");
  assert.equal(draft().exportText(), snapshot);
  await action("save");
  const reopened = new BoardEdit(fs.readFileSync(file, "utf8"));
  for (const name of ["trace_path", "trace_segment", "object_node", "via", "padstack_def", "drill_geometry"])
    assert.deepEqual(reopened.rows(name), board.rows(name));
});

test("HTTP SES 大字体工程可编辑、撤销、重做、保存及重开，BLOB 字节和原始拼写不变", async t => {
  const { file, sessions, session, post, base } = await setup(t);
  // A deterministic multi-MiB payload without redistributing a real font.
  const font = Buffer.alloc(6 * 1024 * 1024 + 7);
  for (let i = 0; i < font.length; i++) font[i] = i & 255;
  const line = "1|Test|Test|ttf||0|0|400|0|\\b" + font.toString("base64") + " ";
  const original = sample.replace("end:project_font", line + "\nend:project_font");
  fs.writeFileSync(file, original);
  const checkFont = () => sessions.documents.readDatabase(file, db => {
    const bytes = db.prepare("SELECT data_blob FROM project_font WHERE id = 1").get()!.data_blob;
    assert.ok(bytes instanceof Uint8Array && font.equals(bytes));
  });
  const before = new BoardEdit(sample).rows("trace_segment").length;
  const result = await post("/api/pcb/import/ses", { session, text: ses });
  assert.equal(result.segmentCount, 4);
  checkFont();
  assert.ok(fs.readFileSync(file, "utf8") === original);
  const action = (op: string) => post("/api/session/" + session + "/" + op, {});
  await action("undo");
  checkFont();
  assert.ok(sessions.documents.get(file)!.database.exportText() === original);
  await action("redo");
  checkFont();
  const download = await fetch(base + "/api/pcb/export/dsn?session=" + session);
  assert.equal(download.status, 200);
  assert.match(await download.text(), /\(place R1 /);
  await action("save");
  sessions.close(session, "test");
  sessions.documents.discard(file);
  assert.ok(fs.readFileSync(file, "utf8").includes(line + "\n"));
  const next = sessions.create(file, {}).id;
  checkFont();
  sessions.documents.readDatabase(file, db => {
    assert.equal(Number(db.prepare("SELECT count(*) AS n FROM trace_segment").get()!.n), before + 4);
  });
  const reopened = await fetch(base + "/api/pcb/dsn?session=" + next);
  assert.equal(reopened.status, 200);
  await reopened.text();
});
