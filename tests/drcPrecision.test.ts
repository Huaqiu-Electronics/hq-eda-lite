import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SqliteBoard } from "../src/board/sqliteBoard";
import { LiteServer } from "../src/http/server";
import { resolvePluginsRoot } from "../src/infra/paths";
import { SessionHub } from "../src/session/hub";
import * as service from "../src/service";

const file = path.resolve("samples/copper_solid_compare.hqpcbx");
const source = fs.readFileSync(file, "utf8");
const pourId = "5910974510923777";
const code = "copper.precision_codec_required";
const copper = ["differentNet", "sameNet", "unconnectedNet", "antenna", "isolatedCopper",
  "routeKeepin", "routeKeepout", "boardOutline", "cutout", "hole", "cavity"];

function sample(t: test.TestContext) {
  const db = new DatabaseSync(":memory:", { readBigInts: true });
  t.after(() => db.close());
  new SqliteBoard(db, source);
  return db;
}

test("非空 BASE 或 ACTUAL 都阻止静默通过，保留普通对象检测和原始 BLOB", t => {
  const db = sample(t);
  const request = { rules: ["differentNet"] };
  const plain = service.runDrc(db, request);
  assert.equal(plain.summary.passed, true);
  for (const role of ["BASE", "ACTUAL"]) {
    db.prepare("UPDATE copper_pour_geometry SET precision_data=CASE WHEN geom_role=? THEN x'010203' END").run(role);
    const result = service.runDrc(db, request);
    assert.deepEqual(result.precision, { code, pours: [{ id: pourId, roles: [role], ruleIds: request.rules }] });
    assert.ok(result.warnings.some((w: string) => w.includes(code) && w.includes(pourId)));
    assert.equal(result.summary.passed, false);
    assert.equal(result.summary.complete, false);
    assert.equal(result.summary.partial, true);
    assert.equal(result.truncated, false);
    assert.equal(result.summary.errorsLowerBound, true);
    assert.equal(result.results[0].partial, true);
    // Only VCC conductors remain in this sample. Add a known non-pour pair.
    db.exec("UPDATE via SET net_id=1");
    const mixed = service.runDrc(db, { ...request, params: { differentNet: { minMm: 20 } } });
    assert.ok(mixed.rows.length > 0);
    assert.ok(mixed.rows.every(r => r.objectTypeA !== "Copper" && r.objectTypeB !== "Copper"));
    assert.equal(mixed.summary.complete, false);
    db.exec("UPDATE via SET net_id=2");
    assert.equal(db.prepare("SELECT hex(precision_data) AS hex FROM copper_pour_geometry WHERE geom_role=?").get(role)!.hex, "010203");
  }
  db.exec("UPDATE copper_pour_geometry SET precision_data=NULL");
  assert.equal(service.runDrc(db, request).summary.passed, true);
});

test("全量仅标记 11 项铜面规则，未受影响的结果与单独运行一致", t => {
  const db = sample(t);
  db.exec("UPDATE copper_pour_geometry SET precision_data=x'01'");
  const result = service.runDrc(db, { rules: "all" });
  const skipped = result.results.filter(r => r.partial).map(r => r.id);
  assert.deepEqual([...skipped].sort(), [...copper].sort());
  assert.deepEqual(result.precision.pours, [{ id: pourId, roles: ["BASE", "ACTUAL"], ruleIds: skipped }]);
  const other = result.results.filter(r => !r.partial).map(r => r.id);
  assert.equal(other.length, 22);
  const solo = service.runDrc(db, { rules: other });
  assert.equal(solo.precision, undefined);
  assert.equal(solo.partial, false);
  assert.deepEqual(result.rows.filter(row => other.includes(row.ruleId)), solo.rows);
  assert.equal(service.runDrc(db, { rules: ["componentAngle"] }).summary.passed, true);
});

