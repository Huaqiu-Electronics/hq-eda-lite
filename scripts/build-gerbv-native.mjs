#!/usr/bin/env node
/**
 * 在 node_modules/js-gerbv 内执行原生构建 + smoke。
 * 依赖：npm install 已装上 js-gerbv（github:Huaqiu-Electronics/js-gerbv）。
 */
import { createRequire } from "module";
import { spawnSync } from "child_process";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LITE_ROOT = path.resolve(__dirname, "..");
const require = createRequire(path.join(LITE_ROOT, "package.json"));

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
    return path.dirname(require.resolve("js-gerbv/package.json"));
  } catch {
    const fallback = path.join(LITE_ROOT, "node_modules", "js-gerbv");
    if (fs.existsSync(path.join(fallback, "package.json"))) return fallback;
    console.error(
      "error: js-gerbv not installed. Run: npm install  " +
        "(dependency github:Huaqiu-Electronics/js-gerbv)"
    );
    process.exit(1);
  }
}

function main() {
  const root = resolvePkgRoot();
  if (!fs.existsSync(path.join(root, "node_modules", "node-addon-api"))) {
    run("npm", ["install", "--no-fund", "--no-audit"], root);
  }
  run("npm", ["run", "build"], root);
  run("npm", ["run", "smoke"], root);
}

main();
