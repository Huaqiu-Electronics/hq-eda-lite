#!/usr/bin/env node
/**
 * 校验 npm 包 @huaqiu/js-gerbv 可加载（默认用发布的 prebuild）。
 * 设 GERBV_FORCE_BUILD=1 时才在包目录内重新 cmake 编译。
 */
import { createRequire } from "module";
import { spawnSync } from "child_process";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LITE_ROOT = path.resolve(__dirname, "..");
const require = createRequire(path.join(LITE_ROOT, "package.json"));
const PKG = "@huaqiu/js-gerbv";

function run(cmd, args, cwd) {
  console.log("+", cmd, args.join(" "), "(cwd=" + cwd + ")");
  const r = spawnSync(cmd, args, {
    stdio: "inherit",
    cwd,
    env: process.env,
    shell: process.platform === "win32",
  });
  if (r.status !== 0) process.exit(r.status == null ? 1 : r.status);
}

function resolvePkgRoot() {
  try {
    return path.dirname(require.resolve(PKG + "/package.json"));
  } catch {
    console.error("error: " + PKG + " not installed. Run: npm install");
    process.exit(1);
  }
}

function main() {
  const root = resolvePkgRoot();
  const key = process.platform + "-" + process.arch;
  const pre = path.join(root, "prebuilds", key, "gerbv_node.node");
  console.log(PKG + " ->", root);

  if (process.env.GERBV_FORCE_BUILD === "1") {
    if (!fs.existsSync(path.join(root, "node_modules", "node-addon-api"))) {
      run("npm", ["install", "--no-fund", "--no-audit"], root);
    }
    run("npm", ["run", "build"], root);
  } else if (!fs.existsSync(pre)) {
    console.warn(
      "warn: no prebuild for " +
        key +
        " in published package; set GERBV_FORCE_BUILD=1 to compile locally"
    );
  }

  // smoke：直接 require 包入口
  const gerbv = require(PKG);
  const img = gerbv.createImage();
  gerbv.addLine(img, 0, 0, 0.5, 0, 0.01);
  const buf = gerbv.exportRs274x(img);
  if (!buf || buf.length < 32) {
    console.error("smoke failed: export too small");
    process.exit(1);
  }
  console.log(
    "smoke ok",
    "backend=",
    gerbv.backend,
    "path=",
    gerbv.__addonPath || pre,
    "bytes=",
    buf.length
  );
}

main();
