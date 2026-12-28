/**
 * 将会话板文件打成单一自包含 HTML（对齐 PCB_V5 pack_single）。
 * - PCB：scene + viewer.iife + 嵌入 LeftPanel/Property/ObjectBrowser HQML（jsPluginStaticGzip）
 * - Sch：scene + schview + webHqml + 嵌入 Sch LeftPanel/Property HQML
 * 与 lite 一致：有左右面板；无菜单 / command 面板。
 */
import fs from "fs";
import path from "path";
import zlib from "zlib";
import { docKindOf } from "../infra/paths";
import { isHqschPath } from "../sch/fromHqsch";

export type SingleHtmlKind = "pcb" | "sch";

export type SingleHtmlOpts = {
  title?: string;
  theme?: "light" | "dark";
  lang?: "zh" | "en";
  /** pcbview 静态根（含 viewer.iife.js / offline.css / webview） */
  pcbAssetsRoot: string;
  /** schview 静态根（含 app.js / app.css / index.html） */
  schviewRoot: string;
  /** plugins 根（含 PCB/ / Sch/） */
  pluginsRoot?: string;
  /**
   * Sch 离线双主题 scene（gzip）。有则切换浅/深色时换 scene，避免黑线在深色壳上看不见。
   */
  schSceneGzByTheme?: { light: Buffer; dark: Buffer };
};

export type SingleHtmlResult = {
  html: Buffer;
  kind: SingleHtmlKind;
  title: string;
  bytes: number;
};

type PluginSpec = {
  id: string;
  name: string;
  folder: string;
  entry?: string;
};

const PLUGIN_EXTS = new Set([
  ".js",
  ".hqml",
  ".hqs",
  ".hqss",
  ".yaml",
  ".yml",
  ".png",
  ".svg",
  ".json",
]);
const PLUGIN_SKIP_DIRS = new Set([
  "tests",
  "hqpcb_qml_dialog",
  ".cache",
  "Debug",
  "Release",
  "qml",
  "themes",
  "scripts",
  "jco",
]);

const PCB_PLUGIN_SPECS: PluginSpec[] = [
  {
    id: "sample.leftpanel.demo",
    name: "Layer",
    folder: "PCB/LeftPanelDemo",
    entry: "main.js",
  },
  {
    id: "builtin.property",
    name: "Property",
    folder: "PCB/Property",
    entry: "main.js",
  },
  {
    id: "builtin.object_browser",
    name: "Object Browser",
    folder: "PCB/ObjectBrowser",
    entry: "main.js",
  },
];

const SCH_PLUGIN_SPECS: PluginSpec[] = [
  {
    id: "builtin.sch.leftpanel",
    name: "SchLeftPanel",
    folder: "Sch/LeftPanel",
    entry: "main.js",
  },
  {
    id: "builtin.sch.property",
    name: "SchProperty",
    folder: "Sch/Property",
    entry: "main.js",
  },
];

function escapeHtml(s: string): string {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function b64Gzip(buf: Buffer): string {
  return zlib.gzipSync(buf, { level: 9 }).toString("base64");
}

function viewerScriptTag(js: string, gzipEmbed: boolean): string {
  if (!gzipEmbed) {
    return `<script>${js.replace(/<\/script>/gi, "<\\/script>")}</script>`;
  }
  const b64 = b64Gzip(Buffer.from(js, "utf8"));
  return `<script>
(async()=>{
  const b=Uint8Array.from(atob("${b64}"),c=>c.charCodeAt(0));
  const u=new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
  const s=document.createElement("script");
  s.src=URL.createObjectURL(new Blob([u],{type:"text/javascript"}));
  document.body.appendChild(s);
})();
</script>`;
}

function moduleScriptTag(js: string): string {
  const b64 = b64Gzip(Buffer.from(js, "utf8"));
  return `<script>
(async()=>{
  const b=Uint8Array.from(atob("${b64}"),c=>c.charCodeAt(0));
  const u=new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
  const s=document.createElement("script");
  s.type="module";
  s.src=URL.createObjectURL(new Blob([u],{type:"text/javascript"}));
  document.body.appendChild(s);
})();
</script>`;
}

function resolveViewerIife(pcbAssetsRoot: string): string {
  const candidates = [
    path.join(pcbAssetsRoot, "viewer.iife.js"),
    path.join(pcbAssetsRoot, "boot.js"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return fs.readFileSync(c, "utf8");
  }
  throw new Error("viewer.iife.js not found under " + pcbAssetsRoot);
}

function resolvePluginsRoot(
  explicit: string | undefined,
  pcbAssetsRoot: string
): string {
  const cands = [
    String(explicit || "").trim(),
    path.join(pcbAssetsRoot, "..", "plugins"),
    path.resolve(pcbAssetsRoot, "..", "..", "plugins"),
  ].filter(Boolean);
  for (const c of cands) {
    if (fs.existsSync(path.join(c, "PCB")) || fs.existsSync(path.join(c, "Sch"))) {
      return c;
    }
  }
  return "";
}

function collectPluginFilesGzip(pluginDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, relBase: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (PLUGIN_SKIP_DIRS.has(ent.name)) continue;
      const abs = path.join(dir, ent.name);
      const rel = relBase ? relBase + "/" + ent.name : ent.name;
      if (ent.isDirectory()) {
        walk(abs, rel);
        continue;
      }
      if (!ent.isFile()) continue;
      const ext = path.extname(ent.name).toLowerCase();
      if (!PLUGIN_EXTS.has(ext)) continue;
      if (/test/i.test(ent.name)) continue;
      out[rel.replace(/\\/g, "/")] = b64Gzip(fs.readFileSync(abs));
    }
  };
  walk(pluginDir, "");
  return out;
}

