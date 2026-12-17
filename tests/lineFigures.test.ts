import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { closeOpenedProject } from "../orm/openHqpcbxProject";
import { BoardEdit } from "../src/board/boardEdit";
import { appendLineFigure, updateLineFigureWidth } from "../src/board/lineFigures";
import { LiteServer } from "../src/http/server";
import { boardObjectPaths } from "../src/http/boardObjectApi";
import { SessionHub } from "../src/session/hub";

const sample = fs.readFileSync(path.join(__dirname, "../samples/04_all_basics.hqpcbx"), "utf8");
const points = [[-1, 0], [2, 0], [2, -3]];

test("Line 默认 0.2 mm，奇数 DBU 的笔画两侧向外取整，往返改宽不累计误差", () => {
  const board = new BoardEdit(sample);
  const line = appendLineFigure(board, 1, points);
  assert.equal(line.widthMm, .2);
  const row = board.rows("line_figure")[0];
  const original = { ...row };
  const updated = updateLineFigureWidth(board, line.id, .2000008);
  assert.equal(updated.widthMm, .200001);
  assert.deepEqual([row.origin_x_mm, row.origin_y_mm, row.width_mm, row.height_mm, row.line_width_mm],
    ["-1100001", "-3100001", "3200002", "3200002", "200001"]);
  updateLineFigureWidth(board, line.id, .2);
  assert.deepEqual(row, original);
  // 创建闭合线和后续修改使用相同的包围盒计算路径。
  appendLineFigure(board, 1, [...points, points[0]], .000001);
  assert.equal(board.rows("line_figure")[1].is_closed, "1");
  assert.equal(board.rows("line_figure")[1].width_mm, "3000002");
});

test("Line 改宽保留原生圆弧和段 ID，按顺逆时针选取实际经过的极值", () => {
  const board = new BoardEdit(sample);
  const { id } = appendLineFigure(board, 1, [[-3, 4], [3, 4]]);
  const arc = board.rows("line_figure_segment")[0];
  Object.assign(arc, { segment_type: "2", radius_mm: "5000000", clockwise: "1" });
  const original = { ...arc };
  const row = board.rows("line_figure")[0];
  updateLineFigureWidth(board, id, .4);
  assert.deepEqual(arc, original);
  // 短弧经过上方极值，长弧经过其余三个极值。
  assert.deepEqual([row.origin_x_mm, row.origin_y_mm, row.width_mm, row.height_mm],
    ["-3200000", "3800000", "6400000", "1400000"]);
  arc.clockwise = "0";
  updateLineFigureWidth(board, id, .6);
  assert.deepEqual([row.origin_x_mm, row.origin_y_mm, row.width_mm, row.height_mm],
    ["-5300000", "-5300000", "10600000", "9600000"]);
  arc.radius_mm = "1";
  assert.throws(() => updateLineFigureWidth(board, id, .4), /invalid line segment/);
  assert.equal(row.line_width_mm, "600000");
});

test("Line 拒绝非法线宽、只读工程、锁定或非板级图形，校验失败不改动原记录", () => {
  const board = new BoardEdit(sample);
  const { id } = appendLineFigure(board, 1, points);
  const before = board.serialize();
  for (const bad of [0, -1, NaN, Infinity, Number.MAX_VALUE, .0000004, "0.3", null]) {
    assert.throws(() => appendLineFigure(board, 1, points, bad), /width/);
    assert.throws(() => updateLineFigureWidth(board, id, bad), /width/);
  }
  assert.throws(() => updateLineFigureWidth(board, id, undefined), /width/);
  assert.throws(() => updateLineFigureWidth(board, Number(id), .3), /decimal string/);
  assert.throws(() => updateLineFigureWidth(board, "1", .3), /not found/);
  assert.equal(board.serialize(), before);
  const row = board.rows("line_figure")[0];
  row.is_locked = "1";
  assert.throws(() => updateLineFigureWidth(board, id, .3), /locked/);
  row.is_locked = "0";
  const nodes = board.table("object_node");
  const node = nodes.lookup("object_id", id)[0];
  node.parent_node_id = "9";
  assert.throws(() => updateLineFigureWidth(board, id, .3), /board-level/);
  nodes.remove(node);
  assert.throws(() => updateLineFigureWidth(board, id, .3), /board-level/);
  board.table("global").add({ key: "DesignReadOnly", value: "1" });
  assert.throws(() => appendLineFigure(board, 1, points), /DesignReadOnly/);
  assert.throws(() => updateLineFigureWidth(board, id, .3), /DesignReadOnly/);
  assert.equal(row.line_width_mm, "200000");
});