test("分层检查和跨网对手，连通检查不能因缺少精度铜面而误报孤铜", t => {
  const db = sample(t);
  const rules = ["differentNet", "sameNet", "isolatedCopper"];
  assert.equal(service.runDrc(db, { rules: ["isolatedCopper"] }).rows.length, 1);
  db.exec("UPDATE copper_pour_geometry SET precision_data=x'00' WHERE geom_role='ACTUAL'");
  const byNet = service.runDrc(db, { rules, scope: { netNames: ["VCC"] } });
  assert.deepEqual(byNet.precision.pours[0].ruleIds, ["differentNet"]);
  const byLayer = service.runDrc(db, { rules: ["differentNet"], scope: { layer: 1 } });
  assert.equal(byLayer.precision, undefined);
  const result = service.runDrc(db, { rules: ["isolatedCopper"], scope: { netNames: ["GND"] } });
  assert.equal(result.rows.length, 0);
  assert.equal(result.summary.complete, false);
  assert.equal(result.summary.passed, false);
});

test("旧版 Settings 保留汇总和告警，独立旧检查拒绝降级使用普通铜面", t => {
  const db = sample(t);
  db.exec("UPDATE copper_pour_geometry SET precision_data=x'00'");
  const result = service.runDrcAll(db);
  assert.equal(result.summary.complete, false);
  assert.equal(result.summary.passed, false);
  assert.equal(result.precision.code, code);
  assert.equal(result.summary[service.DrcSettingsNames.DiffNet].partial, true);
  for (const check of [service.runDrcDiffNet, service.runDrcSameNet, service.runDrcIsoCopper,
    service.runDrcRouteKeepout, service.runDrcRouteKeepin, service.runDrcHole,
    service.runDrcBoardCutout, service.runDrcCavity]) {
    assert.throws(() => check(db), (err: any) => err.status === 409 && err.message.includes(code));
  }
});

test("HTTP 工程读取保留精度标志，AI/Settings 均告警，目录和无关检查可用", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lite-prec-"));
  const board = path.join(dir, "precise.hqpcbx");
  const text = source.replace(/^(\d+\|\d+\|BASE\|.*\|)\r?$/m, "$1\\bAQID ");
  assert.notEqual(text, source);
  fs.writeFileSync(board, text);
  const sessions = new SessionHub({ mode: "multi", baseUrl: "http://127.0.0.1" });
  const lite = new LiteServer({ assets: path.resolve("pcbview"), plugins: resolvePluginsRoot(), sessions });
  const server = http.createServer((req, res) => lite.dispatch(req, res).catch(err => {
    res.statusCode = 500;
    res.end(String(err));
  }));
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    sessions.documents.discard(board);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const base = "http://127.0.0.1:" + addr.port;
  async function post(route: string, body: object) {
    const response = await fetch(base + "/api/pcb/" + route, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
    return response.json();
  }
  const opened = await post("open", { path: board });
  const route = "drc/run?session=" + opened.session.id;
  for (const body of [{ rules: ["differentNet"], highlight: true }, { rules: "settings" }, {}]) {
    const result = await post(route, body);
    assert.equal(result.precision.code, code);
    assert.equal(result.summary.passed, false);
    assert.equal(result.precision.pours[0].id, pourId);
  }
  assert.equal((await post(route, { action: "catalog" })).rules.length, 33);
  assert.equal((await post(route, { rules: ["silkscreenSilkscreen"] })).precision, undefined);
  assert.equal(fs.readFileSync(board, "utf8"), text);
});

test("无法解码的铜面只阻止对应网络的天线判定，其他网络仍能查出天线", t => {
  const db = sample(t);
  db.exec("UPDATE via SET net_id=1");
  const request = { rules: ["antenna"] };
  const baseline = service.runDrc(db, request);
  assert.ok(baseline.rows.some(row => row.objectTypeA === "Via" && row.netA === "GND"));
  const keep = baseline.rows.filter(row => row.netA === "VCC");
  assert.ok(keep.length > 0);
  db.exec("UPDATE copper_pour_geometry SET precision_data=x'01' WHERE geom_role='BASE'");
  const checked = service.runDrc(db, request);
  assert.equal(checked.partial, true);
  assert.deepEqual(checked.rows, keep);
});