function buildJsPluginsEmbed(
  pluginsRoot: string,
  specs: PluginSpec[]
): {
  jsPluginStaticGzip: Record<string, Record<string, string>>;
  plugins: Array<Record<string, unknown>>;
} {
  const jsPluginStaticGzip: Record<string, Record<string, string>> = {};
  const plugins: Array<Record<string, unknown>> = [];
  if (!pluginsRoot) return { jsPluginStaticGzip, plugins };

  for (const spec of specs) {
    const dir = path.join(pluginsRoot, spec.folder);
    if (!fs.existsSync(path.join(dir, "pages"))) continue;
    const files = collectPluginFilesGzip(dir);
    if (!Object.keys(files).length) continue;
    jsPluginStaticGzip[spec.id] = files;
    plugins.push({
      id: spec.id,
      name: spec.name,
      entry: spec.entry || "main.js",
      entries: [spec.entry || "main.js"],
      runtime: "javascript",
      jco: false,
      base: `/api/plugins/${spec.id}/`,
    });
  }
  return { jsPluginStaticGzip, plugins };
}

function stripModuleExports(src: string): string {
  return src
    .replace(/^\s*export\s+async\s+function\s+/gm, "async function ")
    .replace(/^\s*export\s+function\s+/gm, "function ")
    .replace(/^\s*export\s+\{[^}]*\}\s*;?\s*$/gm, "")
    .replace(/^\s*export\s+default\s+/gm, "");
}

/**
 * 把 schview + webHqml 打成单文件 ES module（无外部 import）。
 */
function buildSchOfflineModule(
  schviewRoot: string,
  pcbAssetsRoot: string
): string {
  const appPath = path.join(schviewRoot, "app.js");
  const panelsPath = path.join(schviewRoot, "panels.js");
  const hqmlPath = path.join(pcbAssetsRoot, "webview", "webHqml.js");
  const layerPath = path.join(pcbAssetsRoot, "webview", "webLayerStack.js");
  for (const p of [appPath, panelsPath, hqmlPath, layerPath]) {
    if (!fs.existsSync(p)) throw new Error("sch offline missing: " + p);
  }

  const layerStack = stripModuleExports(fs.readFileSync(layerPath, "utf8"));
  let webHqml = fs.readFileSync(hqmlPath, "utf8");
  webHqml = webHqml.replace(
    /import\s*\{[^}]*\}\s*from\s*['"]\.\/webLayerStack\.js['"]\s*;?/,
    ""
  );
  webHqml = stripModuleExports(webHqml);

  let panels = fs.readFileSync(panelsPath, "utf8");
  panels = panels.replace(
    /import\s*\{\s*openPluginPanel\s*\}\s*from\s*["'][^"']+["']\s*;?/,
    ""
  );
  const interactionImport = /import\s*\{[^}]*\}\s*from\s*["']\.\/interaction\.js["']\s*;?/;
  const interaction = stripModuleExports(fs.readFileSync(path.join(schviewRoot, "interaction.js"), "utf8"))
    .replace(/^export const /gm, "const ");
  panels = stripModuleExports(panels.replace(interactionImport, ""));

  const viewState = stripModuleExports(fs.readFileSync(path.join(schviewRoot, "viewState.js"), "utf8"));
  let app = fs.readFileSync(appPath, "utf8");
  app = app.replace(interactionImport, "");
  app = app.replace(/^import .*from "\.\/viewState\.js";/m, "");
  app = app.replace(
    /import\s*\{\s*createSchPanels\s*\}\s*from\s*["'][^"']+["']\s*;?/,
    ""
  );
  // 离线：隐藏 swagger 链接；保留左右 dock（与 lite 一致，仅无菜单）
  const prelude = `
(function(){
  try {
    document.documentElement.classList.add("sch-offline");
    const style = document.createElement("style");
    style.textContent = ".sch-offline .link{display:none!important}";
    document.head.appendChild(style);
  } catch (_) {}
})();
`;
  return (
    prelude +
    "\n" +
    layerStack +
    "\n" +
    webHqml +
    "\n" +
    interaction +
    "\n" +
    panels +
    "\n" +
    viewState +
    "\n" +
    app
  );
}

