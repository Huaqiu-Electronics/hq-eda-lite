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

/** 读写共用工程连接，写入由 SqliteBoard 的实际事务负责回滚。 */
function fixture(t, source = boardText) {
  const open = (text: string) => new SqliteBoard(new DatabaseSync(":memory:", { readBigInts: true }), text);
  let board = open(source);
  t.after(() => board.close());
  const read = (section: string) => board.readDatabase(db => readConstraintSnapshot(db, section, false));
  // 模拟同一弹窗连续编辑，重开时明确丢弃缓存。
  const snapshots = new Map();
  // 使用真实的整页转增量逻辑，避免只验证原生 API。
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
    request: (req: any) => requestConstraints(req, "sample", send, snapshots),
    patch: (section: string, payload: object) => board.editDatabase(db => applyConstraintChanges(db, section, payload)),
    reopen() {
      const text = board.exportText();
      board.close();
      board = open(text);
      snapshots.clear();
    },
  };
}

/** 连接即时保存的约束页面，并在每次提交后回读工程数据。 */
function constraintPage(f: ReturnType<typeof fixture>, section: string) {
  const key = plugin.constraintGroupKey(section);
  const errors: unknown[] = [];
  let writes = 0;
  const page: any = {
    data: { selectedConstraintPage: "constraint." + section },
    _constraintEdits: {},
    setData(patch: object) { Object.assign(this.data, patch); },
  };
  const load = () => {
    const { rows, edit } = f.read(section);
    page.data[key] = plugin[section + "GroupsFromQueryRows"](plugin.prepareConstraintRows(section, rows, edit));
    plugin.acceptConstraintRead(page, section, edit);
    return page.data[key];
  };
  page.hqa = {
    constraintRules: (values: any) => {
      const resource = "constraints." + values.section;
      const result = values.operation === "apply"
        ? f.request({ resource, operation: "apply", payload: values })
        : Promise.resolve(f.read(values.section).edit);
      return result.then((saved: any) => {
        if (values.operation === "apply") {
          writes++;
          // 插件完成回调后会重新加载页面；这里提供测试用的回读数据。
          setImmediate(() => load());
        }
        return saved;
      }, (error: unknown) => {
        errors.push(error);
        throw error;
      });
    },
  };
  const settle = async () => {
    for (let i = 0; i < 100; i++) {
      await new Promise(resolve => setImmediate(resolve));
      if (!page._constraintEdits[section]?.busy) {
        await new Promise(resolve => setImmediate(resolve));
        break;
      }
    }
    assert.deepEqual(errors, []);
    assert.equal(!!page._constraintEdits[section]?.busy, false);
  };
  const commit = async () => {
    await settle();
    const rows = plugin.constraintSubmitRows(page, section);
    const current = f.read(section).edit;
    if (JSON.stringify(rows) === JSON.stringify(current.rows)) return current;
    const saved = await f.apply(section, rows);
    load();
    return saved;
  };
  return { page, key, load, commit, settle, writes: () => writes };
}

test("只修改异网间距时保留原始空白、数值精度、层次网络名和省略的尾列", async t => {
  const row = "1|/PWR/+12V|RF-0.2|RF-0.2|Wid0.25|||||||12.000" + "|".repeat(18);
  const source = boardText.replace("1|GND|RF-0.2|RF-0.2", row);
  const f = fixture(t, source);
  const nets = f.read("nets").edit.rows;
  assert.equal(nets[0].voltage, 12);
  await f.apply("nets", nets.map(n => n.id === "3" ? n : { ...n, diffnetspace: "EdgeClr0.5" }));
  // 未编辑列保留原始拼写，便于发现整行重写造成的精度变化。
  const expected = source.replace(row, row.replace("RF-0.2", "EdgeClr0.5"))
    .replace("2|SIG|RF-0.2|RF-0.2", "2|SIG|EdgeClr0.5|RF-0.2");
  assert.equal(f.text(), expected);
  f.reopen();
  assert.equal(f.text(), expected);
  assert.equal(f.read("nets").edit.rows[0].diffnetspace, "EdgeClr0.5");
});

