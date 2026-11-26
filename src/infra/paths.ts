/**
 * 解析 lite/web 前端资源、lite/plugins、可选 pcbview-extract。
 * 不依赖 Common/AiAgentBase。
 */
import fs from "fs";
import path from "path";
import os from "os";

/** @returns {string} lite/ 根目录（兼容 src/ 与 dist/src/）。 */
function liteRoot(): string {
  let dir = __dirname;
  for (let i = 0; i < 8; i++) {
    if (
      fs.existsSync(path.join(dir, "package.json")) &&
      fs.existsSync(path.join(dir, "web"))
    ) {
      return dir;
    }
    const parent = path.resolve(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("lite root not found from " + __dirname);
}

/** @returns {string} 仓库根（lite/ 的上一级；submodule 场景下为宿主仓）。 */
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
      (fs.existsSync(path.join(dir, "app.js")) ||
        fs.existsSync(path.join(dir, "boot.js")))
    );
  } catch (_) {
    return false;
  }
}

/**
 * 默认优先 PCB_V5 原始 pcbcloud_view（改源即生效）；
 * 其次 lite/pcbview（独立 submodule sync）；再回退 lite/web。
 * @param {string} [flagDir]
 * @returns {string}
 */
function resolveAssetsDir(flagDir?: string): string {
  const explicit =
    String(flagDir || "").trim() || String(process.env.PCB_WEB_ASSETS || "").trim();
  if (explicit) {
    const abs = path.resolve(explicit);
    if (!isAssetsDir(abs)) {
      throw new Error(
        "not a lite web assets dir: " + abs + " (need index.html + app.js|boot.js)"
      );
    }
    return abs;
  }
  // monorepo：直接读 Plugins/.../pcbcloud_view，改原始前端无需再 sync
  const upstream = path.join(
    repoRoot(),
    "Plugins",
    "Buildins",
    "Common",
    "AiAgentBase",
    "preview",
    "pcbcloud_view"
  );
  if (isAssetsDir(upstream)) return upstream;
  const pcbview = path.join(liteRoot(), "pcbview");
  if (isAssetsDir(pcbview)) return pcbview;
  const bundled = path.join(liteRoot(), "web");
  if (isAssetsDir(bundled)) return bundled;
  throw new Error(
    "pcbcloud_view / lite/pcbview / lite/web not found (checkout PCB_V5 or npm run sync)"
  );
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
 * 默认优先 PCB_V5 原始 Plugins/Buildins（改 Left/Property 等即生效）；
 * 其次 lite/plugins（独立 submodule sync）。
 * @param {string} [flagDir]
 * @returns {string} 空串表示禁用插件下发
 */
function resolvePluginsRoot(flagDir?: string): string {
  const explicit =
    String(flagDir || "").trim() || String(process.env.PCB_WEB_PLUGINS || "").trim();
  if (explicit) {
    const abs = path.resolve(explicit);
    if (!isPluginsRoot(abs)) throw new Error("not a plugins root: " + abs);
    return abs;
  }
  // monorepo：直读原始内置插件树
  const upstream = path.join(repoRoot(), "Plugins", "Buildins");
  if (isPluginsRoot(upstream)) return upstream;
  const bundled = path.join(liteRoot(), "plugins");
  if (isPluginsRoot(bundled)) return bundled;
  return "";
}

/**
 * 可选旁路：仅 .hqpcb ORM 失败时使用。不依赖 AiAgentBase。
 * @returns {string}
 */
function resolveExtractBin() {
  const env = String(process.env.PCB_VIEW_EXTRACT || "").trim();
  if (env && fs.existsSync(env)) return path.resolve(env);
  const candidates = [
    path.join(repoRoot(), "Interop", "PcbViewExtract", "pcbview-extract"),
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
    "pcbview-extract not found (ORM-only for .hqpcbx; set PCB_VIEW_EXTRACT for .hqpcb fallback)"
  );
}

/**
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

export { liteRoot, repoRoot, resolveAssetsDir, resolvePluginsRoot, resolveExtractBin, validateBoardPath, defaultPortFile, isAssetsDir, isPluginsRoot };