function packPcbHtml(
  sceneGz: Buffer,
  opts: SingleHtmlOpts & { title: string; theme: "light" | "dark"; lang: "zh" | "en" }
): Buffer {
  const js = resolveViewerIife(opts.pcbAssetsRoot);
  const cssPath = path.join(opts.pcbAssetsRoot, "offline.css");
  const css = fs.existsSync(cssPath) ? fs.readFileSync(cssPath, "utf8") : "";
  const pluginsRoot = resolvePluginsRoot(opts.pluginsRoot, opts.pcbAssetsRoot);
  const embed = buildJsPluginsEmbed(pluginsRoot, PCB_PLUGIN_SPECS);
  const sceneB64 = sceneGz.toString("base64");
  const titleEsc = escapeHtml(opts.title);
  const cfg = JSON.stringify({
    title: opts.title,
    sceneGzBase64: sceneB64,
    lang: opts.lang,
    theme: opts.theme,
    unit: "mm",
    assetsGzip: true,
    offlineEmbedded: true,
    jsPluginStaticGzip: embed.jsPluginStaticGzip,
    plugins: embed.plugins,
  });
  const html = `<!DOCTYPE html>
<html lang="${opts.lang}" data-pcb-theme="${opts.theme}">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>${titleEsc} — PCBView</title>
<style>${css}</style>
</head>
<body>
<div id="pcbview-root" class="shell" data-theme="${opts.theme}" data-lang="${opts.lang}">
  <div class="titlebar">
    <span class="brand">华秋EDA</span>
    <span class="title" id="pcb-title">${titleEsc}</span>
    <div class="actions">
      <button type="button" data-mode="2d" class="active">2D</button>
      <button type="button" data-mode="3d">3D</button>
      <button type="button" id="btn-fit">Fit</button>
      <button type="button" id="btn-theme">${opts.theme === "dark" ? "浅色" : "深色"}</button>
      <button type="button" id="btn-lang">${opts.lang === "zh" ? "EN" : "中文"}</button>
    </div>
  </div>
  <div class="workspace left-collapsed right-collapsed" id="pcb-body">
    <aside class="left" id="drawer-left" aria-label="left-dock">
      <div class="left-stack">
        <div id="panel-layers" class="left-panel" style="display:flex"></div>
        <div id="panel-browser" class="object-browser" style="display:none"></div>
      </div>
      <div class="dock-tabs dock-tabs-bottom" id="left-dock-tabs">
        <button type="button" data-left-tab="browser">${opts.lang === "en" ? "Browser" : "对象浏览器"}</button>
        <button type="button" data-left-tab="layers" class="active">${opts.lang === "en" ? "Layer" : "层"}</button>
      </div>
    </aside>
    <button type="button" class="drawer-toggle" id="btn-drawer-left" title="${opts.lang === "en" ? "Expand left panel" : "展开左侧面板"}">›</button>
    <main class="viewport">
      <canvas id="pcb-canvas" class="canvas"></canvas>
      <div id="pcb-3d" class="board3d-host view-off"></div>
    </main>
    <button type="button" class="drawer-toggle" id="btn-drawer-right" title="${opts.lang === "en" ? "Expand right panel" : "展开右侧面板"}">‹</button>
    <aside class="right" id="drawer-right" aria-label="right-dock">
      <div class="right-stack">
        <div id="pcb-props" class="right-pane property-panel active" data-right-pane="property"></div>
        <div id="panel-props" class="right-pane property-panel" data-right-pane="property" style="display:none"></div>
      </div>
    </aside>
  </div>
  <div class="statusbar" id="pcb-statusbar"><span class="mono" id="pcb-status">…</span></div>
</div>
<script>window.__PCBVIEW__ = ${cfg};</script>
${viewerScriptTag(js, true)}
</body>
</html>
`;
  return Buffer.from(html, "utf8");
}

