import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { SqliteBoard } from "../src/board/sqliteBoard";
import { LiteServer } from "../src/http/server";
import { SessionHub } from "../src/session/hub";
import { closeOpenedProject } from "../orm/openHqpcbxProject";
import { appendTrackAndVias } from "../src/board/hqpcbxEdit";
import { slideTrack } from "../src/board/slideTrack";
import { createBoardClearanceResolver } from "../src/board/boardRules";
import { BoardEdit } from "../src/board/boardEdit";
import { trackPourClearance } from "../src/board/trackPourClearance";
import { readConstraintSnapshot, applyConstraintChanges } from "../src/service/constraintSnapshots";
import { readTrackWidthRules, applyTrackWidthRules } from "../src/service/trackWidthRules";

// 远离样板已有对象，避免把工程中原有间距问题误算作新走线的冲突。
const sample = fs.readFileSync(path.join(__dirname, "../samples/04_all_basics.hqpcbx"), "utf8");
function fixture(t: TestContext) {
  const open = (text: string) => new SqliteBoard(new DatabaseSync(":memory:", { readBigInts: true }), text);
  let board = open(sample);
  t.after(() => board.close());
  // 通过正式约束 API 构造归属，避免手写反向字段掩盖编辑器与布线字段不一致。
  const apply = (section: string, patch: object) => board.editDatabase(db => {
    const edit = readConstraintSnapshot(db, section, false).edit;
    return applyConstraintChanges(db, section, { revision: edit.revision, changes: [], ...patch });
  });
  return {
    apply, sql: (sql: string) => board.editDatabase(db => { db.exec(sql); }),
    // 真实设计规则事务同时写入两层，故意让底层宽度和顶层不同。
    widths(diff = false) {
      board.editDatabase(db => {
        const draft = readTrackWidthRules(db, false, diff);
        const list = diff ? ["Pair"] : ["Base", "Class", "Group", "Net"];
        const rows = list.flatMap((rule, i) => draft.layers.map(layer => ({
          rule, layerId: layer.id, defaultWidth: (diff ? 18 : 20 + i * 10) / 100 + Number(layer.id) / 100,
          minWidth: .1, maxWidth: .6, neck: -1,
          ...(diff ? { minGap: .32, defaultGap: .45, neckGap: -1, charZ: -1 } : {}),
        })));
        applyTrackWidthRules(db, { revision: draft.revision, defaultRule: list[0], rows }, diff);
      });
    },
    set(id: string, fields: Record<string, string>) { apply("nets", { changes: [{ id, fields }] }); },
    add(netId: number, y: number, args: object = {}) {
      return board.edit(b => appendTrackAndVias(b, { netId, points: [[100, y], [110, y]], ...args }));
    },
    slide(track: {pathId: string; segmentId: string}, delta: number, extra: object = {}) {
      return board.edit(b => slideTrack(b, { ...track, delta, ...extra }));
    },
    pair: (first: string, second: string, b = 1) => board.edit(edit =>
      createBoardClearanceResolver(edit).pairGap(1, first, "0", b, second)),
    text: () => board.exportText(),
    // 清空连接缓存后再从导出文本还原，确认路径与子段均已落盘。
    reopen() {
      const text = board.exportText();
      board.close();
      board = open(text);
    },
    rows: (table: string) => board.readDatabase(db => db.prepare("SELECT * FROM " + table).all()),
  };
}

test("新增 Track 逐层继承网络、组、类、默认线宽，全部线段保存重开", t => {
  const f = fixture(t);
  assert.equal(f.add(1, 100).widthMm, .25);
  f.widths();
  assert.equal(f.add(1, 101).widthMm, .2);
  f.apply("netClass", { added: [{ name: "C", members: ["1"], fields: { widthrule: "Class" } }] });
  assert.equal(f.add(1, 102).widthMm, .3);
  f.apply("netGroup", { added: [{ name: "G", members: ["1"], fields: { widthrule: "Group" } }] });
  f.set("1", { widthrule: "-" });
  assert.equal(f.add(1, 103).widthMm, .4);
  f.set("1", { widthrule: "Net" });
  f.reopen();
  const route = f.add(1, 104, { layer: 1, points: [[100,104],[101,105],[104,105]] });
  assert.equal(route.widthMm, .51);
  f.reopen();
  const segments = f.rows("trace_segment").filter(row => route.segmentIds.includes(String(row.id)));
  assert.deepEqual(segments.map(r => r.width_mm), [510000n, 510000n]);
  assert.equal(f.rows("trace_path").find(row => String(row.id) === route.pathId)?.width_mm, 510000n);
  // 合法的人工宽度保留，范围外请求不可留下部分路径。
  assert.equal(f.add(1, 107, { width: .42 }).widthMm, .42);
  const before = f.text();
  for (const width of [.09, .61]) assert.throws(() => f.add(1, 108, { width }), /width violates/);
  assert.equal(f.text(), before);
});

