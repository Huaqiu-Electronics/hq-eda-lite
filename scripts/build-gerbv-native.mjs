#!/usr/bin/env node
/**
 * 校验 npm 包 @huaqiu/js-gerbv 可加载。
 * ≥0.2 为 pure-js；旧版可用 GERBV_FORCE_BUILD=1 在包目录 cmake。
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

  // smoke：直接 require 包入口
  const gerbv = require(PKG);
  if (gerbv.backend !== "pure-js") {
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
  }
  const img = gerbv.createImage();
  img.addLine(0, 0, 0.5, 0, 0.01);
  if (typeof img.createPolygon === "function") {
    const poly = img.createPolygon(0, 0);
    poly.addPolygonLine(0.2, 0).addPolygonLine(0.2, 0.15);
    poly.addCircleHole(0.08, 0.06, 0.04);
    poly.endArea();
  }
  if (typeof img.createPolyline === "function") {
    const pl = img.createPolyline(0, 0.3, 0.01);
    pl.addPolylineLine(0.3, 0.3);
    pl.endPolyline();
  }
  const buf = img.exportRs274x();
  if (!buf || buf.length < 32) {
    console.error("smoke failed: export too small");
    process.exit(1);
  }
  console.log(
    "smoke ok",
    "backend=",
    gerbv.backend,
    "img.createPolygon=",
    typeof img.createPolygon === "function",
    "path=",
    gerbv.__addonPath || pre,
    "bytes=",
    buf.length
  );
}

main();
