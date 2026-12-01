/**
 * HQSch 预览：/api/sch/scene + 左右 HQML 面板 + 深浅色 / 中英文切换。
 */
import { createSchPanels } from "./panels.js?v=20261201f";

const qs = new URLSearchParams(location.search);
const sessionId = (qs.get("session") || "").trim();
const boardPath = (qs.get("path") || "").trim();

const I18N = {
  zh: {
    notLoaded: "未加载",
    page: "页",
    fit: "适应",
    fitTitle: "适应窗口",
    reload: "刷新",
    reloadTitle: "重新加载",
    themeTitle: "切换深色/浅色",
    langTitle: "切换语言",
    themeLight: "浅色",
    themeDark: "深色",
    langZh: "中文",
    langEn: "EN",
    loading: "加载中…",
    loadFailed: "加载失败",
    missingQuery: "缺少 session= 或 path=",
    decompressUnsupported: "浏览器不支持 DecompressionStream，无法解压 scene gzip",
    emptyPages: "无可用页",
    statusLoading: "正在加载原理图…",
    statusOk: (n) => `就绪 · ${n} 页`,
    pageFallback: (i) => `第 ${i} 页`,
    propsTitle: "属性",
    hud: (fmt, pages, prims, groups, theme) =>
      `格式 ${fmt || "?"}\n页数 ${pages}\n图元 ${prims}\n组 ${groups}\n主题 ${theme}`,
  },
  en: {
    notLoaded: "Not loaded",
    page: "Page",
    fit: "Fit",
    fitTitle: "Fit to window",
    reload: "Reload",
    reloadTitle: "Reload scene",
    themeTitle: "Toggle light/dark",
    langTitle: "Switch language",
    themeLight: "Light",
    themeDark: "Dark",
    langZh: "中文",
    langEn: "EN",
    loading: "Loading…",
    loadFailed: "Load failed",
    missingQuery: "Missing session= or path=",
    decompressUnsupported: "DecompressionStream unavailable; cannot gunzip scene",
    emptyPages: "Empty pages",
    statusLoading: "Loading schematic…",
    statusOk: (n) => `OK · ${n} page(s)`,
    pageFallback: (i) => `Page ${i}`,
    propsTitle: "Properties",
    hud: (fmt, pages, prims, groups, theme) =>
      `fmt ${fmt || "?"}\npages ${pages}\nprims ${prims}\ngroups ${groups}\ntheme ${theme}`,
  },
};

const LS_THEME = "hqpcb-schview-theme";
const LS_LANG = "hqpcb-schview-lang";

function readPref(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v != null && v !== "" ? v : fallback;
  } catch (_) {
    return fallback;
  }
}

function writePref(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch (_) {}
}

function normalizeTheme(v) {
  const s = String(v || "").toLowerCase();
  return s === "dark" || s === "1" ? "dark" : "light";
}

function normalizeLang(v) {
  const s = String(v || "").toLowerCase();
  if (s === "en" || s === "en-us" || s === "english") return "en";
  return "zh";
}

let theme = normalizeTheme(qs.get("theme") || readPref(LS_THEME, "light"));
let lang = normalizeLang(qs.get("lang") || qs.get("locale") || readPref(LS_LANG, "zh"));

const canvas = document.getElementById("board");
const ctx = canvas.getContext("2d");
const titleEl = document.getElementById("title");
const hudEl = document.getElementById("hud");
const statusEl = document.getElementById("status");
const pageSel = document.getElementById("pageSel");
const btnTheme = document.getElementById("btnTheme");
const btnLang = document.getElementById("btnLang");

/** @type {{ fmt:string, path:string, theme?:string, pages: any[] }} */
let doc = { fmt: "sch-dto-1", path: "", pages: [] };
let pageIndex = 0;
let camera = { x: 0, y: 0, scale: 1 };
let dragging = false;
let lastPtr = { x: 0, y: 0 };
let ptrDown = { x: 0, y: 0, moved: false };
/** @type {number|null} */
let selectedGroupId = null;
/** @type {number|null} */
let selectedPinIndex = null;
/** @type {Record<string, boolean>} */
let selectFilters = {
  all: true,
  wire: false,
  netLabel: false,
  busEntry: false,
  pin: false,
  noConnect: false,
  component: false,
  power: false,
  offsheet: false,
  titleBlock: false,
  graphic: false,
  text: false,
  bus: false,
  sheet: false,
};
/** @type {{ style:string, electricalSnap:string, graphicSnap:string }} */
let gridOptions = {
  style: "line",
  electricalSnap: "1/1",
  graphicSnap: "1/1",
};
/** @type {ReturnType<typeof createSchPanels> | null} */
let schPanels = null;

