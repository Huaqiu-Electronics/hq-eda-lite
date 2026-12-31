/**
 * 解析 lite/web 前端资源、lite/plugins、可选 pcbview-extract。
 * 不依赖 Common/AiAgentBase。
 */
import fs from "fs";
import path from "path";
import os from "os";
import { isGerberInput } from "../gerber/files";

/**
 * 含 package.json 的包根（lite/），用于定位宿主仓；与 dist 运行根分离。
 * @param {string} dir
 * @returns {boolean}
 */
function isPackageRootDir(dir: string): boolean {
  return (
    fs.existsSync(path.join(dir, "package.json")) &&
    (fs.existsSync(path.join(dir, "web")) ||
      fs.existsSync(path.join(dir, "bin")) ||
      fs.existsSync(path.join(dir, "dist")))
  );
}

/**
 * dist 运行根：build 后拷入了 web/pcbview/plugins。
 * @param {string} dir
 * @returns {boolean}
 */
function isDistRuntimeDir(dir: string): boolean {
  const hasUi =
    fs.existsSync(path.join(dir, "web")) ||
    fs.existsSync(path.join(dir, "pcbview"));
  if (!hasUi) return false;
  return (
    fs.existsSync(path.join(dir, "RUNTIME_ASSETS.json")) ||
    fs.existsSync(path.join(dir, "bin", "hqpcb-lite.js"))
  );
}

/** @returns {string} 包根 lite/（含 package.json）。 */
function packageRoot(): string {
  let dir = __dirname;
  for (let i = 0; i < 8; i++) {
    if (isPackageRootDir(dir)) return dir;
    const parent = path.resolve(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("package root not found from " + __dirname);
}

/**
 * 运行期资源根：优先 dist/（自包含），否则 lite/。
 * @returns {string}
 */
function liteRoot(): string {
  let dir = __dirname;
  for (let i = 0; i < 8; i++) {
    if (isDistRuntimeDir(dir)) return dir;
    const parent = path.resolve(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  return packageRoot();
}

/** @returns {string} 仓库根（packageRoot 的上一级；submodule 场景下为宿主仓）。 */
function repoRoot(): string {
  return path.resolve(packageRoot(), "..");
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
 * 资源目录优先级：
 * 1) --assets / PCB_WEB_ASSETS
 * 2) monorepo 原始 pcbcloud_view（开发改源）
 * 3) 运行根下 pcbview（lite/ 或 dist/）
 * 4) 运行根下 web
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
  const root = liteRoot();
  // 共用场景格式，但 Lite 的会话查看器还包含增量同步适配。
  const pcbview = path.join(root, "pcbview");
  if (isAssetsDir(pcbview)) return pcbview;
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
  const bundled = path.join(root, "web");
  if (isAssetsDir(bundled)) return bundled;
  throw new Error(
    "pcbcloud_view / pcbview / web not found under " +
      root +
      " (npm run sync && npm run build)"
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
 * 插件根优先级：显式 → monorepo Plugins/Buildins → 运行根 plugins（lite/ 或 dist/）。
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
  if (ext !== ".hqpcb" && ext !== ".hqpcbx" && ext !== ".hqsch") {
    throw new Error(
      "only .hqpcb / .hqpcbx / .hqsch supported (got " + ext + ")"
    );
  }
  const cleaned = path.normalize(abs);
  const base = path.basename(cleaned);
  if (base === "." || base === "..") throw new Error("invalid path");
}

/** 会话和启动入口可打开只读制造文件；工程写入 API 仍使用 validateBoardPath。 */
function validateDocumentPath(abs: string) {
  if (!path.isAbsolute(abs) || abs.includes("\0")) throw Error("invalid document path");
  if (docKindOf(abs) !== "gerber") validateBoardPath(abs);
}

/** Gerber 目录按同级图层识别，已有工程路径不需要额外访问文件系统。 */
function docKindOf(abs: string): "pcb" | "sch" | "gerber" {
  if (/\.hqsch$/i.test(abs)) return "sch";
  if (/\.hqpcbx?$/i.test(abs)) return "pcb";
  return isGerberInput(abs) ? "gerber" : "pcb";
}

/**
 * schview 静态资源根（lite/schview 或 dist/schview）。
 * @returns {string}
 */
function resolveSchviewDir(): string {
  // 优先源码树 lite/schview，避免 dist 运行时仍吃到过期的 dist/schview 拷贝。
  const candidates = [
    path.join(packageRoot(), "schview"),
    path.join(liteRoot(), "schview"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, "index.html"))) return c;
  }
  throw new Error(
    "schview not found under " + packageRoot() + " (need schview/index.html)"
  );
}

function validateFootprintPath(abs: string): string {
  if (!abs || typeof abs !== "string") throw new Error("fpt path required");
  if (abs.includes("\0")) throw new Error("invalid fpt path");
  if (!path.isAbsolute(abs)) throw new Error("fpt path must be absolute");
  const cleaned = path.normalize(abs);
  const base = path.basename(cleaned);
  if (!base || base === "." || base === "..") {
    throw new Error("invalid fpt path");
  }
  const ext = path.extname(cleaned).toLowerCase();
  if (ext !== ".fpt" && ext !== ".kicad_mod") {
    throw new Error("expected an .fpt or .kicad_mod file (got " + path.extname(cleaned) + ")");
  }
  return cleaned;
}

/**
 * 导出落盘路径：必须绝对路径；可选校验扩展名。
 * @param {string} abs
 * @param {string[]} [allowedExt] 如 [".png", ".zip"]；空则不限
 */
function validateOutputPath(abs: string, allowedExt?: string[]) {
  if (!abs || typeof abs !== "string") throw new Error("out path required");
  if (!path.isAbsolute(abs)) throw new Error("out path must be absolute");
  const cleaned = path.normalize(abs);
  const base = path.basename(cleaned);
  if (!base || base === "." || base === "..") throw new Error("invalid out path");
  if (cleaned.includes("\0")) throw new Error("invalid out path");
  if (allowedExt && allowedExt.length) {
    const ext = path.extname(cleaned).toLowerCase();
    const ok = allowedExt.some((e) => e.toLowerCase() === ext);
    if (!ok) {
      throw new Error(
        "out extension must be " + allowedExt.join("|") + " (got " + ext + ")"
      );
    }
  }
  return cleaned;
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

export {
  liteRoot,
  packageRoot,
  repoRoot,
  resolveAssetsDir,
  resolvePluginsRoot,
  resolveExtractBin,
  resolveSchviewDir,
  validateBoardPath,
  validateDocumentPath,
  validateFootprintPath,
  validateOutputPath,
  defaultPortFile,
  docKindOf,
  isAssetsDir,
  isPluginsRoot,
};
