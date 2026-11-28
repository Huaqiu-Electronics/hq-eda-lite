#!/usr/bin/env node
/**
 * 将 build 产物打进 prebuilds/<platform>-<arch>/，供 CI 上传与本机安装。
 * Windows 另拷贝 glib 等运行时 DLL（若存在）。
 */
"use strict";

const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const platform = process.platform;
const arch = process.arch;
const key = platform + "-" + arch;
const outDir = path.join(root, "prebuilds", key);

const addonCandidates = [
  path.join(root, "build", "gerbv_node.node"),
  path.join(root, "build", "Release", "gerbv_node.node"),
  path.join(root, "build", "Debug", "gerbv_node.node"),
];

function findAddon() {
  for (const p of addonCandidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function copyFile(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  console.log("  +", path.relative(root, dst));
}

function copyWinRuntimeDlls() {
  const dllNames = [
    "glib-2.0-0.dll",
    "gobject-2.0-0.dll",
    "gio-2.0-0.dll",
    "gmodule-2.0-0.dll",
    "intl-8.dll",
    "pcre2-8.dll",
    "iconv-2.dll",
    "ffi-8.dll",
    "zlib1.dll",
  ];
  const searchDirs = [];
  if (process.env.VCPKG_ROOT) {
    searchDirs.push(
      path.join(process.env.VCPKG_ROOT, "installed", "x64-windows", "bin"),
      path.join(process.env.VCPKG_ROOT, "installed", "x86-windows", "bin")
    );
  }
  if (process.env.GERBV_RUNTIME_DIR) {
    searchDirs.push(process.env.GERBV_RUNTIME_DIR);
  }
  searchDirs.push(path.join(root, "build"));

  for (const name of dllNames) {
    let found = null;
    for (const dir of searchDirs) {
      const p = path.join(dir, name);
      if (fs.existsSync(p)) {
        found = p;
        break;
      }
    }
    if (found) copyFile(found, path.join(outDir, name));
  }
}

function main() {
  const addon = findAddon();
  if (!addon) {
    console.error("error: gerbv_node.node not found under build/");
    process.exit(1);
  }
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  copyFile(addon, path.join(outDir, "gerbv_node.node"));
  if (platform === "win32") copyWinRuntimeDlls();

  const meta = {
    platform,
    arch,
    key,
    node: process.version,
    modules: process.versions.modules,
    napi: process.versions.napi || null,
    packedAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(outDir, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
  console.log("packed prebuilds/" + key);
}

main();
