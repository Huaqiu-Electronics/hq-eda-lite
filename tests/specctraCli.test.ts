import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BoardEdit } from "../src/board/boardEdit";
import { exportDsn } from "../src/export/dsn";

const sample = path.resolve(__dirname, "../samples/04_all_basics.hqpcbx");

function cli(...args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", path.resolve(__dirname, "../bin/hqpcb-lite-cli.ts"),
    ...args, "--json"], { encoding: "utf8" });
}

test("同名位号按实例分配 DSN 名称，保留真实位号并分别引用各引脚", () => {
  const board = new BoardEdit(fs.readFileSync(sample, "utf8"));
  const [a, b, c] = board.rows("component_instance");
  // 包含连字符的位号需单独加引号，否则 FreeRouting 会误读引脚号。
  a.refdes = b.refdes = "U-A";
  c.refdes = "U-A_2";
  const dsn = exportDsn(board);
  assert.ok(dsn.includes('(net SIG (pins "U-A"-2 "U-A_3"-1))'));
  assert.ok(dsn.includes('(net GND (pins "U-A_3"-2 "U-A_2"-2))'));
  assert.equal(b.refdes, "U-A");
});

test("CLI 离线 DSN 导出、SES 回导和覆盖保护", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lite-cli-specctra-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dsn = path.join(dir, "样例.dsn"), ses = path.join(dir, "样例.ses");
  const output = path.join(dir, "routed.hqpcbx");
  const original = fs.readFileSync(sample, "utf8");
  const exported = cli("export-dsn", sample, dsn);
  assert.equal(exported.status, 0, exported.stderr);
  assert.equal(JSON.parse(exported.stdout).bytes, fs.statSync(dsn).size);
  assert.equal(fs.readFileSync(dsn, "utf8"), exportDsn(new BoardEdit(original)));
  assert.notEqual(cli("hqpcbx-dsn", sample, dsn).status, 0);

  fs.writeFileSync(ses, "(session b (routes (network_out (net GND (wire (path F.Cu 2200 0 0 10000 0)) (via Via 10000 0)))))");
  const imported = cli("import-ses", "--in", sample, "--ses", ses, "--out", output);
  assert.equal(imported.status, 0, imported.stderr);
  const result = JSON.parse(imported.stdout);
  assert.deepEqual([result.wireCount, result.segmentCount, result.viaCount, result.unboundNets], [1, 1, 1, []]);
  const saved = fs.readFileSync(output, "utf8");
  const board = new BoardEdit(saved);
  assert.equal(board.rows("trace_path").at(-1)?.width_mm, "220000");
  assert.equal(board.rows("via").at(-1)?.x_mm, "1000000");
  // 即使允许覆盖，坏文件也不能损坏已发布的工程。
  fs.writeFileSync(ses, "(session incomplete");
  assert.notEqual(cli("ses-hqpcbx", ses, output, "--hqpcbx", sample, "-f").status, 0);
  assert.equal(fs.readFileSync(output, "utf8"), saved);
  assert.equal(fs.readFileSync(sample, "utf8"), original);
});