test("Line 打包的 OpenAPI 和运行时接口一致", () => {
  const spec = JSON.parse(fs.readFileSync(path.join(__dirname, "../openapi.json"), "utf8"));
  assert.deepEqual(spec.paths["/api/pcb/line"], boardObjectPaths["/api/pcb/line"]);
});

test("HTTP Line 改宽刷新空间索引和场景，支持撤销、重做、保存与重开", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lite-lines-"));
  const file = path.join(dir, "line.hqpcbx");
  fs.writeFileSync(file, sample);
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
  let sid = sessions.create(file).id;
  const line = async (method: string, status: number, body?: object, query = "") => {
    const response = await fetch(base + "/api/pcb/line?session=" + sid + query,
      { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  };
  const command = async (name: string) => {
    const response = await fetch(base + "/api/session/" + sid + "/" + name, { method: "POST" });
    assert.equal(response.status, 200, await response.text());
  };
  const { id } = (await line("POST", 201, { layerId: 1, points, width: .12 })).line;
  assert.ok(BigInt(id) > BigInt(Number.MAX_SAFE_INTEGER));
  const read = async () => (await line("GET", 200, undefined, "&id=" + id)).lines[0];
  // 连续请求正式场景，保证改宽后不会读到上一版缓存。
  const sceneWidth = async () => {
    const response = await fetch(base + "/api/pcb/scene?session=" + sid);
    assert.equal(response.status, 200);
    const paths = (await response.text()).trim().split("\n").flatMap(text => {
      const chunk = JSON.parse(text);
      return chunk.part === "paths" ? chunk.paths : [];
    });
    return paths.find(p => p.x1 === -1 && p.x2 === 2 && p.y1 === 0 && p.y2 === 0)?.width;
  };
  assert.equal((await read()).widthMm, .12);
  assert.equal(await sceneWidth(), .12);
  const draft = () => sessions.documents.get(file)!.database;
  // 此点只在加宽后的包围盒内，能发现 SQL 更新但 RTree 未刷新的情况。
  const hit = () => draft().spatial.queryBox(0, 150000, 0, 150000).has(id);
  assert.equal(hit(), false);
  const segments = draft().readBoard().rows("line_figure_segment");
  await line("PATCH", 200, { id, width: .400001 });
  assert.equal(hit(), true);
  assert.equal(await sceneWidth(), .400001);
  await line("PATCH", 400, { id, width: 0 });
  await line("PATCH", 404, { id: "1", width: .2 });
  // 失败请求不产生历史项，单次撤销恢复第一次创建的宽度。
  await command("undo");
  assert.equal((await read()).widthMm, .12);
  assert.equal(hit(), false);
  await command("redo");
  assert.equal((await read()).widthMm, .400001);
  await command("save");
  sessions.close(sid);
  closeOpenedProject(file);
  const saved = new BoardEdit(fs.readFileSync(file, "utf8"));
  assert.deepEqual(saved.rows("line_figure_segment"), segments);
  sid = sessions.create(file).id;
  assert.equal(await sceneWidth(), .400001);
  assert.deepEqual(await read(), { id, layerId: 1, locked: false, widthMm: .400001,
    boundsMm: { x: -1.200001, y: -3.200001, width: 3.400002, height: 3.400002 } });
});