test("网络类、网络组和类间矩阵的间距用于新增及滑动，不能用小间距绕过", t => {
  const f = fixture(t);
  f.sql(`UPDATE constraint_net SET diffnetspace='';
    INSERT INTO designrule_space(object1,object2,layer,rulename,space) VALUES
    (1,1,0,'ClassGap',.4),(1,1,0,'GroupGap',.5),(1,1,0,'MatrixGap',.6),(3,1,0,'MatrixGap',.75)`);
  f.apply("netClass", { added: [{ name: "A", members: ["1"], fields: { diffnetspace: "ClassGap" } },
    { name: "B", members: ["2"] }] });
  assert.equal(f.pair("1","2").gapDbu, 400000);
  f.apply("netGroup", { added: [{ name: "G", members: ["1"], fields: { diffnetspace: "GroupGap" } }] });
  assert.equal(f.pair("1","2").gapDbu, 500000);
  // 类间规则优先于单个网络组，反向存储的 Track/Via 对也应可读。
  const matrix = f.rows("constraint_net_class_class").find(r => r.netclass1 === "A" && r.netclass2 === "B")!;
  f.apply("netClassClass", { changes: [{ id: String(matrix.id), fields: { value: "MatrixGap" } }] });
  assert.equal(f.pair("2","1").gapDbu, 600000);
  assert.equal(f.pair("1","2",3).gapDbu, 750000);
  const track = f.add(1, 100);
  // 两根 0.25 mm 线，要求边缘间距 0.6 mm，刚好等于下限允许通过。
  assert.throws(() => f.add(2, 100.849999), /obstructs track/);
  f.add(2, 100.85);
  const before = f.text();
  assert.throws(() => f.slide(track, .1), /obstructs track/);
  assert.throws(() => f.slide(track, .1, { clearance: 0 }), /obstructs track/);
  assert.throws(() => f.add(2, 101, { points: [[100,102],[103,102],[103,100]] }), /obstructs track/);
  assert.equal(f.text(), before);
  assert.equal(f.slide(track, -.1).segmentIds.length, 3);
});

test("差分对按实际层取宽度，仅对内 Track 优先使用 minGap 和 defaultGap", t => {
  const f = fixture(t);
  f.widths();
  f.widths(true);
  f.set("1", { widthrule: "Net" });
  f.apply("diffPair", { added: [{ name: "D", members: ["1","2"],
    fields: { difftrackwidthrule: "Default", diffnetspace: "RF-0.2" } }] });
  assert.equal(f.add(1, 100).widthMm, .18);
  assert.equal(f.add(2, 100, { layer: 1 }).widthMm, .19);
  assert.equal(f.pair("1","2").gapDbu, 320000);
  assert.equal(f.pair("1","2",3).gapDbu, 200000);
  assert.throws(() => f.add(2, 100.49), /obstructs track/);
  f.add(2, 100.50);
  // 旧板缺少有效对内 Gap 时继续查异网间距。
  f.sql("UPDATE designrule_diff_track_width SET mingap=0");
  assert.equal(f.pair("1","2").gapDbu, 450000);
  f.sql("UPDATE designrule_diff_track_width SET defaultgap=0");
  assert.equal(f.pair("1","2").gapDbu, 200000);
});

test("差分对外部间距按差分规则或工程的差分到电源映射取值", t => {
  const f = fixture(t);
  f.sql(`UPDATE constraint_net SET diffnetspace='',type='Power' WHERE id=3;
    INSERT INTO designrule_space(object1,object2,layer,rulename,space) VALUES (1,1,0,'PairGap',.52),(1,1,0,'PowerGap',.66);
    UPDATE global SET value='PowerGap' WHERE id=21`);
  // 显式差分对覆盖应优先于工程默认的差分对到电源规则。
  const pair = f.apply("diffPair", { added: [{name: "D", members:["1","2"]}] });
  assert.equal(f.pair("1","3").gapDbu, 660000);
  f.apply("diffPair", { changes: [{ id: pair.rows[0].id, fields:{ diffnetspace: "PairGap" } }] });
  assert.equal(f.pair("1","3").gapDbu, 520000);
});

