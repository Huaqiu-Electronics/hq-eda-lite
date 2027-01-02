/** 在线预览与离线 HTML 共享同一查看器；离线只嵌入解析后的图层，不带服务地址或工程路径。 */
import filmHeader = require("./signature.js");
import startViewer = require("./viewer.js");
import { filmName, openGerberPath } from "./files";
import { plotGerber, type Film, type GerberDocument } from "./plot";
import { styles } from "./styles";

type Options = { title?: string; theme?: string; lang?: string };

function escapeTitle(title: string) {
  return title.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// 按图像视口宽度切换细线显示。仅纯线图和钻孔图例的描边参与，曝光与镂空保持原样。
export function previewSvg(layer: Film) {
  const svg = layer.svg;
  // X2 纯槽只有描边，仍须与 Excellon 保持相同刀径，不能套用线图的一像素下限。
  if (layer.drill || layer.negative || /<mask\b|data-file-function="(?:NonPlated|Plated)"/.test(svg)) return svg;
  if (!layer.drillLegend && /<(?:defs|use|circle|rect|polygon)\b/.test(svg)) return svg;
  const widths = new Set<string>();
  for (const path of svg.matchAll(/<path\b[^>]*>/g)) {
    // 图例中的光圈宏与填充符号无需加粗，也不能让它们关闭整张图的细线显示。
    if (!path[0].includes('fill="none"')) {
      if (layer.drillLegend) continue;
      return svg;
    }
    const width = path[0].match(/\bstroke-width="([\d.eE+-]+)"/)?.[1];
    if (width && Number.isFinite(Number(width)) && Number(width) > 0) widths.add(width);
  }
  if (!widths.size) return svg;
  // SVG 坐标以千分之一文件单位表示。原笔宽达到一像素后自动恢复正常缩放。
  const span = 1000 * layer.w / (layer.unit === "in" ? 25.4 : 1);
  const stroke = layer.drillLegend ? '[fill="none"]' : "";
  const rules = Array.from(widths, w =>
    `@media (max-width:${span / Number(w)}px){path[stroke-width="${w}"]${stroke}{vector-effect:non-scaling-stroke;stroke-width:1px}}`);
  return svg.replace("</svg>", `<style>${rules.join("")}</style></svg>`);
}

/** 未指定文档时显示本地文件选择器，离线包则去掉联网入口。 */
export function gerberPage(opts: Options, doc?: GerberDocument) {
  const en = opts.lang === "en";
  const t = (zh: string, english: string) => en ? english : zh;
  const title = doc?.title || t("Gerber 预览", "Gerber viewer");
  // 任何文件名、图层提示及 SVG 都不作为页面标记执行，包括包含闭合 script 标签的名称。
  const data = JSON.stringify(doc || null).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="${en ? "en" : "zh-CN"}" data-theme="${opts.theme === "light" ? "light" : "dark"}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeTitle(title)} · hqpcb-lite</title><link rel="icon" href="data:,">
<style>${styles}</style></head>
<body>
<header>
  <svg class="logo" viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linejoin="round">
    <path d="m16 3 14 7-14 7-14-7zM2 16l14 7 14-7M2 22l14 7 14-7"/></svg>
  <strong>Gerber</strong><span id="title"></span>
  ${doc ? "" : `<div id="online"><button id="open">${t("打开文件", "Open files")}</button><button id="folder">${t("打开目录", "Open folder")}</button><button id="save" class="primary" disabled>${t("导出 HTML", "Save HTML")}</button><input id="files" hidden multiple type="file"><input id="directory" hidden type="file" webkitdirectory multiple></div>`}
</header>
<main>
  <section id="stage" tabindex="0" aria-label="${t("图形视口", "Viewport")}">
    <div id="films"></div>
    <div id="empty">
      <svg viewBox="0 0 80 64" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linejoin="round">
        <rect x="7" y="6" width="66" height="52" rx="6"/><path d="M7 21h15l8 8h8M30 58V45l11-11h12M53 6v10l9 9v12"/>
        <circle cx="41" cy="29" r="3"/><circle cx="56" cy="34" r="3"/><circle cx="62" cy="40" r="3"/><circle cx="18" cy="45" r="4"/></svg>
      <h1>${t("拖入 Gerber 文件或 ZIP", "Drop Gerber files or a ZIP")}</h1>
      <p>${t("可同时选择多层光绘和钻孔文件，或打开整个目录。", "Select multiple artwork and drill files or open a folder.")}</p>
      <button id="browse" class="primary">${t("选择文件", "Choose files")}</button>
    </div>
    <div id="zoom"><button id="minus" aria-label="${t("缩小", "Zoom out")}">−</button><output id="scale">100%</output><button id="plus" aria-label="${t("放大", "Zoom in")}">+</button><button id="fit" title="F">${t("适应窗口", "Fit view")}</button></div>
    <div id="notice" role="status" hidden></div>
  </section>
  <aside>
    <div class="row"><strong>${t("图层", "Layers")}</strong><span id="count">0 / 0</span>
    <button id="all">${t("全显", "All")}</button><button id="none">${t("全隐", "None")}</button></div>
    <div id="list"></div>
    <div class="controls">
      <label>${t("不透明度", "Opacity")}<input id="alpha" type="range" min="5" max="100" value="83"><output id="percent">83%</output></label>
      <details id="warnings" hidden><summary></summary><pre></pre></details>
      <div id="meta"></div>
    </div>
  </aside>
</main>
<footer><span id="dimensions">—</span><span>${t("滚轮缩放 · 拖动画布 · 双击适应", "Scroll to zoom · Drag to pan · Double-click to fit")}</span><output id="coords">X — &nbsp; Y — mm</output></footer>
<script type="application/json" id="data">${data}</script>
<script>(${startViewer.toString()})(${filmName}, ${filmHeader.toString()}, ${previewSvg.toString()});</script>
</body></html>`;
}

/** CLI 与 REST 共用打包入口。按 UTF-8 字节计数，中文标题不会影响下载长度。 */
export async function packGerberHtml(input: string, opts: Options = {}) {
  const doc = await plotGerber(await openGerberPath(input));
  if (opts.title?.trim()) doc.title = opts.title.trim();
  const html = Buffer.from(gerberPage(opts, doc));
  return { html, bytes: html.length, title: doc.title, kind: "gerber" as const,
    layerCount: doc.layers.length, skipped: doc.skipped };
}
