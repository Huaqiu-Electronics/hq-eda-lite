import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { SqliteBoard } from "../src/board/sqliteBoard";
import { knownPlugins } from "../src/http/plugins";
import { readConstraintSnapshot } from "../src/service/constraintSnapshots";
import { applySpacingRules, readSpacingRules } from "../src/service/spacingRules";
import { applyTrackWidthRules, readTrackWidthRules } from "../src/service/trackWidthRules";
import { applyViaRules, readViaRules } from "../src/service/viaRules";
import { requestConstraints } from "../pcbview/webview/webWorkspaceRequest.js";

const original = fs.readFileSync(path.join(__dirname, "../samples/04_all_basics.hqpcbx"), "utf8");
const script = fs.readFileSync(path.join(__dirname,
  "../plugins/PCB/ConstraintsDemo/pages/constraints/constraints.hqs"), "utf8");

test("正式构建的 HTTP 清单提供约束管理器入口和页面资源", () => {
  const plugins = path.join(__dirname, "../dist/plugins");
  const entry = knownPlugins(plugins).find(item => item.id === "sample.constraints.demo");
  assert.ok(entry, "构建必须包含 ConstraintsDemo");
  for (const file of [entry.entry, "pages/constraints/constraints.hqml", "pages/constraints/constraints.hqs",
    "pages/constraints/constraints.hqss", "i18n/zh-CN.yaml", "icons/rule_down.png"]) {
    assert.ok(fs.statSync(path.join(entry.dir, file)).isFile(), file);
  }
});

// 执行 V5 页面方法，模拟宿主的 JSON 边界，读写和重开都使用实际工程服务。
async function load(t: TestContext, section: "width" | "diff" | "spacing" | "via") {
  const open = (text: string) => new SqliteBoard(new DatabaseSync(":memory:", { readBigInts: true }), text);
  let board = open(original);
  t.after(() => board.close());
  const read = () => board.readDatabase(db => {
    if (section === "spacing") return readSpacingRules(db, false);
    if (section === "via") return readViaRules(db, false);
    return readTrackWidthRules(db, false, section === "diff");
  });
  const send = async (url: string, init?: RequestInit) => {
    assert.equal(url, "/api/pcb/rules/" + section + "?session=test");
    if (!init) return Response.json({ ok: true, ...read() });
    const payload = JSON.parse(String(init.body));
    const result = board.editDatabase(db => {
      if (section === "spacing") return applySpacingRules(db, payload);
      if (section === "via") return applyViaRules(db, payload);
      return applyTrackWidthRules(db, payload, section === "diff");
    });
    return Response.json({ ok: true, ...result });
  };
  let pending: Promise<any> | undefined;
  const request = (payload: any) => {
    assert.equal(payload.section ?? section, section);
    pending = requestConstraints({ resource: "rules." + section, operation: payload.operation, payload }, "test", send);
    return pending;
  };
  let page: any;
  const ctx = vm.createContext({ Page(spec) {
    page = { ...spec.methods, data: spec.data, setData(patch) { Object.assign(this.data, patch); },
      hqa: { widthRules: request, designRules: request, viaRules: request } };
  } });
  vm.runInContext(script, ctx);
  const key = "design." + ({ width: "trackWidth", diff: "diffTrackWidth", via: "via", spacing: "spacing" })[section];
  Object.assign(page.data, ctx.pageState("constraint.nets", key, key));
  if (section === "via") page.onViaReload();
  else if (section === "width") page.onWidthReload();
  else page.onDesignReload();
  await pending;
  assert.equal(page.data.ruleApplyOn, false);
  const apply = async () => {
    assert.equal(page.data.ruleApplyOn, true, page.data.currentStatus);
    pending = undefined;
    page.onApply();
    assert.ok(pending, "Apply 应提交当前页面");
    await pending;
    assert.equal(page.data.ruleApplyOn, false, page.data.currentStatus);
  };
  const reopen = () => {
    const saved = read();
    const text = board.exportText();
    board.close();
    board = open(text);
    assert.deepEqual(read(), saved);
    return board.readDatabase(db => readConstraintSnapshot(db, "nets", false).edit.rules);
  };
  return { page, apply, reopen, read, request, text: () => board.exportText() };
}

test("间距矩阵整层及单层编辑，新增规则并更新五项默认映射，保留其他单元格", async t => {
  const { page, apply, reopen, read } = await load(t, "spacing");
  const initial = read() as ReturnType<typeof readSpacingRules>;
  page.setData({ designRuleName: "RF-new" });
  page.onDesignAdd();
  const edit = (value: string) => page.onDesignCellEdit({ detail: {
    row: page.data.designSpacingRows[0], field: "object2", value } });
  edit("0.4");
  page.onSpacingLayer({ detail: { row: { id: "1" } } });
  edit("0.425");
  for (let slot = 0; slot < 5; slot++) page.onSpacingRulePick({
    currentTarget: { dataset: { slot: String(slot) } }, detail: { value: "2" } });
  await apply();
  assert.ok(reopen().space.includes("RF-new"));
  const saved = read() as typeof initial;
  assert.deepEqual(saved.rows.filter(r => r.rule !== "RF-new"), initial.rows);
  const added = saved.rows.filter(r => r.rule === "RF-new");
  assert.equal(added.length, 45 * initial.layers.length);
  for (const row of added) assert.equal(row.space, row.a === 1 && row.b === 2 ? (row.layerId === "1" ? 0.425 : 0.4) : -1);
  assert.ok(saved.values.every(v => v.value === "RF-new"));
});