// 规则只改名称时，网络行本身没有变化，旧草稿也必须失效。
test("默认过孔过滤普通焊盘，候选改名使旧网络版本失效", t => {
  const db = new DatabaseSync(":memory:", { readBigInts: true });
  t.after(() => db.close());
  db.exec(fs.readFileSync(path.join(__dirname, "../orm/generated/HQPCBLite_Table_Initialization.sql"), "utf8"));
  db.exec(`INSERT INTO constraint_net(id,netname) VALUES(1,'GND');
    INSERT INTO designrule_via(id,padstackname,isvia) VALUES(1,'pad',0),(2,'Via',1);
    INSERT INTO designrule_space(id,object1,object2,layer,rulename,space) VALUES(1,1,2,0,'old',0.22)`);
  const edit = () => readConstraintSnapshot(db, "nets", false).edit;
  const before = edit();
  assert.deepEqual(before.rules.defaultvia, ["Via"]);
  // 模拟另一窗口修改规则，首次草稿的 revision 必须拒绝写入。
  db.exec("UPDATE designrule_space SET rulename='new' WHERE id=1");
  const apply = (revision: string, fields: object) =>
    applyConstraintChanges(db, "nets", { revision, changes: [{ id: "1", fields }] });
  assert.throws(() => apply(before.revision, { diffnetspace: "old" }), /已变化/);
  assert.throws(() => apply(edit().revision, { diffnetspace: "old" }), /不存在的规则/);
  assert.throws(() => apply(edit().revision, { defaultvia: "pad" }), /不存在的规则/);
  assert.throws(() => apply(edit().revision, { minpropdelay: 3, maxpropdelay: 2 }), /最小约束/);
});

// 执行插件的查询投影、对话框和整页提交，确保页面临时 ID 不会进入工程。
for (const section of ["pinPair", "matchGroup"]) test(section + " 新增、改名、迁移、延迟、删除及重开", async t => {
  const f = fixture(t);
  const { page, key, load, commit, settle, writes } = constraintPage(f, section);
  const pair = section === "pinPair";
  load();
  plugin.openConstraintDialog(page, section, "", []);
  Object.assign(page.data, { constraintDialogName: "A", constraintDialogMembers: pair ? "1" : "1,2" });
  plugin.confirmConstraintDialog(page);
  assert.equal(page.data.showConstraintDialog, false);
  await settle();
  assert.equal(writes(), 1);
  assert.equal(f.read(section).edit.rows.length, 1);
  const [created] = (await commit()).rows;
  assert.ok(Number(created.id) > 0);
  f.reopen();
  const [group] = load();
  if (pair) {
    // 无匹配组也应能建立引脚对。所属网络按真实名称反查 ID。
    assert.equal(created.matchGroup, "");
    group.netName = "SIG";
    Object.assign(group.members[0], { pinPair: "B", minPropDelay: "1.125", maxPropDelay: "2" });
  } else {
    assert.equal(created.baseline, 0);
    Object.assign(group, { matchGroupName: "B", baseline: "SIG", relativeDelay: "-2.125", members: group.members.slice(1) });
  }
  // 网络变动属于原行更新，不能重新分配引脚对或匹配组的 ID。
  const [saved] = (await commit()).rows;
  assert.equal(saved.id, created.id);
  f.reopen();
  assert.deepEqual(f.read(section).edit.rows, [saved]);
  const original = f.text();
  if (pair) {
    assert.deepEqual(saved, { ...created, netid: "2", pinpair: "B", minpropdelay: 1.125, maxpropdelay: 2 });
    await assert.rejects(f.apply(section, [{ ...saved, netid: "999" }]), /网络/);
    await assert.rejects(f.apply(section, [saved, { ...saved, id: "", netid: "1" }]), /重复/);
    await assert.rejects(f.apply(section, [{ ...saved, maxpropdelay: "1" }]), /最小约束/);
  } else {
    assert.deepEqual(saved, { ...created, name: "B", member: "2", baseline: 2, relativedelay: -2.125 });
    assert.deepEqual(f.read("nets").edit.rows.map(row => row.matchgroup), ["", "B", ""]);
    await assert.rejects(f.apply(section, [{ ...saved, name: "C", member: "3" }]), /基准/);
  }
  // 无效的最终状态必须回滚，包括已经执行的归属及名称变动。
  assert.equal(f.text(), original);
  load();
  page.data[key] = [];
  assert.deepEqual((await commit()).rows, []);
  f.reopen();
  assert.deepEqual(f.read(section).edit.rows, []);
  assert.deepEqual(f.read("nets").edit.rows.map(row => row.matchgroup), ["", "", ""]);
});