function filterAllows(kind) {
  if (selectFilters.all) return true;
  return !!selectFilters[kind];
}

function selectPageIndex(i) {
  const n = Number(i) | 0;
  if (!doc.pages || !doc.pages.length) return;
  pageIndex = Math.max(0, Math.min(n, doc.pages.length - 1));
  pageSel.value = String(pageIndex);
  selectedGroupId = null;
  selectedPinIndex = null;
  schPanels?.showSelection?.(null);
  updateTitleHud();
  fit();
  schPanels?.refreshData?.();
}

function screenToWorld(sx, sy) {
  return {
    x: (sx - camera.x) / camera.scale,
    y: (sy - camera.y) / camera.scale,
  };
}

function groupBounds(page, gid) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of page.prims || []) {
    if ((p.groupId | 0) !== gid) continue;
    for (const pt of p.pts || []) {
      if (!pt) continue;
      minX = Math.min(minX, pt.x);
      minY = Math.min(minY, pt.y);
      maxX = Math.max(maxX, pt.x);
      maxY = Math.max(maxY, pt.y);
    }
  }
  if (!isFinite(minX)) return null;
  return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

function distPointSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-9) return Math.hypot(px - ax, py - ay);
  let t = ((px - ax) * dx + (py - ay) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function hitTestPin(wx, wy) {
  if (!filterAllows("pin")) return null;
  const page = currentPage();
  const tol = 8 / Math.max(0.001, camera.scale);
  /** @type {{ groupId:number, pinIndex:number, d:number }|null} */
  let best = null;
  for (const g of page.groups || []) {
    if (!g || g.kind !== "symbol") continue;
    const pins = g.pins || [];
    for (let i = 0; i < pins.length; i++) {
      const pin = pins[i];
      let d = Infinity;
      if (pin && pin.x != null && pin.y != null) {
        d = Math.hypot(wx - pin.x, wy - pin.y);
        if (pin.x0 != null && pin.y0 != null) {
          d = Math.min(d, distPointSeg(wx, wy, pin.x0, pin.y0, pin.x, pin.y));
        }
      } else {
        const c = (g.connPts || [])[i];
        if (!c) continue;
        d = Math.hypot(wx - c.x, wy - c.y);
      }
      if (d <= tol && (!best || d < best.d)) {
        best = { groupId: g.id, pinIndex: i, d };
      }
    }
  }
  return best;
}

function hitTestWire(wx, wy) {
  if (!filterAllows("wire")) return null;
  const page = currentPage();
  const tol = 6 / Math.max(0.001, camera.scale);
  /** @type {{ groupId:number, d:number }|null} */
  let best = null;
  for (const p of page.prims || []) {
    if (!p || (p.role !== "wire" && p.role !== "wireAlias")) continue;
    const pts = p.pts || [];
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      if (!a || !b) continue;
      const d = distPointSeg(wx, wy, a.x, a.y, b.x, b.y);
      if (d <= tol && (!best || d < best.d)) {
        best = { groupId: p.groupId | 0, d };
      }
    }
  }
  return best;
}

function hitTestSymbol(wx, wy) {
  const allowComp = filterAllows("component");
  const allowPower = filterAllows("power");
  if (!allowComp && !allowPower) return null;
  const page = currentPage();
  const pad = 6 / Math.max(0.001, camera.scale);
  /** @type {{ id:number, area:number }[]} */
  const hits = [];
  for (const g of page.groups || []) {
    if (!g || g.kind !== "symbol") continue;
    if (g.power) {
      if (!allowPower) continue;
    } else if (!allowComp) {
      continue;
    }
    const b = groupBounds(page, g.id);
    if (!b) continue;
    if (
      wx >= b.x - pad &&
      wx <= b.x + b.w + pad &&
      wy >= b.y - pad &&
      wy <= b.y + b.h + pad
    ) {
      hits.push({ id: g.id, area: Math.max(1, b.w * b.h) });
    }
  }
  if (!hits.length) return null;
  hits.sort((a, b) => a.area - b.area);
  return hits[0].id;
}

