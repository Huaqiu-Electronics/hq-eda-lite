import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { SqliteBoard } from "../src/board/sqliteBoard";
import { applyConstraintChanges, readConstraintSnapshot } from "../src/service/constraintSnapshots";
import { requestConstraints } from "../pcbview/webview/webWorkspaceRequest.js";

const boardText = fs.readFileSync(path.join(__dirname, "../samples/04_all_basics.hqpcbx"), "utf8");
const plugin = vm.createContext({ Page() {} });
vm.runInContext(fs.readFileSync(path.join(__dirname,
  "../plugins/PCB/ConstraintsDemo/pages/constraints/constraints.hqs"), "utf8"), plugin);

function fixture(t, source = boardText) {
  const open = (text: string) => new SqliteBoard(new DatabaseSync(":memory:", { readBigInts: true }), text);
  let board = open(source);
  t.after(() => board.close());
  const read = (section: string) => board.readDatabase(db => readConstraintSnapshot(db, section, false));
  const snapshots = new Map();
  const send = async (url: string, init?: RequestInit) => {
    const section = new URL(url, "http://localhost").searchParams.get("section")!;
    const result = init?.body
      ? { edit: board.editDatabase(db => applyConstraintChanges(db, section, JSON.parse(String(init.body)))) }
      : read(section);
    return Response.json({ ok: true, ...result });
  };
  const apply = async (section: string, rows: object[]) => {
    const resource = "constraints." + section;
    const { revision } = await requestConstraints({ resource, operation: "read" }, "sample", send, snapshots);
    return requestConstraints({ resource, operation: "apply",
      payload: { section, operation: "apply", rows, revision } }, "sample", send, snapshots);
  };
  return {
    read, apply, text: () => board.exportText(),
    patch: (section: string, payload: object) => board.editDatabase(db => applyConstraintChanges(db, section, payload)),
    reopen() {
      const text = board.exportText();
      board.close();
      board = open(text);
      snapshots.clear();
    },
  };
}

test("只修改异网间距时保留原始空白、数值精度、层次网络名和省略的尾列", async t => {
  const row = "1|/PWR/+12V|RF-0.2|RF-0.2|Wid0.25|||||||12.000" + "|".repeat(18);
  const source = boardText.replace("1|GND|RF-0.2|RF-0.2", row);
  const f = fixture(t, source);
  const nets = f.read("nets").edit.rows;
  assert.equal(nets[0].voltage, 12);
  await f.apply("nets", nets.map(n => n.id === "3" ? n : { ...n, diffnetspace: "EdgeClr0.5" }));
  const expected = source.replace(row, row.replace("RF-0.2", "EdgeClr0.5"))
    .replace("2|SIG|RF-0.2|RF-0.2", "2|SIG|EdgeClr0.5|RF-0.2");
  assert.equal(f.text(), expected);
  f.reopen();
  assert.equal(f.text(), expected);
  assert.equal(f.read("nets").edit.rows[0].diffnetspace, "EdgeClr0.5");
});

const groups = { netClass: "netclass", netGroup: "netgroup", diffPair: "diffpair" };
for (const [section, owner] of Object.entries(groups)) {
  test(section + " 使用 V5 新建分组、改名、替换成员与规则、重开、删除", async t => {
    const f = fixture(t);
    const page = { data: { selectedConstraintPage: "constraint." + section },
      _constraintEdits: {}, setData(patch) { Object.assign(this.data, patch); } };
    const key = plugin.constraintGroupKey(section);
    const load = () => {
      const { rows, edit } = f.read(section);
      page.data[key] = plugin[section + "GroupsFromQueryRows"](plugin.prepareConstraintRows(section, rows, edit));
      plugin.acceptConstraintRead(page, section, edit);
    };
    const commit = () => f.apply(section, plugin.constraintSubmitRows(page, section));
    const dialog = (id: string, name: string, ids: string) => {
      plugin.openConstraintDialog(page, section, id, []);
      Object.assign(page.data, { constraintDialogName: name, constraintDialogMembers: ids });
      plugin.confirmConstraintDialog(page);
      assert.equal(page.data.showConstraintDialog, false);
    };
    const nets = () => f.read("nets").edit.rows;
    const initial = nets();
    load();
    dialog("", "Group-A", "1,2");
    page.data[key][0].spacing.differentNetSpacing = "RF-0.2";
    if (section === "netGroup") page.data[key][0].properties.voltage = "3.3";
    if (section === "diffPair") page.data[key][0].electrical.staticTol = "0.23";
    const created = (await commit()).rows[0];
    assert.ok(Number(created.id) > 0);
    assert.equal(created.diffnetspace, "RF-0.2");
    assert.equal(created.member, "1 2");
    assert.deepEqual(nets().map(n => n[owner]), ["Group-A", "Group-A", ""]);
    if (section === "netGroup") assert.equal(created.voltage, 3.3);
    if (section === "diffPair") assert.equal(created.statictolerance, 0.23);
    load();
    dialog(page.data[key][0].id, "Group-B", "3,2");
    page.data[key][0].spacing.differentNetSpacing = "EdgeClr0.5";
    const modified = (await commit()).rows[0];
    assert.deepEqual(modified, { ...created, name: "Group-B", member: "3 2", diffnetspace: "EdgeClr0.5" });
    f.reopen();
    assert.deepEqual(f.read(section).edit.rows, [modified]);
    assert.deepEqual(nets(), initial.map((n, index) => ({ ...n, [owner]: index ? "Group-B" : "" })));
    load();
    page.data[key] = [];
    assert.deepEqual((await commit()).rows, []);
    f.reopen();
    assert.deepEqual(nets(), initial);
    assert.deepEqual(f.read(section).edit.rows, []);
    assert.deepEqual(f.read("netClassClass").edit.rows, []);
  });
}

