/**
 * 加载当前平台的 gerbv_node 原生插件。
 * 优先 prebuilds/<platform>-<arch>/，其次 build/。
 */
"use strict";

const fs = require("fs");
const path = require("path");

function platformKey() {
  const p = process.platform;
  const a = process.arch;
  return p + "-" + a;
}

function candidates() {
  const key = platformKey();
  const root = __dirname;
  return [
    path.join(root, "prebuilds", key, "gerbv_node.node"),
    path.join(root, "build", "gerbv_node.node"),
    path.join(root, "build", "Release", "gerbv_node.node"),
    path.join(root, "build", "Debug", "gerbv_node.node"),
  ];
}

function resolveAddon() {
  for (const p of candidates()) {
    if (fs.existsSync(p)) return p;
  }
  const key = platformKey();
  throw new Error(
    "gerbv_node.node not found for " +
      key +
      ".\nTried:\n  - " +
      candidates().join("\n  - ") +
      "\nBuild: npm run build:native (from lite/) or see .github/workflows/lite-gerbv-node.yml"
  );
}

const addonPath = resolveAddon();
module.exports = require(addonPath);
module.exports.__addonPath = addonPath;
module.exports.__platformKey = platformKey();
