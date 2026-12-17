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
import { bindViaFiles, requestConstraints } from "../pcbview/webview/webWorkspaceRequest.js";
import { applyAdditionalRules, readAdditionalRules } from "../src/service/additionalDesignRules";
import { parseCircularPsk } from "../src/service/viaPadstacks";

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
async function load(t: TestContext, section: "width" | "diff" | "spacing" | "via" | "component" | "smd" | "board", source = original) {
  const open = (text: string) => new SqliteBoard(new DatabaseSync(":memory:", { readBigInts: true }), text);
  let board = open(source);
  t.after(() => board.close());
  const read = () => board.readDatabase(db => {
    if (section === "board" || section === "component" || section === "smd") return readAdditionalRules(db, section, false);
    if (section === "spacing") return readSpacingRules(db, false);
    if (section === "via") return readViaRules(db, false);
    return readTrackWidthRules(db, false, section === "diff");
  });
  // 测试通道保持 HTTP 的 JSON 边界，防止 BigInt 在真实浏览器中序列化失败。
  const send = async (url: string, init?: RequestInit) => {
    if (url === "/api/pcb/rules/via/psk?session=test") {
      const { text } = JSON.parse(String(init?.body));
      return Response.json({ ok: true, name: parseCircularPsk(text).name });
    }
    assert.equal(url, "/api/pcb/rules/" + section + "?session=test");
    if (!init) return Response.json({ ok: true, ...read() });
    const payload = JSON.parse(String(init.body));
    const result = board.editDatabase(db => {
      if (section === "board" || section === "component" || section === "smd") return applyAdditionalRules(db, section, payload);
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
  const key = "design." + ({ width: "trackWidth", diff: "diffTrackWidth", via: "via", spacing: "spacing",
    board: "board", component: "componentSpacing", smd: "viaOnSmdPad" })[section];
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
  // 丢弃原连接及内存缓存，验证保存文本足以重建完整规则快照。
  const reopen = () => {
    const saved = read();
    const text = board.exportText();
    board.close();
    board = open(text);
    assert.deepEqual(read(), saved);
    return board.readDatabase(db => readConstraintSnapshot(db, "nets", false).edit.rules);
  };
  return { page, apply, reopen, read, request, text: () => board.exportText(),
    query: (sql: string) => board.readDatabase(db => db.prepare(sql).all()) };
}

test("Board 汇总编辑保留原层身份，单条修改不影响其他层，缺失对象对可新增", async t => {
  const { page, apply, reopen, read, request } = await load(t, "board");
  const snapshot = () => read() as ReturnType<typeof readAdditionalRules>;
  const initial = snapshot();
  // 同一对象对分别存在于两层，汇总操作不能合并两个主键。
  const cells = initial.rows.filter(row => row.a === 11 && row.b === 2);
  assert.equal(cells.length, 2);
  const row = page.data.designBoardRows.find(r => r.a === 11);
  page.onDesignCellEdit({ detail: { row, field: "object2", value: "0.41" } });
  // Cavity / Track 在样板中为空，插件会分配 new- 临时身份。
  const cavity = page.data.designBoardRows.find(r => r.a === 14);
  page.onDesignCellEdit({ detail: { row: cavity, field: "object1", value: "0.38" } });
  await apply();
  reopen();
  const saved = snapshot();
  assert.deepEqual(saved.rows.filter(r => r.a === 11 && r.b === 2), cells.map(c => ({ ...c, space: 0.41 })));
  assert.ok(saved.rows.some(r => r.a === 14 && r.b === 1 && r.space === 0.38));
  await assert.rejects(request({ ...saved, operation: "apply", rows: saved.rows.slice(1) }), /不完整/);
  // 服务层还接受单行修改，不把 API 改动误当成 UI 的跨层汇总编辑。
  const changed = saved.rows.find(r => r.id === cells[0].id)!;
  changed.space = 0.27;
  await request({ ...saved, operation: "apply" });
  assert.deepEqual(snapshot().rows, saved.rows);
  reopen();
});

for (const section of ["component", "smd"] as const) test(section + " 逐项编辑并保存重开", async t => {
  const { page, apply, reopen, read } = await load(t, section);
  const snapshot = () => read() as ReturnType<typeof readAdditionalRules>;
  const original = snapshot().values;
  assert.equal(original.length, section === "component" ? 6 : 4);
  const expected = original.map((row, i) => section === "component" ? (i + 1) / 10 : !row.value);
  if (section === "component") {
    for (const [i, row] of page.data.designComponentSpacingRows.entries())
      page.onDesignCellEdit({ detail: { row, field: "clearance", value: String(expected[i]) } });
  } else {
    // 模板三个开关使用固定的 Global 主键，避免只测服务层而漏掉错误的事件映射。
    page.onSmdAllowed({ detail: { value: Number(expected[0]) } });
    for (const id of ["23", "24", "25"]) page.onSmdToggle({ currentTarget: { dataset: { id } } });
  }
  await apply();
  reopen();
  assert.deepEqual(snapshot().values.map(row => row.value), expected);
});

test("PSK 在预览时只读，Apply 后才保存圆形通孔及登记资格", async t => {
  const { page, apply, reopen, text, read } = await load(t, "via");
  const xml = '<Padstack Name="ViaPSK"><Units Type="Millimeter"/><Drill><Hole FinishedSize="0.3"/></Drill>' +
    '<DesignLayer Usage="All"><RegularPad Geometry="Circle" Diameter="0.62"/></DesignLayer></Padstack>';
  // 模拟文件选择事件，使用真实的插件回调、预览解析、Apply 和序列化。
  bindViaFiles(page, () => ({ files: [new File([xml], "via.psk")], click() { this.onchange(); } }));
  // 预览不应在对象树或主键高水位留下任何临时行。
  const before = text();
  page.onViaPadAdd();
  for (let i = 0; i < 10 && page._viaPskBusy; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(page._viaDraft.newPsk[0]?.name, "ViaPSK", page.data.currentStatus);
  assert.equal(text(), before);
  await apply();
  assert.ok(!reopen().defaultvia.includes("ViaPSK"));
  const saved = read() as ReturnType<typeof readViaRules>;
  assert.ok(saved.padstackNames.includes("ViaPSK"));
  assert.ok(saved.definitions.some(row => row.name === "ViaPSK" && row.from === "0" && row.to === "1"));
});

// 刻意让 layer_id 和 conductor_index 不同，检查新增时不会产生错误的层 1。
const sparse = original.replace("|1|Conductor2|Conductor2|", "|7|Bottom|Bottom|")
  .replaceAll("|1|RF-0.2\n", "|7|RF-0.2\n");
for (const section of ["width", "diff", "spacing"] as const) test(section + " 按真实层号 0、7 新增", async t => {
  const { page, apply, reopen, read } = await load(t, section, sparse);
  if (section === "width") {
    page.onWidthAddOpen();
    page.setData({ widthNameText: "Wid0.3" });
    page.onWidthNameConfirm();
  } else {
    page.setData({ designRuleName: "Wid0.3" });
    page.onDesignAdd();
  }
  await apply();
  reopen();
  const saved = read() as ReturnType<typeof readTrackWidthRules>;
  assert.equal(saved.layers[1].title, "Bottom");
  assert.deepEqual([...new Set(saved.rows.filter(r => r.rule === "Wid0.3").map(r => r.layerId))], ["0", "7"]);
});

test("PSK 按层保存不同用途、槽孔和单位，导入失败回滚定义树", async t => {
  const { request, read, reopen, query, text } = await load(t, "via", sparse);
  const xml = '<Padstack Name="Slot" Usage="Via"><Units Type="mil"/><Drill Plating="Plated"><Slot XSize="8" YSize="12"/></Drill>' +
    '<DesignLayer Usage="Begin"><RegularPad Geometry="Rectangle" Width="24" Height="32"/></DesignLayer>' +
    '<DesignLayer Usage="End"><AntiPad Geometry="Circle" Diameter="40"/><ThermalPad Geometry="Oval" Width="24" Height="32"/></DesignLayer></Padstack>';
  // 真实 XML 同时声明槽孔和三种不同用途，逐条核对量化后的 DBU。
  const draft = read() as ReturnType<typeof readViaRules>;
  const submit = (source: string) => request({ ...draft, operation: "apply", padstackNames: [...draft.padstackNames, "Slot"],
    newPsk: [{ name: "Slot", text: source }] });
  const original = text();
  // 层解析在分配主键后执行，失败时必须连同对象节点和高水位一起回滚。
  await assert.rejects(submit(xml.replace("End", "Inner9")), /不存在的层/);
  assert.equal(text(), original);
  await submit(xml);
  reopen();
  assert.equal(query("SELECT raw_definition FROM padstack_def WHERE padstack_name='Slot'")[0].raw_definition, xml);
  const drill = query("SELECT * FROM drill_geometry WHERE drill_name='Slot'")[0];
  assert.deepEqual([drill.drill_type, drill.slot_width_mm, drill.slot_height_mm], [2n, 203200n, 304800n]);
  // 通过对象树定位 PSK 自己的三个图形，避免样板已有焊盘造成误报。
  const pads = query(`SELECT p.layer_id,p.pad_use_type,p.geometry_type,p.width_mm FROM pad_geometry p
    JOIN object_node child ON child.object_id=p.id JOIN object_node parent ON parent.id=child.parent_node_id
    JOIN padstack_def d ON d.id=parent.object_id WHERE d.padstack_name='Slot' ORDER BY child.sort_order`);
  assert.deepEqual(pads.map(r => Object.values(r)), [[0n,1n,1n,609600n],[7n,2n,2n,1016000n],[7n,3n,4n,609600n]]);
});

test("ShapeSymbol 支持相对圆弧、全圆和闭合多边形，拒绝开放路径", async t => {
  const { request, read, reopen, query } = await load(t, "via");
  const path = (d: string) => '<RegularPad Geometry="Shape_Symbol"><ShapeSymbol OriginX="0.1"><Shapes><Path D="' +
    d + '"/></Shapes></ShapeSymbol></RegularPad>';
  const xml = '<Padstack Name="Custom"><DesignLayer Usage="Top">' +
    path("M 1 0 a 1 1 0 0 1 -2 0 a 1 1 0 0 1 2 0 Z") +
    '</DesignLayer><DesignLayer Usage="Bottom">' + path("M 0 0 h 1 v 1 H 0 Z") + '</DesignLayer></Padstack>';
  const draft = read() as ReturnType<typeof readViaRules>;
  assert.throws(() => parseCircularPsk(xml.replace("H 0 Z", "H 0")), /闭合/);
  await request({ ...draft, operation: "apply", padstackNames: [...draft.padstackNames, "Custom"],
    newPsk: [{ name: "Custom", text: xml }] });
  reopen();
  // 全圆保留参数直径，另一层保留四个真实顶点及图形原点。
  const rows = query(`SELECT p.* FROM pad_geometry p JOIN object_node child ON child.object_id=p.id
    JOIN object_node parent ON parent.id=child.parent_node_id JOIN padstack_def d ON d.id=parent.object_id
    WHERE d.padstack_name='Custom' ORDER BY child.sort_order`);
  assert.deepEqual([rows[0].geometry_type, rows[0].diameter_mm, rows[0].offset_x_mm], [2n, 2000000n, 100000n]);
  const raw = JSON.parse(String(rows[1].raw_geom_json));
  assert.equal(raw.outline.length, 4);
  assert.equal(raw.outline[0].x, 100000);
});

test("间距矩阵支持旧工程反向记录并保留主键", async t => {
  const source = original.replace("2|1|2|0.20000000000000001||RF-0.2", "2|2|1|0.20000000000000001||RF-0.2");
  const { read, request, reopen } = await load(t, "spacing", source);
  const draft = read() as ReturnType<typeof readSpacingRules>;
  // 反向记录应原位更新，不增加一条正向记录来掩盖原值。
  const row = draft.rows.find(r => r.id === "2")!;
  assert.equal(row.a, 2);
  row.space = .372;
  await request({ ...draft, operation: "apply" });
  reopen();
  assert.deepEqual((read() as typeof draft).rows, draft.rows);
});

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
  // 五个选项分别映射五条 Global 记录，重开后不应仅保留第一项。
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
    // 改名之前记住原始规则身份，避免整层被识别成删除再新增。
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
  // 盲埋孔与间距在同次 Apply 引用新定义，验证事务内的写入顺序。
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
    // 同一工程分别触发版本冲突和业务校验，两条失败路径均应保留原始文本。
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
