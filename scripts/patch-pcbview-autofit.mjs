#!/usr/bin/env node
/**
 * Idempotent: pcbview 自动 fit（online + 单一 HTML）与在线 Gerber 入口。
 * sync.sh 在同步上游后调用，避免 rsync 冲掉 Lite 改动。
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pcbview = path.join(root, "pcbview");

function patchOnce(rel, find, replace, alreadyNeedle, label) {
  const p = path.join(pcbview, rel);
  if (!fs.existsSync(p)) {
    console.warn("  skip missing", rel);
    return;
  }
  let s = fs.readFileSync(p, "utf8");
  if (alreadyNeedle && s.includes(alreadyNeedle)) {
    console.log("  ok", label, "(already)");
    return;
  }
  if (!s.includes(find)) {
    console.warn("  warn: pattern not found in", rel, "(" + label + ")");
    return;
  }
  fs.writeFileSync(p, s.replace(find, replace));
  console.log("  ok", label);
}

const bootOld = `  new ResizeObserver(() => {
    rn.invalidate()
    schedulePaint()
  }).observe(canvas)`;

const bootNew = `  // 窗口/侧栏导致画布尺寸变化时自动 fit（online + 单一 HTML offline）
  let resizeFitRaf = 0
  new ResizeObserver(() => {
    if (resizeFitRaf) cancelAnimationFrame(resizeFitRaf)
    resizeFitRaf = requestAnimationFrame(() => {
      resizeFitRaf = 0
      if (mode === '3d') {
        view3d?.resize?.()
        view3d?.fit?.()
      } else {
        fit()
      }
    })
  }).observe(canvas)`;

const iifeBootOld = `    new ResizeObserver(() => {
      rn.invalidate();
      schedulePaint();
    }).observe(canvas);`;

const iifeBootNew = `    let resizeFitRaf = 0;
    new ResizeObserver(() => {
      if (resizeFitRaf) cancelAnimationFrame(resizeFitRaf);
      resizeFitRaf = requestAnimationFrame(() => {
        resizeFitRaf = 0;
        if (mode === "3d") {
          view3d?.resize?.();
          view3d?.fit?.();
        } else {
          fit();
        }
      });
    }).observe(canvas);`;

const iife3dOld = `    const ro = new ResizeObserver(() => {
      if (active) resize();
    });
    ro.observe(el2);`;

const iife3dNew = `    const ro = new ResizeObserver(() => {
      if (!active) return;
      resize();
      applyFaceCamera(botFaceUp, !botFaceUp);
    });
    ro.observe(el2);`;

const board3dOld = `  const ro = new ResizeObserver(() => {
    if (active) resize()
  })
  ro.observe(el)`;

const board3dNew = `  const ro = new ResizeObserver(() => {
    if (!active) return
    resize()
    // 窗口变化后按上次 fit 框重对相机
    applyFaceCamera(botFaceUp, !botFaceUp)
  })
  ro.observe(el)`;

// 离线 PCB 没有可访问的本机服务，打开 Gerber 只放在在线版文件菜单中。
const openItem = "      { label: '打开', disabled: true },";
const exportGerber = "    if (action === 'export-gerber') return void exportGerberZip()";
patchOnce("webview/pcbViewConstants.js", openItem,
  openItem + "\n      { label: '打开 Gerber…', action: 'open-gerber' },", "'open-gerber'", "Gerber menu");
patchOnce("boot.js", exportGerber,
  "    if (action === 'open-gerber') return void window.open('/gerberview?' + new URLSearchParams({ theme, lang }), '_blank', 'noopener')\n" + exportGerber,
  "'open-gerber'", "Gerber viewer");

console.log("patch pcbview autofit-on-resize");
patchOnce("boot.js", bootOld, bootNew, "let resizeFitRaf = 0", "boot.js");
patchOnce(
  "viewer.iife.js",
  iifeBootOld,
  iifeBootNew,
  "let resizeFitRaf = 0;",
  "viewer.iife.js 2d"
);
patchOnce(
  "viewer.iife.js",
  iife3dOld,
  iife3dNew,
  "applyFaceCamera(botFaceUp, !botFaceUp)",
  "viewer.iife.js 3d"
);
patchOnce(
  "webview/board3dView.js",
  board3dOld,
  board3dNew,
  "applyFaceCamera(botFaceUp, !botFaceUp)",
  "board3dView.js"
);