/**
 * @returns {{ kind:"pin"|"wire"|"symbol", groupId:number, pinIndex?:number }|null}
 */
function hitTest(wx, wy) {
  const pin = hitTestPin(wx, wy);
  if (pin) return { kind: "pin", groupId: pin.groupId, pinIndex: pin.pinIndex };
  const wire = hitTestWire(wx, wy);
  if (wire) return { kind: "wire", groupId: wire.groupId };
  const sid = hitTestSymbol(wx, wy);
  if (sid != null) return { kind: "symbol", groupId: sid };
  return null;
}

function findGroup(gid) {
  const page = currentPage();
  return (page.groups || []).find((g) => g && g.id === gid) || null;
}

function applySelection(gid, pinIndex) {
  selectedGroupId = gid == null || !isFinite(Number(gid)) ? null : Number(gid);
  selectedPinIndex =
    pinIndex == null || !isFinite(Number(pinIndex)) || Number(pinIndex) < 0
      ? null
      : Number(pinIndex);
  const g = selectedGroupId == null ? null : findGroup(selectedGroupId);
  schPanels?.showSelection?.(g, selectedPinIndex);
  const langZh = lang !== "en";
  if (g && selectedPinIndex != null) {
    const pin = (g.pins || [])[selectedPinIndex];
    const label = pin
      ? `${pin.number || ""}${pin.name ? " " + pin.name : ""}`.trim()
      : String(selectedPinIndex);
    setStatus(langZh ? `已选中管脚 ${label}` : `Selected pin ${label}`);
  } else if (g) {
    setStatus(
      langZh
        ? `已选中 ${g.title || g.value || g.id}`
        : `Selected ${g.title || g.value || g.id}`
    );
  }
  paint();
}

function selectSymbol(gid) {
  applySelection(gid, null);
}

function selectPin(args) {
  const gid = Number(args && args.groupId);
  const pinIndex = Number(args && args.pinIndex);
  if (!isFinite(gid) || gid < 0) return;
  applySelection(gid, pinIndex);
}

function setSelectFilters(args) {
  if (!args || typeof args !== "object") return;
  selectFilters = Object.assign({}, selectFilters, args);
}

function setGridOptions(args) {
  if (!args || typeof args !== "object") return;
  if (args.style != null) gridOptions.style = String(args.style);
  if (args.electricalSnap != null) {
    gridOptions.electricalSnap = String(args.electricalSnap);
  }
  if (args.graphicSnap != null) gridOptions.graphicSnap = String(args.graphicSnap);
  paint();
}

function gridPitch() {
  const base = 10;
  const snap = String(gridOptions.electricalSnap || "1/1");
  if (snap === "1/2") return base / 2;
  if (snap === "1/10") return base / 10;
  return base;
}

function t() {
  return I18N[lang] || I18N.zh;
}

function setStatus(msg) {
  statusEl.textContent = msg;
}

function setHud(text) {
  hudEl.textContent = text;
}

function applyChromeI18n() {
  document.documentElement.lang = lang === "en" ? "en" : "zh-CN";
  document.querySelectorAll("[data-i18n]").forEach((el) => {
    const key = el.getAttribute("data-i18n");
    const val = t()[key];
    if (typeof val === "string") el.textContent = val;
  });
  document.querySelectorAll("[data-i18n-title]").forEach((el) => {
    const key = el.getAttribute("data-i18n-title");
    const val = t()[key];
    if (typeof val === "string") el.title = val;
  });
  btnTheme.textContent = theme === "dark" ? t().themeDark : t().themeLight;
  btnLang.textContent = lang === "en" ? t().langEn : t().langZh;
}

function applyThemeChrome() {
  document.documentElement.setAttribute("data-theme", theme);
  btnTheme.textContent = theme === "dark" ? t().themeDark : t().themeLight;
}

function syncUrlPrefs() {
  const u = new URL(location.href);
  u.searchParams.set("theme", theme);
  u.searchParams.set("lang", lang);
  history.replaceState(null, "", u.toString());
}

function currentPage() {
  return (doc.pages && doc.pages[pageIndex]) || {
    title: "",
    box: null,
    prims: [],
    groups: [],
  };
}

