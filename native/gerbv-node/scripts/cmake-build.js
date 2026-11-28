#!/usr/bin/env node
/**
 * 跨平台 CMake 配置并编译 gerbv_node。
 * 环境变量：
 *   CMAKE_BUILD_TYPE / GERBV_BUILD_TYPE  — Debug|Release（默认 Release）
 *   CMAKE_PREFIX_PATH / VCPKG_ROOT       — Windows 找 glib
 *   NODE_INC                            — 覆盖 node 头路径
 */
"use strict";

const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");

const root = path.resolve(__dirname, "..");
const buildDir = path.join(root, "build");
const buildType =
  process.env.GERBV_BUILD_TYPE || process.env.CMAKE_BUILD_TYPE || "Release";

function run(cmd, args, opts = {}) {
  console.log("+", cmd, args.join(" "));
  const r = spawnSync(cmd, args, {
    stdio: "inherit",
    shell: process.platform === "win32",
    env: process.env,
    ...opts,
  });
  if (r.status !== 0) {
    process.exit(r.status == null ? 1 : r.status);
  }
}

function which(bin) {
  const r = spawnSync(
    process.platform === "win32" ? "where" : "which",
    [bin],
    { encoding: "utf8", shell: process.platform === "win32" }
  );
  return r.status === 0 ? String(r.stdout).split(/\r?\n/)[0].trim() : "";
}

function nodeInc() {
  if (process.env.NODE_INC) return process.env.NODE_INC;
  try {
    return require("path").dirname(process.execPath) === process.execPath
      ? ""
      : require("child_process")
          .execSync('node -p "require(\'path\').dirname(process.execPath)"', {
            encoding: "utf8",
          })
          .trim();
  } catch (_) {
    return "";
  }
}

function resolveNodeInc() {
  if (process.env.NODE_INC) return process.env.NODE_INC;
  // Prefer headers next to the running node binary (official installers).
  const candidates = [
    path.join(path.dirname(process.execPath), "include", "node"),
    path.join(path.dirname(process.execPath), "..", "include", "node"),
  ];
  // Homebrew node@20 etc.
  if (process.platform === "darwin") {
    candidates.push("/opt/homebrew/include/node");
    candidates.push("/usr/local/include/node");
  }
  if (process.platform === "linux") {
    candidates.push("/usr/include/node");
  }
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, "node.h")) || fs.existsSync(path.join(c, "node_api.h"))) {
      return c;
    }
  }
  // Fallback: node -e print of process.config
  try {
    const out = require("child_process")
      .execSync(
        'node -e "const p=require(\'path\');const d=p.join(p.dirname(process.execPath),\'include\',\'node\');console.log(d)"',
        { encoding: "utf8" }
      )
      .trim();
    if (out) return out;
  } catch (_) {}
  return "";
}

function cmakeGeneratorArgs() {
  if (process.platform !== "win32") return [];
  // Prefer Ninja if present; else VS 2022.
  if (which("ninja")) {
    return ["-G", "Ninja"];
  }
  return ["-G", "Visual Studio 17 2022", "-A", "x64"];
}

function cmakePrefixArgs() {
  const args = [];
  const prefixes = [];
  if (process.env.CMAKE_PREFIX_PATH) {
    prefixes.push(process.env.CMAKE_PREFIX_PATH);
  }
  if (process.env.VCPKG_ROOT) {
    const triplet = process.env.VCPKG_DEFAULT_TRIPLET || "x64-windows";
    const installed = path.join(process.env.VCPKG_ROOT, "installed", triplet);
    prefixes.push(installed);
    args.push(
      "-DCMAKE_TOOLCHAIN_FILE=" +
        path.join(process.env.VCPKG_ROOT, "scripts", "buildsystems", "vcpkg.cmake")
    );
    // 让 PkgConfig 能找到 vcpkg 的 glib .pc
    const pc = path.join(installed, "lib", "pkgconfig");
    if (fs.existsSync(pc)) {
      const prev = process.env.PKG_CONFIG_PATH || "";
      process.env.PKG_CONFIG_PATH = prev ? pc + path.delimiter + prev : pc;
    }
    const pkgconfBin = path.join(installed, "tools", "pkgconf");
    if (fs.existsSync(pkgconfBin)) {
      process.env.PATH = pkgconfBin + path.delimiter + (process.env.PATH || "");
    }
  }
  if (prefixes.length) {
    args.push("-DCMAKE_PREFIX_PATH=" + prefixes.join(";"));
  }
  return args;
}

function main() {
  const cmake = which("cmake");
  if (!cmake) {
    console.error("error: cmake not found in PATH");
    process.exit(1);
  }
  fs.mkdirSync(buildDir, { recursive: true });

  const nodeIncPath = resolveNodeInc();
  const configure = [
    "-S",
    root,
    "-B",
    buildDir,
    "-DCMAKE_BUILD_TYPE=" + buildType,
    ...cmakeGeneratorArgs(),
    ...cmakePrefixArgs(),
  ];
  if (nodeIncPath) {
    configure.push("-DCMAKE_JS_INC=" + nodeIncPath);
  }

  run(cmake, configure);

  const buildArgs = ["--build", buildDir, "--config", buildType];
  // Parallel
  const jobs = Math.max(2, (os.cpus() || []).length || 2);
  if (process.platform === "win32") {
    buildArgs.push("--parallel", String(jobs));
  } else {
    buildArgs.push("--parallel", String(jobs));
  }
  run(cmake, buildArgs);

  // Normalize: ensure build/gerbv_node.node exists (VS puts it under Release/)
  const flat = path.join(buildDir, "gerbv_node.node");
  if (!fs.existsSync(flat)) {
    for (const sub of ["Release", "Debug", "RelWithDebInfo"]) {
      const p = path.join(buildDir, sub, "gerbv_node.node");
      if (fs.existsSync(p)) {
        fs.copyFileSync(p, flat);
        console.log("normalized", p, "->", flat);
        break;
      }
    }
  }
  if (!fs.existsSync(flat)) {
    console.error("error: gerbv_node.node missing after build");
    process.exit(1);
  }
  console.log("built", flat);
}

main();
