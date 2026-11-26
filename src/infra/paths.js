/**
 * 解析 pcbcloud_view / lite/plugins / pcbview-extract / 仓库根。
 */
"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");

/** @returns {string} lite/ 根目录。 */
function liteRoot() {
  // lite/src/infra → 上两级到 lite/
  return path.resolve(__dirname, "..", "..");
}

/** @returns {string} 仓库根（lite/ 的上一级）。 */
function repoRoot() {
  return path.resolve(liteRoot(), "..");
}

/**
 * @param {string} dir
 * @returns {boolean}
 */
function isAssetsDir(dir) {
  try {
    if (!fs.statSync(dir).isDirectory()) return false;
    return (
      fs.existsSync(path.join(dir, "index.html")) &&
      fs.existsSync(path.join(dir, "boot.js"))
    );
  } catch (_) {
    return false;
  }
}

/**
 * @param {string} [flagDir]
 * @returns {string}
 */
function resolveAssetsDir(flagDir) {
  const explicit = String(flagDir || "").trim() || String(process.env.PCB_WEB_ASSETS || "").trim();
  if (explicit) {
    const abs = path.resolve(explicit);
    if (!isAssetsDir(abs)) {
      throw new Error("not a pcbcloud_view dir: " + abs + " (need index.html + boot.js)");
    }
    return abs;
  }
  const candidates = [
    path.join(repoRoot(), "Plugins", "Buildins", "Common", "AiAgentBase", "preview", "pcbcloud_view"),
    path.join(path.dirname(process.execPath), "pcbcloud_view"),
  ];
  for (const c of candidates) {
    const abs = path.resolve(c);
    if (isAssetsDir(abs)) return abs;
  }
  throw new Error("pcbcloud_view assets not found (set --assets or PCB_WEB_ASSETS)");
}

/**
 * @param {string} dir
 * @returns {boolean}
 */
function isPluginsRoot(dir) {
  try {
    if (!fs.statSync(dir).isDirectory()) return false;
    const ruler = path.join(dir, "PCB", "Ruler");
    if (fs.existsSync(path.join(ruler, "jco", "plugin.wasip2.js"))) return true;
    if (fs.existsSync(path.join(ruler, "plugin.wasm"))) return true;
    const left = [
      path.join(dir, "PCB", "LeftPanelDemo", "main.js"),
      path.join(dir, "LeftPanelDemo", "main.js"),
      path.join(dir, "PCB", "LeftPanelDemo", "main.bundle.js"),
      path.join(dir, "LeftPanelDemo", "main.bundle.js"),
    ];
    return left.some((p) => fs.existsSync(p));
  } catch (_) {
    return false;
  }
}

/**
 * 默认使用 lite/plugins（由 scripts/sync-plugins.sh|.cmd 从 Buildins 同步）。
 * 不再默认回落到仓库 Plugins/Buildins，避免运行时依赖外部树。
 * @param {string} [flagDir]
 * @returns {string} 空串表示禁用插件下发
 */
function resolvePluginsRoot(flagDir) {
  const explicit =
    String(flagDir || "").trim() || String(process.env.PCB_WEB_PLUGINS || "").trim();
  if (explicit) {
    const abs = path.resolve(explicit);
    if (!isPluginsRoot(abs)) throw new Error("not a plugins root: " + abs);
    return abs;
  }
  const bundled = path.join(liteRoot(), "plugins");
  if (isPluginsRoot(bundled)) return bundled;
  return "";
}

/**
 * @returns {string}
 */
function resolveExtractBin() {
  const env = String(process.env.PCB_VIEW_EXTRACT || "").trim();
  if (env && fs.existsSync(env)) return path.resolve(env);
  const candidates = [
    path.join(repoRoot(), "Interop", "PcbViewExtract", "pcbview-extract"),
    path.join(
      repoRoot(),
      "Plugins",
      "Buildins",
      "Common",
      "AiAgentBase",
      "preview",
      "pcbcloud_view",
      "bin",
      "pcbview-extract"
    ),
  ];
  if (process.platform === "win32") {
    candidates.push(
      path.join(repoRoot(), "Interop", "PcbViewExtract", "pcbview-extract.exe")
    );
  }
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(
    "pcbview-extract not found (build Interop/PcbViewExtract or set PCB_VIEW_EXTRACT)"
  );
}

/**
 * 校验工程路径：接受绝对路径的 .hqpcb / .hqpcbx。
 * @param {string} abs
 */
function validateBoardPath(abs) {
  if (!path.isAbsolute(abs)) throw new Error("path must be absolute");
  const ext = path.extname(abs).toLowerCase();
  if (ext !== ".hqpcb" && ext !== ".hqpcbx") {
    throw new Error("only .hqpcb / .hqpcbx supported (got " + ext + ")");
  }
  const cleaned = path.normalize(abs);
  const base = path.basename(cleaned);
  if (base === "." || base === "..") throw new Error("invalid path");
}

/**
 * @returns {string}
 */
function defaultPortFile() {
  const env = String(process.env.PCB_WEB_PORT_FILE || "").trim();
  if (env) return path.resolve(env);
  const home = os.homedir();
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", "hqpcb", "web-local.json");
  }
  if (process.platform === "win32") {
    const lad = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return path.join(lad, "hqpcb", "web-local.json");
  }
  const xdg = process.env.XDG_STATE_HOME || path.join(home, ".local", "state");
  return path.join(xdg, "hqpcb", "web-local.json");
}

module.exports = {
  liteRoot,
  repoRoot,
  resolveAssetsDir,
  resolvePluginsRoot,
  resolveExtractBin,
  validateBoardPath,
  defaultPortFile,
  isAssetsDir,
  isPluginsRoot,
};