function updateTitleHud() {
  const page = currentPage();
  const file = doc.path ? doc.path.split(/[/\\]/).pop() : "HQSch";
  titleEl.textContent = file + " · " + (page.title || "");
  setHud(
    t().hud(
      doc.fmt,
      (doc.pages && doc.pages.length) || 0,
      (page.prims && page.prims.length) || 0,
      (page.groups && page.groups.length) || 0,
      doc.theme || theme
    )
  );
}

async function readBodyBytes(res) {
  const buf = new Uint8Array(await res.arrayBuffer());
  const stillGzip = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
  if (!stillGzip) return buf;
  if (typeof DecompressionStream === "undefined") {
    throw new Error(t().decompressUnsupported);
  }
  const ds = new DecompressionStream("gzip");
  const stream = new Blob([buf]).stream().pipeThrough(ds);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function resize() {
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  canvas.width = Math.max(1, Math.floor(w * dpr));
  canvas.height = Math.max(1, Math.floor(h * dpr));
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  paint();
}

function fit() {
  const page = currentPage();
  const b = page.box || { x: 0, y: 0, w: 100, h: 100 };
  const bw = Math.max(1e-3, b.w);
  const bh = Math.max(1e-3, b.h);
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  const pad = 28;
  const sx = (w - pad * 2) / bw;
  const sy = (h - pad * 2) / bh;
  camera.scale = Math.max(0.05, Math.min(sx, sy));
  camera.x = w / 2 - (b.x + b.w / 2) * camera.scale;
  camera.y = h / 2 - (b.y + b.h / 2) * camera.scale;
  paint();
}

function worldToScreen(x, y) {
  return {
    x: camera.x + x * camera.scale,
    y: camera.y + y * camera.scale,
  };
}

function strokeWidth(logical) {
  return Math.max(1, (logical || 1.2) * Math.min(2.5, camera.scale * 0.08 + 0.6));
}

/**
 * COEP(require-corp) 下 data: URL 的 Image 可能不触发 onload；
 * 改为 base64 → Blob → createImageBitmap / ObjectURL。
 * @type {Map<string, { status:'loading'|'ok'|'err', bmp?: ImageBitmap, img?: HTMLImageElement }>}
 */
const imageCache = new Map();

function dataUrlToBytes(src) {
  const m = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/.exec(String(src || ""));
  if (!m) return null;
  const b64 = m[2] ? m[3] : null;
  if (!b64) return null;
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { mime: m[1] || "image/png", bytes };
}

function getImageEntry(src) {
  const key = String(src || "");
  if (!key) return null;
  let ent = imageCache.get(key);
  if (ent) return ent;
  ent = { status: "loading" };
  imageCache.set(key, ent);
  const parsed = dataUrlToBytes(key);
  if (!parsed) {
    ent.status = "err";
    return ent;
  }
  const blob = new Blob([parsed.bytes], { type: parsed.mime });
  const finishOk = (bmp, img) => {
    ent.bmp = bmp || undefined;
    ent.img = img || undefined;
    ent.status = "ok";
    paint();
  };
  if (typeof createImageBitmap === "function") {
    createImageBitmap(blob)
      .then((bmp) => finishOk(bmp, null))
      .catch(() => {
        const url = URL.createObjectURL(blob);
        const img = new Image();
        img.onload = () => {
          URL.revokeObjectURL(url);
          finishOk(null, img);
        };
        img.onerror = () => {
          URL.revokeObjectURL(url);
          ent.status = "err";
        };
        img.src = url;
      });
  } else {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      finishOk(null, img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      ent.status = "err";
    };
    img.src = url;
  }
  return ent;
}

function paintPrim(p) {
  const color = p.color || (theme === "dark" ? "#78b4e6" : "#286ec8");
  const pts = p.pts || [];
  if (p.kind === "line" && pts.length >= 2) {
    const a = worldToScreen(pts[0].x, pts[0].y);
    const b = worldToScreen(pts[1].x, pts[1].y);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.strokeStyle = color;
    ctx.lineWidth = strokeWidth(p.width);
    ctx.lineCap = "round";
    ctx.stroke();
    return;
  }
  if (p.kind === "rect" && pts.length >= 2) {
    const a = worldToScreen(pts[0].x, pts[0].y);
    const b = worldToScreen(pts[1].x, pts[1].y);
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    const w = Math.abs(b.x - a.x);
    const h = Math.abs(b.y - a.y);
    if (p.filled) {
      ctx.fillStyle = color + "33";
      ctx.fillRect(x, y, w, h);
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = strokeWidth(p.width);
    ctx.strokeRect(x, y, w, h);
    return;
  }
  if (p.kind === "ellipse" && pts.length >= 2) {
    const a = worldToScreen(pts[0].x, pts[0].y);
    const b = worldToScreen(pts[1].x, pts[1].y);
    const cx = (a.x + b.x) / 2;
    const cy = (a.y + b.y) / 2;
    const rx = Math.abs(b.x - a.x) / 2;
    const ry = Math.abs(b.y - a.y) / 2;
    ctx.beginPath();
    ctx.ellipse(cx, cy, Math.max(0.5, rx), Math.max(0.5, ry), 0, 0, Math.PI * 2);
    ctx.strokeStyle = color;
    ctx.lineWidth = strokeWidth(p.width);
    ctx.stroke();
    return;
  }
  if (p.kind === "poly" && pts.length >= 2) {
    ctx.beginPath();
    const p0 = worldToScreen(pts[0].x, pts[0].y);
    ctx.moveTo(p0.x, p0.y);
    for (let i = 1; i < pts.length; i++) {
      const q = worldToScreen(pts[i].x, pts[i].y);
      ctx.lineTo(q.x, q.y);
    }
    if (p.closed) ctx.closePath();
    ctx.strokeStyle = color;
    ctx.lineWidth = strokeWidth(p.width);
    ctx.stroke();
    return;
  }
  if (p.kind === "dot" && pts.length >= 1) {
    const c = worldToScreen(pts[0].x, pts[0].y);
    const r = Math.max(2, strokeWidth(p.width || 1.5));
    ctx.beginPath();
    ctx.arc(c.x, c.y, r, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
    return;
  }
  if (p.kind === "image" && pts.length >= 2 && p.imageSrc) {
    const a = worldToScreen(pts[0].x, pts[0].y);
    const b = worldToScreen(pts[1].x, pts[1].y);
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    const w = Math.max(1, Math.abs(b.x - a.x));
    const h = Math.max(1, Math.abs(b.y - a.y));
    const ent = getImageEntry(p.imageSrc);
    if (ent && ent.status === "ok") {
      const drawable = ent.bmp || ent.img;
      if (drawable) ctx.drawImage(drawable, x, y, w, h);
    }
    return;
  }
  if (p.kind === "text" && pts.length >= 1 && p.text) {
    const c = worldToScreen(pts[0].x, pts[0].y);
    // fontHt 为设计 mil；与几何同乘 camera.scale，不再 /8 压小。
    const ht = Math.max(1, (p.fontHt > 0 ? p.fontHt : 8) * camera.scale);
    ctx.fillStyle = color || (theme === "dark" ? "#e6e6e6" : "#141414");
    ctx.font = ht + "px IBM Plex Sans, sans-serif";
    const align = p.textAlign === "center" || p.textAlign === "right" ? p.textAlign : "left";
    const baseline =
      p.textBaseline === "top" || p.textBaseline === "middle" || p.textBaseline === "alphabetic"
        ? p.textBaseline
        : "alphabetic";
    ctx.textAlign = align;
    ctx.textBaseline = baseline;
    ctx.fillText(String(p.text), c.x, c.y);
  }
}

function paintGrid(page) {
  const style = String(gridOptions.style || "line");
  if (style === "none") return;
  const box = page.box;
  if (!box || !(box.w > 0) || !(box.h > 0)) return;
  let pitch = gridPitch();
  while (pitch * camera.scale < 6) pitch *= 2;
  if (!(pitch > 0)) return;
  const tl = screenToWorld(0, 0);
  const br = screenToWorld(canvas.clientWidth, canvas.clientHeight);
  const minX = Math.max(box.x, Math.min(tl.x, br.x));
  const maxX = Math.min(box.x + box.w, Math.max(tl.x, br.x));
  const minY = Math.max(box.y, Math.min(tl.y, br.y));
  const maxY = Math.min(box.y + box.h, Math.max(tl.y, br.y));
  if (!(maxX > minX) || !(maxY > minY)) return;
  const x0 = Math.ceil(minX / pitch) * pitch;
  const y0 = Math.ceil(minY / pitch) * pitch;
  const color = theme === "dark" ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.12)";
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 1;
  if (style === "dot") {
    for (let x = x0; x <= maxX + 1e-6; x += pitch) {
      for (let y = y0; y <= maxY + 1e-6; y += pitch) {
        const s = worldToScreen(x, y);
        ctx.fillRect(s.x - 0.75, s.y - 0.75, 1.5, 1.5);
      }
    }
  } else {
    for (let x = x0; x <= maxX + 1e-6; x += pitch) {
      const a = worldToScreen(x, minY);
      const b = worldToScreen(x, maxY);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
    for (let y = y0; y <= maxY + 1e-6; y += pitch) {
      const a = worldToScreen(minX, y);
      const b = worldToScreen(maxX, y);
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
  }
  ctx.restore();
}

function paintSelection(page) {
  if (selectedGroupId == null) return;
  const g = findGroup(selectedGroupId);
  if (selectedPinIndex != null && g && Array.isArray(g.pins)) {
    const pin = g.pins[selectedPinIndex];
    let hx = null;
    let hy = null;
    if (pin && pin.x != null && pin.y != null) {
      hx = pin.x;
      hy = pin.y;
    } else if (g.connPts && g.connPts[selectedPinIndex]) {
      hx = g.connPts[selectedPinIndex].x;
      hy = g.connPts[selectedPinIndex].y;
    }
    if (hx != null && hy != null) {
      const s = worldToScreen(hx, hy);
      ctx.save();
      ctx.strokeStyle = "#e6c84a";
      ctx.fillStyle = "rgba(230, 200, 74, 0.35)";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(s.x, s.y, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      if (pin && pin.x0 != null && pin.y0 != null) {
        const a = worldToScreen(pin.x0, pin.y0);
        const b = worldToScreen(pin.x, pin.y);
        ctx.setLineDash([]);
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      }
      ctx.restore();
      return;
    }
  }
  const b = groupBounds(page, selectedGroupId);
  if (!b) return;
  const a = worldToScreen(b.x, b.y);
  const c = worldToScreen(b.x + b.w, b.y + b.h);
  const x = Math.min(a.x, c.x) - 4;
  const y = Math.min(a.y, c.y) - 4;
  const ww = Math.abs(c.x - a.x) + 8;
  const hh = Math.abs(c.y - a.y) + 8;
  ctx.save();
  ctx.strokeStyle = "#e6c84a";
  ctx.lineWidth = 2;
  ctx.setLineDash([6, 4]);
  ctx.strokeRect(x, y, ww, hh);
  ctx.fillStyle = "rgba(230, 200, 74, 0.12)";
  ctx.fillRect(x, y, ww, hh);
  ctx.restore();
}

function paint() {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  ctx.clearRect(0, 0, w, h);
  const page = currentPage();
  paintGrid(page);
  for (const p of page.prims || []) paintPrim(p);
  paintSelection(page);
}

function fillPageSelect() {
  pageSel.innerHTML = "";
  (doc.pages || []).forEach((pg, i) => {
    const opt = document.createElement("option");
    opt.value = String(i);
    opt.textContent = pg.title || t().pageFallback(i + 1);
    pageSel.appendChild(opt);
  });
  pageSel.value = String(pageIndex);
}

async function loadScene() {
  const params = new URLSearchParams();
  if (sessionId) params.set("session", sessionId);
  else if (boardPath) params.set("path", boardPath);
  else throw new Error(t().missingQuery);
  params.set("theme", theme);

  setStatus(t().statusLoading);
  const res = await fetch("/api/sch/scene?" + params.toString());
  if (!res.ok) {
    throw new Error("scene HTTP " + res.status + " " + (await res.text()));
  }
  const bytes = await readBodyBytes(res);
  const text = new TextDecoder("utf-8").decode(bytes);
  doc = JSON.parse(text);
  if (!doc.pages || !doc.pages.length) throw new Error(t().emptyPages);
  pageIndex = Math.min(pageIndex, doc.pages.length - 1);
  imageCache.clear();
  // 预热图框 bitmap，避免首帧空白
  for (const pg of doc.pages || []) {
    for (const p of pg.prims || []) {
      if (p && p.kind === "image" && p.imageSrc) getImageEntry(p.imageSrc);
    }
  }
  fillPageSelect();
  updateTitleHud();
  setStatus(t().statusOk(doc.pages.length));
  fit();
  schPanels?.refreshData?.();
}

function setTheme(next) {
  theme = normalizeTheme(next);
  writePref(LS_THEME, theme);
  applyThemeChrome();
  syncUrlPrefs();
  loadScene()
    .then(() => schPanels?.start?.())
    .catch((e) => {
      setStatus(String(e && e.message ? e.message : e));
    });
}

function setLang(next) {
  lang = normalizeLang(next);
  writePref(LS_LANG, lang);
  applyChromeI18n();
  fillPageSelect();
  if (doc.pages && doc.pages.length) {
    updateTitleHud();
    setStatus(t().statusOk(doc.pages.length));
  }
  syncUrlPrefs();
  schPanels?.start?.().catch(() => {});
}

pageSel.addEventListener("change", () => {
  selectPageIndex(Number(pageSel.value) | 0);
});

document.getElementById("btnFit").addEventListener("click", fit);
document.getElementById("btnReload").addEventListener("click", () => {
  loadScene().catch((e) => {
    setStatus(String(e && e.message ? e.message : e));
  });
});
btnTheme.addEventListener("click", () => {
  setTheme(theme === "dark" ? "light" : "dark");
});
btnLang.addEventListener("click", () => {
  setLang(lang === "zh" ? "en" : "zh");
});

canvas.addEventListener("pointerdown", (ev) => {
  dragging = true;
  ptrDown = { x: ev.clientX, y: ev.clientY, moved: false };
  canvas.classList.add("dragging");
  lastPtr = { x: ev.clientX, y: ev.clientY };
  canvas.setPointerCapture(ev.pointerId);
});
canvas.addEventListener("pointermove", (ev) => {
  if (!dragging) return;
  const dx = ev.clientX - lastPtr.x;
  const dy = ev.clientY - lastPtr.y;
  if (Math.abs(ev.clientX - ptrDown.x) + Math.abs(ev.clientY - ptrDown.y) > 4) {
    ptrDown.moved = true;
  }
  lastPtr = { x: ev.clientX, y: ev.clientY };
  camera.x += dx;
  camera.y += dy;
  paint();
});
canvas.addEventListener("pointerup", (ev) => {
  const wasDrag = ptrDown.moved;
  dragging = false;
  canvas.classList.remove("dragging");
  if (wasDrag) return;
  const rect = canvas.getBoundingClientRect();
  const sx = ev.clientX - rect.left;
  const sy = ev.clientY - rect.top;
  const wpt = screenToWorld(sx, sy);
  const hit = hitTest(wpt.x, wpt.y);
  if (!hit) {
    applySelection(null, null);
    return;
  }
  if (hit.kind === "pin") {
    applySelection(hit.groupId, hit.pinIndex);
  } else {
    applySelection(hit.groupId, null);
  }
});
canvas.addEventListener(
  "wheel",
  (ev) => {
    ev.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const mx = ev.clientX - rect.left;
    const my = ev.clientY - rect.top;
    const before = {
      x: (mx - camera.x) / camera.scale,
      y: (my - camera.y) / camera.scale,
    };
    const factor = ev.deltaY > 0 ? 0.9 : 1.1;
    camera.scale = Math.max(0.02, Math.min(40, camera.scale * factor));
    camera.x = mx - before.x * camera.scale;
    camera.y = my - before.y * camera.scale;
    paint();
  },
  { passive: false }
);

window.addEventListener("resize", resize);
applyThemeChrome();
applyChromeI18n();
syncUrlPrefs();
resize();

schPanels = createSchPanels({
  getDoc: () => doc,
  getPageIndex: () => pageIndex,
  setPageIndex: selectPageIndex,
  selectSymbol,
  selectPin,
  setSelectFilters,
  setGridOptions,
  getTheme: () => theme,
  getLang: () => lang,
  setStatus,
});

loadScene()
  .then(() => schPanels.start())
  .catch((e) => {
    setStatus(String(e && e.message ? e.message : e));
    setHud(t().loadFailed);
  });