test("异网铜区按实际铜岛和孔检查间距，失效版本不能当作空铜", () => {
  const board = new BoardEdit(sample);
  const pour = { id: "42" };
  const versions = board.table("copper_pour_geometry");
  versions.add({ id: "40", pour_id: "42", geom_role: "BASE", source_rev: "3" });
  const actual = versions.add({ id: "41", pour_id: "42", geom_role: "ACTUAL", source_rev: "3", fill_state: "2" });
  const a = { x: 4000000, y: 5000000 }, b = { x: 6000000, y: 5000000 };
  assert.equal(trackPourClearance(board)(pour, a, b, 1000000), true);
  board.table("copper_pour_region").add({ id: "43", geometry_id: "41" });
  // 外环 10 mm，内孔 6 mm，测试线离孔边至少 2 mm。
  for (const [role, low, high] of [[1,0,10],[2,2,8]]) {
    const pts = [[low,low],[high,low],[high,high],[low,high]].map(([x,y]) => ({ x: x*1e6, y: y*1e6 }));
    if (role === 2) pts.reverse();
    const id = String(43 + role);
    board.table("copper_pour_contour").add({ id, region_id: "43", contour_type: String(role) });
    pts.forEach((a, i) => {
      const b = pts[(i + 1) % pts.length];
      board.table("copper_pour_segment").add({ id: String(role * 100 + i), contour_id: id, seq_no: String(i),
        segment_type: "1", x1: String(a.x), y1: String(a.y), x2: String(b.x), y2: String(b.y) });
    });
  }
  const clear = trackPourClearance(board);
  assert.equal(clear(pour, a, b, 1000000), true);
  assert.equal(clear(pour, a, b, 2000001), false);
  assert.equal(clear(pour, { x: -1e6, y: 5e6 }, b, 100000), false);
  actual.source_rev = "2";
  assert.equal(trackPourClearance(board)(pour, a, b, 1000000), false);
});

test("HTTP Track 省略宽度继承网络设置，滑动失败后保存重开仍是原路径", async t => {
  // 仅在隔离的样板副本上调用正式 HTTP 接口，测试结束关闭工程连接。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lite-track-rules-"));
  const file = path.join(dir, "track.hqpcbx");
  const f = fixture(t);
  f.widths();
  f.set("1", { widthrule: "Net" });
  fs.writeFileSync(file, f.text());
  const sessions = new SessionHub({ mode: "multi" });
  const lite = new LiteServer({ assets: path.join(__dirname, "../pcbview"),
    plugins: path.join(__dirname, "../plugins"), sessions });
  const server = http.createServer((req, res) => lite.dispatch(req, res).catch(error => {
    res.writeHead(500); res.end(String(error));
  }));
  t.after(() => {
    server.close();
    for (const session of sessions.list()) sessions.close(session.id);
    closeOpenedProject(file);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const sid = sessions.create(file).id;
  const post = (url: string, data: object) => fetch(base + url, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
  });
  const add = (net: string, y: number) => post("/api/pcb/track", { session: sid, net, x1:100, x2:110, y1:y, y2:y });
  const first = await add("GND", 100);
  const result = await first.json();
  assert.equal(first.status, 201, JSON.stringify(result));
  assert.equal(result.track.widthMm, .5);
  assert.equal((await add("SIG", 100.45)).status, 409);
  assert.equal((await add("SIG", 100.65)).status, 201);
  const { pathId, segmentId } = result.track;
  assert.equal((await post("/api/pcb/track/slide?session=" + sid, { pathId, segmentId, delta: .2 })).status, 409);
  assert.equal((await post("/api/session/" + sid + "/save", {})).status, 200);
  sessions.close(sid);
  closeOpenedProject(file);
  // 直接读磁盘文件，避免误用 HTTP 会话尚未落盘的状态。
  const saved = new BoardEdit(fs.readFileSync(file, "utf8"));
  const row = saved.rows("trace_path").find(r => r.id === pathId)!;
  assert.equal(row.width_mm, "500000");
  assert.equal(row.segment_count, "1");
  assert.equal(saved.rows("trace_segment").find(r => r.id === segmentId)?.y1_mm, "100000000");
});
