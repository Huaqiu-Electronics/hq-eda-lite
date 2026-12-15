import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { test } from "node:test";
import { LiteServer } from "../src/http/server";
import { SessionHub } from "../src/session/hub";
import { closeOpenedProject } from "../orm/openHqpcbxProject";
import { requestConstraints } from "../pcbview/webview/webWorkspaceRequest.js";

// 执行未修改的 V5 页面投影，验证展示字段确实能经过 Lite 适配器落盘。
const plugin = vm.createContext({ Page() {} });
vm.runInContext(fs.readFileSync(path.join(__dirname,
  "../plugins/PCB/ConstraintsDemo/pages/constraints/constraints.hqs"), "utf8"), plugin);

for (const asCopy of [false, true]) test(`V5 网络字段 Apply → ${asCopy ? "另存并继续编辑" : "保存"} → 关闭重开`, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lite-constraints-"));
  const file = path.join(dir, "board.hqpcbx"), copy = path.join(dir, "copy.hqpcbx");
  const original = fs.readFileSync(path.join(__dirname, "../samples/04_all_basics.hqpcbx"), "utf8")
    .replace(/begin:designrule_track_width[^\n]*\n/, header => header + "1|1|TestWidth|0.3|0.2|0.5|0.2\n");
  fs.writeFileSync(file, original);
  const sessions = new SessionHub({ mode: "multi" });
  const lite = new LiteServer({ assets: path.join(__dirname, "../pcbview"),
    plugins: path.join(__dirname, "../plugins"), sessions });
  const server = http.createServer((req, res) => lite.dispatch(req, res).catch(error => {
    res.writeHead(500); res.end(String(error));
  }));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const send = (url: string, init?: RequestInit) => fetch(base + url, init);
  const post = (url: string, body: object) => send(url, { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  try {
    let sid = sessions.create(file).id;
    const snapshots = new Map();
    const read = () => requestConstraints({ resource: "constraints.nets", operation: "read" }, sid, send, snapshots);
    const before = await read();
    assert.ok(before.rules.widthrule.includes("TestWidth"));
    const fields = { diffnetspace: "RF-0.2", samenetspace: "RF-0.2", widthrule: "TestWidth",
      defaultvia: before.rules.defaultvia[0], type: "Power", voltage: "12.3456789",
      requiredtestpoint: "1", backdrillmaxpthstub: "0.6", topology: "Daisy Chain",
      maxstublength: "2.5", viacount: "3", targetimpedence: "50", pinpairsmode: "2",
      pin1delay: "0.11", pin2delay: "0.12", minpropdelay: "0.13", maxpropdelay: "0.14",
      mintotaletchlength: "1.23", maxtotaletchlength: "45.67" };
    assert.ok(fields.defaultvia, "fixture must contain a via rule");
    const page: any = { data: {}, _constraintEdits: { nets: { snapshot: before } } };
    for (const [key, fieldPath] of Object.entries(plugin.constraintFields("nets")) as [string, string][]) {
      const [tab, name] = fieldPath.split(".");
      const dataKey = "constraintNets" + ({ spacing: "Spacing", physical: "Physical", properties: "Property", electrical: "Electrical" })[tab] + "AllRows";
      const rows = page.data[dataKey] ||= [{ id: "net-1", rats: false }];
      rows[0][name] = String(before.rows[0][key] ?? "");
    }
    page._constraintEdits.nets.displayRows = plugin.projectConstraintRows(page, "nets");
    for (const [key, fieldPath] of Object.entries(plugin.constraintFields("nets")) as [string, string][]) {
      const [tab, name] = fieldPath.split(".");
      const dataKey = "constraintNets" + ({ spacing: "Spacing", physical: "Physical", properties: "Property", electrical: "Electrical" })[tab] + "AllRows";
      page.data[dataKey][0][name] = fields[key];
    }
    const saved = await requestConstraints({ resource: "constraints.nets", operation: "apply",
      payload: { revision: before.revision, rows: plugin.constraintSubmitRows(page, "nets") } }, sid, send, snapshots);
    for (const [key, value] of Object.entries(fields)) assert.equal(String(saved.rows[0][key]), value, key);
    for (const [key, value] of Object.entries(before.rows[0]))
      if (!(key in fields)) assert.deepEqual(saved.rows[0][key], value, "unchanged field " + key);
    assert.deepEqual(saved.rows.slice(1), before.rows.slice(1));
    assert.equal(fs.readFileSync(file, "utf8"), original, "Apply only changes draft");
    const response = await post(`/api/session/${sid}/save`, asCopy ? { name: "copy" } : {});
    const result: any = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    const target = asCopy ? copy : file;
    assert.equal(result.board, target);
    assert.equal(sessions.get(sid)!.board, target);
    if (asCopy) {
      assert.equal(fs.readFileSync(file, "utf8"), original);
      const current = await read();
      await requestConstraints({ resource: "constraints.nets", operation: "apply", payload: {
        revision: current.revision, rows: current.rows.map((row, i) => i ? row : { ...row, voltage: "5" }),
      } }, sid, send, snapshots);
      assert.equal((await post(`/api/session/${sid}/save`, {})).status, 200);
    }
    sessions.close(sid);
    closeOpenedProject(target);
    sid = sessions.create(target).id;
    const reopened = await read();
    for (const [key, value] of Object.entries(fields))
      assert.equal(String(reopened.rows[0][key]), asCopy && key === "voltage" ? "5" : value, key);
    assert.deepEqual(reopened.rows.slice(1), before.rows.slice(1));

    // 带另存目标的失效会话不能回退到其他活动工程。
    const unchanged = fs.readFileSync(target, "utf8");
    const missing = await post("/api/session/closed-session/save", { name: "wrong" });
    assert.equal(missing.status, 404);
    assert.equal(fs.existsSync(path.join(dir, "wrong.hqpcbx")), false);
    assert.equal(fs.readFileSync(target, "utf8"), unchanged);
    const readonly = sessions.create(target, { readonly: true });
    assert.equal((await post(`/api/session/${readonly.id}/save`, {})).status, 403);
  } finally {
    for (const rec of sessions.list()) sessions.close(rec.id);
    closeOpenedProject(file); closeOpenedProject(copy);
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
