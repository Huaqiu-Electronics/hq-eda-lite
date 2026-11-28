#!/usr/bin/env node
/**
 * 跨平台入口：拉 efa/gerbv → npm install → cmake build → pack prebuild → smoke。
 * lite/package.json 的 build:native 调用本脚本（Windows 无需 bash）。
 */
import { spawnSync } from "child_process";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LITE_ROOT = path.resolve(__dirname, "..");
const GERBV_SRC = path.join(LITE_ROOT, "native", "gerbv");
const ADDON = path.join(LITE_ROOT, "native", "gerbv-node");

function run(cmd, args, opts = {}) {
  console.log("+", cmd, args.join(" "));
  const r = spawnSync(cmd, args, {
    stdio: "inherit",
    cwd: opts.cwd || LITE_ROOT,
    env: process.env,
    shell: process.platform === "win32",
  });
  if (r.status !== 0) process.exit(r.status == null ? 1 : r.status);
}

function ensureGerbv() {
  const header = path.join(GERBV_SRC, "src", "gerbv.h");
  if (fs.existsSync(header)) return;
  console.log("[gerbv] cloning https://github.com/efa/gerbv …");
  fs.mkdirSync(path.dirname(GERBV_SRC), { recursive: true });
  run("git", ["clone", "--depth", "1", "https://github.com/efa/gerbv.git", GERBV_SRC]);
}

function main() {
  ensureGerbv();
  if (!fs.existsSync(path.join(ADDON, "node_modules", "node-addon-api"))) {
    run("npm", ["install", "--no-fund", "--no-audit"], { cwd: ADDON });
  }
  run("npm", ["run", "build"], { cwd: ADDON });
  // 冒烟：失败不阻断 pack（CI 另有 smoke step），本机给出明确信号
  const smoke = spawnSync("npm", ["run", "smoke"], {
    stdio: "inherit",
    cwd: ADDON,
    shell: process.platform === "win32",
    env: process.env,
  });
  if (smoke.status !== 0) {
    console.warn("warn: gerbv-node smoke failed (status " + smoke.status + ")");
    process.exit(smoke.status == null ? 1 : smoke.status);
  }
}

main();
