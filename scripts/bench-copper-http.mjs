#!/usr/bin/env node
/**
 * 同一构建、同一进程对照批处理与 HTTP 全部重铺。先 npm run build，再执行
 * node scripts/bench-copper-http.mjs board.hqpcbx [轮数] [构建目录]
 * 开发模式对照：node --import tsx scripts/bench-copper-http.mjs board.hqpcbx 1 tsx
 * 仅在独立基准进程装入计时器，不修改产品接口。每次使用独立临时副本。
 */
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const [file, count = "1", build = "dist"] = process.argv.slice(2);
if (!file || !/\.hqpcbx$/i.test(file) || !Number.isSafeInteger(+count) || +count < 1)
  throw Error("需要 .hqpcbx 工程路径和正整数轮数");
const load = createRequire(path.resolve(build === "tsx" ? "." : build, "index.js"));
const { CopperBatch } = load("./src/service/copper/batch");
const layers = load("./src/service/copper/layerParallel");
const { BoardDocuments } = load("./src/session/boardDocuments");
const { SqliteBoard } = load("./src/board/sqliteBoard");
const { ClipperRuntime } = load("./src/geometry/clipperRuntime");
const { openHqpcbxFile } = load("./orm/openHqpcbxProject");
let computed, reference;
let marks = {}, removeMs = 0, readMs = 0;
const source = load("./src/service/copper/source").CopperSource.prototype;
const read = source.read;
source.read = function (...args) {
  if (!marks.publish || marks.publishEnd || args[2] !== "ACTUAL") return read.apply(this, args);
  const t = performance.now();
  try { return read.apply(this, args); } finally { readMs += performance.now() - t; }
};
// 同一时刻只有一条基准请求。按阶段起止时刻切分，不相加嵌套函数的总时间。
function trace(target, method, name) {
  const fn = target[method];
  if (typeof fn !== "function") throw Error("计时入口不存在 " + method);
  target[method] = function (...args) {
    marks[name] = performance.now();
    if (name === "publish") {
      computed = args[2];
      const db = args[0];
      const query = "EXPLAIN QUERY PLAN SELECT * FROM copper_pour_segment WHERE contour_id=? ORDER BY seq_no,id";
      console.log(JSON.stringify({ segmentLookup: db.prepare(query).all("1").map(r => r.detail) }));
    }
    const done = () => { marks[name + "End"] = performance.now(); };
    const result = fn.apply(this, args);
    if (result instanceof Promise) return result.finally(done);
    done();
    return result;
  };
}
// tsx 的模块导出是只读 getter。围绕会话计算回调计时，包含计算后的文件哈希检查。
const edit = BoardDocuments.prototype.computeEdit;
BoardDocuments.prototype.computeEdit = function (file, prepare, compute, publish) {
  return edit.call(this, file, prepare, async input => {
    marks.workers = performance.now();
    const result = await compute(input);
    marks.workersEnd = performance.now();
    return result;
  }, publish);
};
const store = load("./src/service/copper/store").CopperStore.prototype;
const remove = store.remove;
store.remove = function (...args) {
  const t = performance.now();
  try { return remove.apply(this, args); } finally { removeMs += performance.now() - t; }
};
trace(CopperBatch.prototype, "list", "list");
trace(CopperBatch.prototype, "prepare", "prepare");
trace(CopperBatch.prototype, "publish", "publish");
trace(BoardDocuments.prototype, "computeEdit", "edit");
trace(SqliteBoard.prototype, "computeDatabase", "transaction");
const { LiteServer } = load("./src/http/server");
trace(LiteServer.prototype, "capturePatchBaseline", "baseline");
trace(LiteServer.prototype, "publishBoardDelta", "notify");
trace(LiteServer.prototype, "handleCopperRepour", "handler");
const app = load("./src/app");

function report(mode, rows) {
  const end = performance.now();
  if (!rows.length || rows.some(r => !r.report.ok)) throw Error("铺铜未全部成功");
  // 在计时结束后逐区核对完整有序几何；发布器另行校验数据库读回点列。
  const hash = createHash("sha256");
  for (const row of rows) hash.update(JSON.stringify([row.pourId, computed.get(row.pourId).curves]));
  const digest = hash.digest("hex");
  computed = undefined;
  reference ??= digest;
  if (reference !== digest) throw Error("批处理与 HTTP 铜形不一致");
  const ms = {};
  let last = marks.start;
  for (const [key, time] of Object.entries({ ...marks, end })) {
    if (time < last) throw Error("阶段时间倒序 " + key);
    ms[key] = +(time - last).toFixed(2);
    last = time;
  }
  // 每个键表示到达该标记前的时间；End 后缀为对应方法结束点。
  const slow = rows.reduce((a,b) => a.report.elapsed_ms > b.report.elapsed_ms ? a : b);
  console.log(JSON.stringify({ mode, digest, readbackMs: Math.round(readMs), removeMs: Math.round(removeMs), totalMs: Math.round(end - marks.start), zones: rows.length,
    slowId: slow.pourId, slowMs: Math.round(slow.report.elapsed_ms), intervalsMs: ms }));
}

async function direct(board) {
  const db = openHqpcbxFile(board).database;
  try {
    const batch = new CopperBatch();
    readMs = removeMs = 0; marks = { start: performance.now() };
    const p = batch.prepare(db, batch.list(db).map(x => x.id));
    marks.workers = performance.now();
    const result = await layers.computeCopperLayers(p.sources, p.completed);
    marks.workersEnd = performance.now();
    report("direct", batch.publish(db, p.sources, result));
  } finally { db.close(); }
}

async function http(base, board) {
  async function request(route, data) {
    const res = await fetch(base + route, data ? { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify(data) } : { method: "DELETE" });
    const value = await res.json();
    if (!res.ok || !value.ok) throw Error(JSON.stringify(value).slice(0, 300));
    return value;
  }
  const { session } = await request("/api/pcb/open", { path: board });
  try {
    readMs = removeMs = 0; marks = { start: performance.now() };
    const result = await request("/api/pcb/copper/repour?session=" + session.id, { scope: "all" });
    report("http", result.results);
  } finally { await request("/api/session/" + session.id); }
}

await ClipperRuntime.load();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lite-copper-bench-"));
try {
  const server = await app.start({ listen: "127.0.0.1:0", assets: path.resolve("web"),
    portFile: path.join(tmp, "port.json"), sessionMode: "multi", mode: "process" });
  for (let i = 0; i < +count; i++) {
    // 交替先后顺序，避免固定让某种模式承担冷启动。
    for (const mode of i % 2 ? ["http", "direct"] : ["direct", "http"]) {
      const board = path.join(tmp, mode + i + ".hqpcbx");
      fs.copyFileSync(file, board);
      if (mode === "direct") await direct(board);
      else await http(server.url, board);
    }
  }
} finally {
  await app.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
}