test("旧引脚对显式关联随匹配组改名、移除同步，独立引脚对不受影响", async t => {
  const f = fixture(t);
  const [group] = (await f.apply("matchGroup", [{ id: "", name: "G", member: "1 2", baseline: "1" }])).rows;
  // 同一网络并存旧版显式关联和 V5 独立引脚对，只有前者应跟随改名。
  const pairs = () => f.read("pinPair").edit;
  f.patch("pinPair", { revision: pairs().revision, changes: [],
    added: [{ name: "A", netId: "1", matchGroup: "G" }, { name: "B", netId: "1" }] });
  await f.apply("matchGroup", [{ ...group, name: "Next" }]);
  assert.deepEqual(pairs().rows.map(r => r.matchGroup), ["Next", ""]);
  await f.apply("matchGroup", []);
  f.reopen();
  assert.deepEqual(pairs().rows.map(r => r.matchGroup), ["", ""]);
});

const groups = { netClass: "netclass", netGroup: "netgroup", diffPair: "diffpair" };
for (const [section, owner] of Object.entries(groups)) {
  test(section + " 使用 V5 新建分组、改名、替换成员与规则、重开、删除", async t => {
    const f = fixture(t);
    const { page, key, load, commit, settle, writes } = constraintPage(f, section);
    const dialog = async (id: string, name: string, ids: string) => {
      const before = writes();
      plugin.openConstraintDialog(page, section, id, []);
      Object.assign(page.data, { constraintDialogName: name, constraintDialogMembers: ids });
      plugin.confirmConstraintDialog(page);
      assert.equal(page.data.showConstraintDialog, false);
      await settle();
      assert.equal(writes(), before + 1);
    };
    const nets = () => f.read("nets").edit.rows;
    // 删除后对照完整网络快照，确认没有改动其他类型的归属或电气参数。
    const initial = nets();
    load();
    await dialog("", "Group-A", "1,2");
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
    await dialog(page.data[key][0].id, "Group-B", "3,2");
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
  // 既有差分对改名与非法成员一起提交时，名称也应回滚。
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
  // 类间矩阵同样只接受有效的间距引用。
  assert.throws(() => f.patch("netClassClass", { revision: matrix.revision,
    changes: [{ id: matrix.rows[0].id, fields: { value: "missing" } }] }), /不存在的规则/);
  f.patch("netClassClass", { revision: matrix.revision, changes: [{ id: matrix.rows[0].id, fields: { value: "RF-0.2" } }] });
  // 矩阵已更新，按旧分组快照提交删除会丢失新的类间规则。
  const unchanged = f.text();
  assert.throws(() => f.patch("netClass", { revision: second.revision, changes: [], removed: [id] }), /约束已变化/);
  assert.equal(f.text(), unchanged);
  const current = f.read("netClass").edit;
  assert.throws(() => f.patch("netClass", { revision: current.revision, changes: [], removed: [id],
    members: [{ id, members: ["1"] }] }), /已删除/);
  assert.equal(f.text(), unchanged);
  assert.deepEqual(f.patch("netClass", { revision: current.revision, changes: [], removed: [id] }).rows, []);
});