test("网络类交换名称、转移成员时矩阵按原主键保留，删除只移除关联项", async t => {
  const f = fixture(t);
  const [a, b] = (await f.apply("netClass", [
    { id: "", name: "A", member: "1 2" }, { id: "", name: "B", member: "3" },
  ])).rows;
  const matrix = f.read("netClassClass").edit.rows;
  assert.equal(matrix.length, 3);
  await f.apply("netClassClass", matrix.map(row => row.netclass1 === "A" && row.netclass2 === "A"
    ? { ...row, value: "RF-0.2" } : row));
  const swapped = (await f.apply("netClass", [
    { ...a, name: "B", member: "1" }, { ...b, name: "A", member: "3 2" },
  ])).rows;
  const linked = f.read("netClassClass").edit.rows.find(row => row.value === "RF-0.2")!;
  assert.equal(linked.netclass1, "B");
  assert.equal(linked.netclass2, "B");
  assert.equal(linked.id, matrix.find(row => row.netclass1 === "A" && row.netclass2 === "A")!.id);
  assert.deepEqual(f.read("nets").edit.rows.map(row => row.netclass), ["B", "A", "A"]);
  await f.apply("netClass", [swapped[0]]);
  assert.deepEqual(f.read("netClassClass").edit.rows, [linked]);
});

test("成员可从旧组迁入新组，同一提交中删除旧组并重用其名称", async t => {
  const f = fixture(t);
  const [a] = (await f.apply("netGroup", [{ id: "", name: "A", member: "1 2" }])).rows;
  const [old, added] = (await f.apply("netGroup", [
    { ...a, member: "1" }, { id: "", name: "B", member: "2 3" },
  ])).rows;
  assert.deepEqual(f.read("nets").edit.rows.map(row => row.netgroup), ["A", "B", "B"]);
  const next = await f.apply("netGroup", [old, { id: "", name: "B", member: "3" }]);
  assert.notEqual(added.id, next.rows[1].id);
  assert.deepEqual(f.read("nets").edit.rows.map(row => row.netgroup), ["A", "", "B"]);
});

test("拒绝重复、无效、冲突成员和非法字段，回滚所有变动", async t => {
  const f = fixture(t);
  const [a] = (await f.apply("diffPair", [{ id: "", name: "A", member: "1 2" }])).rows;
  const baseline = f.text();
  for (const member of ["", "1", "1 1", "1 2 3", "1 999", "1 3x"]) {
    await assert.rejects(f.apply("diffPair", [{ ...a, name: "B", member }]), /成员|网络/);
    assert.equal(f.text(), baseline);
  }
  await assert.rejects(f.apply("diffPair", [a, { id: "", name: "B", member: "2 3" }]), /归属|属于/);
  await assert.rejects(f.apply("diffPair", [{ ...a, member: "1 3", statictolerance: "NaN" }]), /数值/);
  await assert.rejects(f.apply("diffPair", [{ ...a, member: "1 3", maxuncoupledlength: "-2" }]), /不得小于零/);
  await assert.rejects(f.apply("netClass", [{ id: "", name: "X", member: "1", widthrule: "unknown-rule" }]), /不存在的规则/);
  await assert.rejects(f.apply("netGroup", [{ id: "", name: "X", member: "1", minpropdelay: 6, maxpropdelay: 2 }]), /最小约束/);
  await assert.rejects(f.apply("diffPair", [{ ...a, name: "A\nB" }]), /名称/);
  await assert.rejects(f.apply("netClass", [{ id: "", name: "X", member: "1" }, { id: "", name: "X", member: "2" }]), /重复/);
  assert.equal(f.text(), baseline);
});

test("原生增量兼容旧格式，矩阵变化后拒绝过期的网络类删除", t => {
  const f = fixture(t);
  const old = f.read("netClass").edit;
  const first = f.patch("netClass", { revision: old.revision, changes: [], added: [{ name: "A", members: ["1", "2"] }] });
  const id = first.rows[0].id;
  const second = f.patch("netClass", { revision: first.revision, changes: [], renamed: [{ id, name: "B" }] });
  assert.deepEqual(f.read("nets").edit.rows.map(row => row.netclass), ["B", "B", ""]);
  const matrix = f.read("netClassClass").edit;
  f.patch("netClassClass", { revision: matrix.revision, changes: [{ id: matrix.rows[0].id, fields: { value: "RF-0.2" } }] });
  const unchanged = f.text();
  assert.throws(() => f.patch("netClass", { revision: second.revision, changes: [], removed: [id] }), /约束已变化/);
  assert.equal(f.text(), unchanged);
  const current = f.read("netClass").edit;
  assert.throws(() => f.patch("netClass", { revision: current.revision, changes: [], removed: [id],
    members: [{ id, members: ["1"] }] }), /已删除/);
  assert.equal(f.text(), unchanged);
  assert.deepEqual(f.patch("netClass", { revision: current.revision, changes: [], removed: [id] }).rows, []);
});