function packSchHtml(
  sceneGz: Buffer,
  opts: SingleHtmlOpts & { title: string; theme: "light" | "dark"; lang: "zh" | "en" }
): Buffer {
  const cssPath = path.join(opts.schviewRoot, "app.css");
  const css = fs.existsSync(cssPath) ? fs.readFileSync(cssPath, "utf8") : "";
  const indexPath = path.join(opts.schviewRoot, "index.html");
  let bodyHtml = "";
  if (fs.existsSync(indexPath)) {
    const raw = fs.readFileSync(indexPath, "utf8");
    const m = raw.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
    bodyHtml = m ? m[1] : "";
    bodyHtml = bodyHtml
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<link[^>]*>/gi, "");
  }
  if (!bodyHtml.trim()) {
    bodyHtml = `<div class="app"><header class="bar"><div class="brand" id="sch-brand" data-i18n="brand">华秋EDA</div><div class="title" id="title"></div>
<select id="pageSel"></select>
<button type="button" id="btnTheme">Theme</button>
<button type="button" id="btnLang">Lang</button>
<button type="button" id="btnFit">Fit</button>
<button type="button" id="btnReload">Reload</button></header>
<div class="workspace">
<aside class="dock left-dock" id="left-dock"><div class="dock-body" id="sch-left-panel"></div></aside>
<main class="stage"><canvas id="board"></canvas><aside class="hud" id="hud"></aside></main>
<aside class="dock right-dock" id="right-dock"><div class="dock-title">属性</div><div class="dock-body" id="sch-right-panel"></div></aside>
</div>
<footer class="status" id="status">ready</footer></div>`;
  }
  const pluginsRoot = resolvePluginsRoot(opts.pluginsRoot, opts.pcbAssetsRoot);
  const embed = buildJsPluginsEmbed(pluginsRoot, SCH_PLUGIN_SPECS);
  const byTheme = opts.schSceneGzByTheme;
  const lightGz = byTheme && byTheme.light ? byTheme.light : sceneGz;
  const darkGz = byTheme && byTheme.dark ? byTheme.dark : sceneGz;
  const sceneB64 = (opts.theme === "dark" ? darkGz : lightGz).toString("base64");
  const cfgObj: Record<string, unknown> = {
    title: opts.title,
    sceneGzBase64: sceneB64,
    sceneGzBase64ByTheme: {
      light: lightGz.toString("base64"),
      dark: darkGz.toString("base64"),
    },
    lang: opts.lang,
    theme: opts.theme,
    offlineEmbedded: true,
    jsPluginStaticGzip: embed.jsPluginStaticGzip,
    plugins: embed.plugins,
  };
  const cfg = JSON.stringify(cfgObj);
  const mod = buildSchOfflineModule(opts.schviewRoot, opts.pcbAssetsRoot);
  const titleEsc = escapeHtml(opts.title);
  const html = `<!DOCTYPE html>
<html lang="${opts.lang === "en" ? "en" : "zh-CN"}" data-theme="${opts.theme}">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>${titleEsc} — 华秋EDA</title>
<style>${css}</style>
</head>
<body>
${bodyHtml}
<script>
window.__SCHVIEW__ = ${cfg};
window.__PCBVIEW__ = Object.assign({}, window.__PCBVIEW__ || {}, {
  theme: ${JSON.stringify(opts.theme)},
  lang: ${JSON.stringify(opts.lang)},
  offlineEmbedded: true,
  jsPluginStaticGzip: window.__SCHVIEW__.jsPluginStaticGzip,
  plugins: window.__SCHVIEW__.plugins
});
</script>
${moduleScriptTag(mod)}
</body>
</html>
`;
  return Buffer.from(html, "utf8");
}

export function detectHtmlKind(boardPath: string): SingleHtmlKind {
  if (isHqschPath(boardPath) || docKindOf(boardPath) === "sch") return "sch";
  return "pcb";
}

/**
 * @param boardPath 板文件绝对路径
 * @param sceneGz 已 gzip 的 scene 字节（PCB=ndjson.gz，Sch=json.gz）
 */
export function packSingleHtml(
  boardPath: string,
  sceneGz: Buffer,
  opts: SingleHtmlOpts
): SingleHtmlResult {
  const kind = detectHtmlKind(boardPath);
  const title =
    opts.title ||
    path.basename(boardPath, path.extname(boardPath)) ||
    (kind === "sch" ? "Schematic" : "Board");
  const theme = opts.theme === "dark" ? "dark" : "light";
  const lang = opts.lang === "en" ? "en" : "zh";
  const packed =
    kind === "sch"
      ? packSchHtml(sceneGz, {
          ...opts,
          title,
          theme,
          lang,
        })
      : packPcbHtml(sceneGz, {
          ...opts,
          title,
          theme,
          lang,
        });
  return { html: packed, kind, title, bytes: packed.length };
}
