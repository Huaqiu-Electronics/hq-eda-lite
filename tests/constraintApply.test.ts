import assert from "node:assert/strict";
import { test } from "node:test";
import { requestConstraints } from "../pcbview/webview/webWorkspaceRequest.js";

// 模拟插件读快照后提交整页，记录实际发送到 Lite HTTP 接口的增量。
function fixture() {
  const rows = [
    { id: "1", netname: "+12V", diffnetspace: "RF-0.2", voltage: 12 },
    { id: "2", netname: "GND", diffnetspace: "", voltage: 0 },
  ];
  const edit = { rows, canWrite: true, readOnly: false, revision: "v1", writeFields: ["diffnetspace", "voltage"] };
  const posts: unknown[] = [], snapshots = new Map();
  let reads = 0;
  const send = async (url: string, init?: RequestInit) => {
    if (init?.body) posts.push(JSON.parse(String(init.body)));
    else reads++;
    return Response.json({ ok: true, edit });
  };
  const run = (payload?: object, session = "a") => requestConstraints({
    resource: "constraints.nets", operation: payload ? "apply" : "read", payload,
  }, session, send, snapshots);
  return { edit, posts, run, reads: () => reads };
}

test("Apply 按 ID 对比整页，只提交实际修改的可写字段", async () => {
  const f = fixture();
  const { rows, revision } = await f.run();
  await f.run({ revision, rows: [rows[1], { ...rows[0], voltage: "12", netname: "display", diffnetspace: "RF-0.5" }] });
  assert.equal(f.reads(), 1);
  assert.deepEqual(f.posts, [{ revision, changes: [{ id: "1", fields: { diffnetspace: "RF-0.5" } }], members: [] }]);
});

test("过期、只读、重复和缺行的整表不能写入", async () => {
  const { run, posts, edit } = fixture();
  const { rows, revision } = await run();
  await assert.rejects(run({ revision: "old", rows }), /版本/);
  await assert.rejects(run({ revision, rows: [rows[0], rows[0]] }), /重复/);
  await assert.rejects(run({ revision, rows: [rows[0]] }), /不完整/);
  edit.readOnly = true;
  await assert.rejects(run({ revision, rows }, "b"), /只读/);
  assert.deepEqual(posts, []);
});

test("原生增量保持原样，清空规则仍能提交", async () => {
  const { run, posts } = fixture();
  const patch = { revision: "v1", changes: [{ id: "1", fields: { diffnetspace: "" } }] };
  await run(patch);
  await run({ revision: "v1", rows: [{ id: "1", diffnetspace: "" }, { id: "2" }] });
  assert.deepEqual(posts, [patch, { ...patch, members: [] }]);
});