for (const section of ["width", "diff"] as const) {
  test(section + " 新建线宽、汇总行与单层编辑、改名和切换默认、删除后重开", async t => {
    const { page, apply, reopen, read } = await load(t, section);
    const diff = section === "diff";
    const draft = () => diff ? page._designDrafts.diff : page._widthDraft;
    const add = (name: string) => {
      if (diff) { page.setData({ designRuleName: name }); page.onDesignAdd(); }
      else { page.onWidthAddOpen(); page.setData({ widthNameText: name }); page.onWidthNameConfirm(); }
    };
    add("Wid0.3");
    const rows = () => diff ? page.data.designDiffTrackWidthRows : page.data.designTrackWidthRows;
    const edit = (index: number, field: string, value: string) =>
      page[diff ? "onDesignCellEdit" : "onCellEdit"]({ detail: { row: rows()[index], field, value } });
    edit(0, "defaultWidth", "0.35");
    edit(2, diff ? "defaultGap" : "minWidth", "0.23");
    await apply();
    assert.equal(draft().rows[1].originalRule, "Wid0.3");
    if (diff) { page.setData({ designRuleName: "Signal" }); page.onDesignRename(); }
    else { page.onWidthRenameOpen(); page.setData({ widthNameText: "Signal" }); page.onWidthNameConfirm(); }
    assert.equal(draft().rows[1].originalRule, "Wid0.3");
    add("Wid0.6");
    const pick = (value: string) => page[diff ? "onDiffDefault" : "onWidthDefault"]({ detail: { value } });
    pick("1");
    await apply();
    const saved = read() as ReturnType<typeof readTrackWidthRules>;
    assert.equal(saved.defaultRule, "Wid0.6");
    const signal = saved.rows.filter(r => r.rule === "Signal");
    assert.deepEqual(signal.map(r => r.defaultWidth), [0.35, 0.35]);
    assert.deepEqual(signal.map(r => diff ? r.defaultGap : r.minWidth), [0.15, 0.23]);
    pick("0");
    page[diff ? "onDesignDelete" : "onWidthDelete"]();
    await apply();
    assert.deepEqual(reopen()[diff ? "difftrackwidthrule" : "widthrule"], ["Signal"]);
  });
}

test("过孔新建、选为默认、盲埋孔与焊盘栈间距编辑，保存重开", async t => {
  const { page, apply, reopen, read } = await load(t, "via");
  page.onViaNew();
  page.setData({ viaDialogName: "Via-06", viaDiameter: "0.6", viaDrill: "0.3" });
  page.onViaDialogConfirm();
  page.onViaAdd();
  page.onViaDefault({ detail: { value: "1" } });
  page.onViaBbAdd();
  page.setData({ viaDialogName: "BB1", viaPickIndex: 1 });
  page.onViaDialogConfirm();
  page.onViaSpace1({ detail: { row: page.data.viaSpace1Rows[0] } });
  page.onViaSpace2({ detail: { row: page.data.viaSpace2Rows[1] } });
  page.onViaSpaceAdd();
  page.onViaSpaceEdit({ detail: { row: page.data.designPadstackSpacingRows[0], field: "clearance", value: "0.24" } });
  await apply();
  assert.ok(reopen().defaultvia.includes("Via-06"));
  const saved = read() as ReturnType<typeof readViaRules>;
  assert.equal(saved.defaultVia, "Via-06");
  assert.equal(saved.bbVias[0].padstack, "Via-06");
  assert.equal(saved.spaces[0].clearance, 0.24);
  assert.ok(saved.definitions.some(p => p.name === "Via-06"));
});

test("过期或无效的设计规则草稿应被拒绝，不留部分改动", async t => {
  for (const section of ["spacing", "width", "diff", "via"] as const) {
    const { read, request, text } = await load(t, section);
    const before = text();
    const draft: any = { ...read(), operation: "apply" };
    await assert.rejects(request({ ...draft, revision: "stale" }), /已变化/);
    if (section === "spacing") draft.rows[0].space = -2;
    else if (section === "via") draft.defaultVia = "missing";
    else {
      draft.defaultRule = "bad";
      draft.rows = draft.layers.map(l => ({ layerId: l.id, rule: "bad", defaultWidth: 0.1, minWidth: 0.4, maxWidth: -1, neck: -1 }));
    }
    await assert.rejects(request(draft), /无效|间距必须/);
    assert.equal(text(), before);
  }
});
