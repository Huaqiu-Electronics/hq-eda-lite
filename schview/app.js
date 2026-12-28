/**
 * HQSch 预览：/api/sch/scene + 左右 HQML 面板 + 深浅色 / 中英文切换。
 */
import { createSchPanels } from "./panels.js?v=selection-2";
import { saveSchView, readSchView } from "./viewState.js";
import {
  PIN_CONNECT_TOL,
  parseNonNegInt,
  parseNonNegNumber,
  normalizeGroupIds,
  distPointSeg,
  isFinitePoint,
  groupBounds,
  pinBounds,
  groupTargetBounds,
  netBounds,
  focusBoundsInView,
  buildPageNetIndex,
  resolveNetSelection,
} from "./interaction.js";

const qs = new URLSearchParams(location.search);
const sessionId = (qs.get("session") || "").trim();
const boardPath = (qs.get("path") || "").trim();
const viewKey = qs.get("viewKey") || sessionId;

const I18N = {
  zh: {
    brand: "华秋EDA",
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
    brand: "Huaqiu EDA",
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
/** @type {""|"pan"|"box"} */
let dragMode = "";
let spacePan = false;
let lastPtr = { x: 0, y: 0 };
let ptrDown = { x: 0, y: 0, sx: 0, sy: 0, moved: false };
/** @type {{ active:boolean, x:number, y:number, w:number, h:number, contain:boolean }} */
let selectBand = { active: false, x: 0, y: 0, w: 0, h: 0, contain: false };
const DRAG_THRESH_PX = 4;
/** @type {number|null} */
let selectedGroupId = null;
/** @type {number[]} */
let selectedGroupIds = [];
/** @type {number|null} */
let selectedPinIndex = null;
/** @type {{ id:string, netKey:string, netName:string, groupIds:number[], pinRefs:any[] }|null} */
let selectedNet = null;
/** @type {string} */
let selectedNetNodeId = "";
/** @type {Record<string, boolean>} */
let selectFilters = {
  all: true,
  wire: true,
  netLabel: true,
  busEntry: true,
  pin: true,
  noConnect: true,
  component: true,
  power: true,
  offsheet: true,
  titleBlock: true,
  graphic: true,
  text: true,
  bus: true,
  sheet: true,
};
/** @type {{ style:string, graphicSnap:string }} */
let gridOptions = {
  style: "line",
  graphicSnap: "1/1",
};
/** @type {ReturnType<typeof createSchPanels> | null} */
let schPanels = null;

function filterAllows(kind) {
  if (selectFilters.all) return true;
  return !!selectFilters[kind];
}

// DSH tears down inactive preview iframes. Persist before the iframe disappears:
// an unload event is not guaranteed when switching document tabs.
function rememberView() {
  if (!sessionId || window.parent === window) return;
  try {
    saveSchView(window.sessionStorage, viewKey, doc.pages, pageIndex, camera, canvas.clientWidth, canvas.clientHeight);
  } catch { /* Storage may be disabled for embedded frames. */ }
}

// Commands from the session-bound DSH channel only change the viewport.
// Resolve the target before switching sheets so misses leave the old view intact.
function controlSchematic({ action, page, reference, pinNumber, net }) {
  const pages = doc?.pages;
  if (!pages?.length) return { status: "unavailable" };
  if (page != null && (!Number.isSafeInteger(page) || page < 1 || page > pages.length))
    return { status: "not_found" };
  if (action === "showPage" && page != null) selectPageIndex(page - 1);
  else if (action === "fit") { fit(); rememberView(); }
  else if (action === "clear") applySelection(null, null);
  else if (action === "locate") {
    const matches = [];
    const eq = (v, q) => String(v ?? "").trim().toUpperCase() === String(q).trim().toUpperCase();
    for (const [i, sheet] of pages.entries()) {
      if (page != null && i !== page - 1) continue;
      const groups = sheet.groups || [];
      if (net) {
        const names = new Set(groups.filter(g => g.kind === "wire" && eq(g.title, net)).map(g => g.title.trim()));
        for (const name of names) matches.push({ i, name });
      } else if (reference) {
        for (const g of groups) {
          if (g.kind !== "symbol" || !eq(g.title, reference)) continue;
          if (pinNumber == null) matches.push({ i, id: g.id });
          else (g.pins || []).forEach((pin, index) => {
            if (eq(pin.number, pinNumber)) matches.push({ i, id: g.id, index });
          });
        }
      }
    }
    if (!matches.length) return { status: "not_found" };
    if (matches.length > 1) return { status: "ambiguous", pages: [...new Set(matches.map(m => m.i + 1))].slice(0, 40) };
    const target = matches[0];
    if (target.i !== pageIndex) selectPageIndex(target.i);
    if (target.name) selectNet({ netName: target.name });
    else if (target.index != null) selectPin({ groupId: target.id, pinIndex: target.index });
    else selectSymbol(target.id);
    if (target.name ? selectedNet?.netName !== target.name :
        selectedGroupId !== target.id || selectedPinIndex !== (target.index ?? null))
      return { status: "unavailable" };
  } else return { status: "unavailable" };
  return { status: "ok", page: pageIndex + 1, count: selectedGroupIds.length };
}

const publishDrawing = window.bindDrawingContext?.("schematic",
  () => ({ pages: doc.pages, index: pageIndex, ids: selectedGroupIds, pinIndex: selectedPinIndex }),
  ids => applySelection(selectedGroupIds.filter(id => ids.has(String(id))), selectedPinIndex),
  controlSchematic
);

/**
 * @param {number} i
 * @param {{ keepSelection?: boolean }} [opts]
 * @returns {boolean} 是否换页
 */
function ensurePage(i, opts) {
  const keepSelection = !!(opts && opts.keepSelection);
  const n = Number(i) | 0;
  if (!doc.pages || !doc.pages.length) return false;
  const next = Math.max(0, Math.min(n, doc.pages.length - 1));
  const changed = next !== pageIndex;
  if (!changed && keepSelection) return false;
  pageIndex = next;
  if (pageSel) pageSel.value = String(pageIndex);
  if (!keepSelection) {
    selectedGroupId = null;
    selectedGroupIds = [];
    selectedPinIndex = null;
    selectedNet = null;
    selectedNetNodeId = "";
    publishDrawing?.();
    schPanels?.showSelection?.(null);
  }
  updateTitleHud();
  if (changed) fit();
  rememberView();
  schPanels?.syncPageChrome?.();
  return changed;
}

function selectPageIndex(i) {
  if (!ensurePage(i, { keepSelection: false })) paint();
}

function screenToWorld(sx, sy) {
  return {
    x: (sx - camera.x) / camera.scale,
    y: (sy - camera.y) / camera.scale,
  };
}

function pageFitScale() {
  const page = currentPage();
  const b = page && page.box;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!b || !(b.w > 0) || !(b.h > 0) || !(w > 0) || !(h > 0)) return 0;
  const pad = 28;
  const sx = (w - pad * 2) / Math.max(1e-3, b.w);
  const sy = (h - pad * 2) / Math.max(1e-3, b.h);
  return Math.max(0.05, Math.min(sx, sy));
}

function focusTargetBounds(bounds, opts) {
  if (!bounds) return false;
  const res = focusBoundsInView(
    camera,
    bounds,
    canvas.clientWidth,
    canvas.clientHeight,
    opts
  );
  if (res.changed) {
    camera = res.camera;
    rememberView();
  }
  return res.changed;
}

/**
 * @param {string|number|null|undefined} type
 * @returns {boolean}
 */
function isPowerPinType(type) {
  const s = String(type || "").trim().toLowerCase();
  return s === "power" || s === "7";
}

/** 纸面上的电源/离页/端口符号。其管脚按 canvas STATE_SYMBOL_INST 画未连接框，不因 Power 类型跳过。 */
function isPlacedSymbol(g) {
  const k = g && g.symbolKind;
  return k === "power" || k === "offpage" || k === "port";
}

/**
 * 收集已接到导线端点/线段或其他管脚热点的 pin 键：`${groupId}:${pinIndex}`。
 * @param {any} page
 * @returns {Set<string>}
 */
function buildConnectedPinKeys(page) {
  /** @type {Set<string>} */
  const connected = new Set();
  const tol = PIN_CONNECT_TOL;
  /** @type {{ gid:number, i:number, x:number, y:number }[]} */
  const pins = [];
  for (const g of page.groups || []) {
    if (!g || g.kind !== "symbol") continue;
    const list = g.pins || [];
    for (let i = 0; i < list.length; i++) {
      const pin = list[i];
      if (!pin || pin.x == null || pin.y == null) continue;
      pins.push({ gid: g.id, i, x: Number(pin.x), y: Number(pin.y) });
    }
  }
  /** @type {{ x:number, y:number, gid:number }[]} */
  const hotPts = [];
  /** @type {{ a:{x:number,y:number}, b:{x:number,y:number} }[]} */
  const wireSegs = [];
  for (const g of page.groups || []) {
    if (!g) continue;
    if (g.kind === "wire") {
      const cps = g.connPts || [];
      for (const c of cps) {
        if (c && c.x != null && c.y != null) hotPts.push({ x: c.x, y: c.y, gid: g.id });
      }
      if (cps.length >= 2 && cps[0] && cps[1]) {
        wireSegs.push({ a: cps[0], b: cps[1] });
      }
    } else if (g.power && Array.isArray(g.connPts)) {
      for (const c of g.connPts) {
        if (c && c.x != null && c.y != null) hotPts.push({ x: c.x, y: c.y, gid: g.id });
      }
    }
  }
  for (const pin of pins) {
    const key = pin.gid + ":" + pin.i;
    for (const h of hotPts) {
      // 符号自己的热点不能把自己判成已连接，否则电源符号永远不画框。
      if (h.gid === pin.gid) continue;
      if (Math.hypot(pin.x - h.x, pin.y - h.y) <= tol) {
        connected.add(key);
        break;
      }
    }
    if (connected.has(key)) continue;
    for (const seg of wireSegs) {
      if (distPointSeg(pin.x, pin.y, seg.a.x, seg.a.y, seg.b.x, seg.b.y) <= tol) {
        connected.add(key);
        break;
      }
    }
  }
  for (let i = 0; i < pins.length; i++) {
    for (let j = i + 1; j < pins.length; j++) {
      const a = pins[i];
      const b = pins[j];
      if (Math.hypot(a.x - b.x, a.y - b.y) <= tol) {
        connected.add(a.gid + ":" + a.i);
        connected.add(b.gid + ":" + b.i);
      }
    }
  }
  return connected;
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

/**
 * @param {number[]|number|null|undefined} gids
 * @param {number|null|undefined} pinIndex
 * @param {string} [statusTag]
 * @param {{ net?:any|null, netNodeId?:string }} [opts]
 */
function applySelection(gids, pinIndex, statusTag, opts) {
  selectedGroupIds = normalizeGroupIds(gids);
  selectedGroupId = selectedGroupIds.length ? selectedGroupIds[0] : null;
  const nextNet = opts && opts.net ? opts.net : null;
  selectedNet = nextNet;
  const g = selectedGroupId == null ? null : findGroup(selectedGroupId);
  const parsedPin = parseNonNegInt(pinIndex);
  selectedPinIndex =
    !selectedNet &&
    selectedGroupIds.length === 1 &&
    g &&
    parsedPin != null &&
    Array.isArray(g.pins) &&
    parsedPin < g.pins.length
      ? parsedPin
      : null;
  selectedNetNodeId = selectedNet
    ? String(selectedNet.id || "")
    : selectedPinIndex != null && opts && opts.netNodeId
      ? String(opts.netNodeId)
      : "";
  publishDrawing?.();
  schPanels?.showSelection?.(
    selectedNet ? null : g,
    selectedPinIndex,
    selectedNet
      ? { net: selectedNet }
      : selectedNetNodeId
        ? { netNodeId: selectedNetNodeId }
        : undefined
  );
  const langZh = lang !== "en";
  if (selectedNet) {
    const wc = selectedGroupIds.length;
    setStatus(
      langZh
        ? `已选中网络 ${selectedNet.netName}（${wc} 段导线）`
        : `Selected net ${selectedNet.netName} (${wc} wire(s))`
    );
  } else if (selectedGroupIds.length > 1) {
    const tag = statusTag || (langZh ? "框选" : "Box");
    setStatus(
      langZh
        ? `${tag}：${selectedGroupIds.length} 个对象`
        : `${tag}: ${selectedGroupIds.length} object(s)`
    );
  } else if (g && selectedPinIndex != null) {
    const pin = (g.pins || [])[selectedPinIndex];
    const label = pin
      ? `${pin.number != null && String(pin.number).trim() !== "" ? pin.number : selectedPinIndex + 1}${pin.name ? " " + pin.name : ""}`.trim()
      : String(selectedPinIndex);
    setStatus(langZh ? `已选中管脚 ${label}` : `Selected pin ${label}`);
  } else if (g) {
    setStatus(
      langZh
        ? `已选中 ${g.title || g.value || g.id}`
        : `Selected ${g.title || g.value || g.id}`
    );
  } else {
    setStatus(langZh ? "未选中" : "Nothing selected");
  }
  paint();
}

function getSelectionState() {
  if (selectedNet) {
    return {
      group: null,
      pinIndex: null,
      net: selectedNet,
      netNodeId: selectedNet.id || "",
    };
  }
  if (selectedGroupId == null) return null;
  const g = findGroup(selectedGroupId);
  if (!g) return null;
  return {
    group: g,
    pinIndex: selectedPinIndex,
    net: null,
    netNodeId: selectedNetNodeId || "",
  };
}

function syncSelectionToPanels() {
  const st = getSelectionState();
  if (!st) {
    schPanels?.showSelection?.(null);
    return;
  }
  schPanels?.showSelection?.(
    st.net ? null : st.group,
    st.pinIndex,
    st.net
      ? { net: st.net }
      : st.netNodeId
        ? { netNodeId: st.netNodeId }
        : undefined
  );
}

function rectsOverlap(a, b) {
  return !(
    a.x + a.w < b.x ||
    b.x + b.w < a.x ||
    a.y + a.h < b.y ||
    b.y + b.h < a.y
  );
}

function rectContains(outer, inner) {
  return (
    outer.x <= inner.x &&
    outer.y <= inner.y &&
    outer.x + outer.w >= inner.x + inner.w &&
    outer.y + outer.h >= inner.y + inner.h
  );
}

/**
 * @param {number} wx1
 * @param {number} wy1
 * @param {number} wx2
 * @param {number} wy2
 * @param {"intersect"|"contain"} mode
 * @returns {number[]}
 */
function pickInRect(wx1, wy1, wx2, wy2, mode) {
  const page = currentPage();
  const box = {
    x: Math.min(wx1, wx2),
    y: Math.min(wy1, wy2),
    w: Math.abs(wx2 - wx1),
    h: Math.abs(wy2 - wy1),
  };
  if (!(box.w > 0) || !(box.h > 0)) return [];
  const allowComp = filterAllows("component");
  const allowPower = filterAllows("power");
  const allowWire = filterAllows("wire");
  /** @type {number[]} */
  const hits = [];
  const seen = new Set();
  for (const g of page.groups || []) {
    if (!g) continue;
    if (g.kind === "wire") {
      if (!allowWire) continue;
    } else if (g.kind === "symbol") {
      if (g.power) {
        if (!allowPower) continue;
      } else if (!allowComp) {
        continue;
      }
    } else if (!selectFilters.all) {
      continue;
    }
    const b = groupBounds(page, g.id);
    if (!b || !(b.w >= 0) || !(b.h >= 0)) continue;
    const ok =
      mode === "contain" ? rectContains(box, b) : rectsOverlap(box, b);
    if (!ok || seen.has(g.id)) continue;
    seen.add(g.id);
    hits.push(g.id);
  }
  return hits;
}

function locatePage(args) {
  const index = parseNonNegInt(args?.pageIndex);
  if (index != null && index !== pageIndex && index < doc.pages.length) {
    ensurePage(index, { keepSelection: true });
  }
}

function selectSymbol(gid, args) {
  locatePage(args);
  const id = parseNonNegNumber(gid);
  if (id == null) return;
  const g = findGroup(id);
  if (!g) return;
  focusTargetBounds(groupTargetBounds(currentPage(), g));
  applySelection(id, null);
}

function selectPin(args) {
  locatePage(args);
  const gid = parseNonNegNumber(args && args.groupId);
  const pinIdx = parseNonNegInt(args && args.pinIndex);
  if (gid == null || pinIdx == null) return;
  const page = currentPage();
  const g = findGroup(gid);
  if (!g || !Array.isArray(g.pins) || pinIdx >= g.pins.length) return;
  let validNetNodeId = "";
  if (args && args.netNodeId) {
    const netIdx = buildPageNetIndex(page, PIN_CONNECT_TOL);
    const info = netIdx.netPinById.get(String(args.netNodeId));
    if (info && info.groupId === gid && info.pinIndex === pinIdx) {
      validNetNodeId = info.netNodeId;
    }
  }
  const target = pinBounds(g, pinIdx) || groupTargetBounds(page, g);
  focusTargetBounds(target, { desiredFraction: 0.16, minScale: pageFitScale() });
  applySelection(gid, pinIdx, undefined, { netNodeId: validNetNodeId });
}

function selectNet(args) {
  locatePage(args);
  const page = currentPage();
  const netIdx = buildPageNetIndex(page, PIN_CONNECT_TOL);
  const net = resolveNetSelection(page, args, netIdx);
  if (!net || !net.groupIds.length) return;
  const target = netBounds(page, net.groupIds, net.pinRefs);
  focusTargetBounds(target, { desiredFraction: 0.5 });
  applySelection(net.groupIds, null, undefined, { net });
}

function setSelectFilters(args) {
  if (!args || typeof args !== "object") return;
  selectFilters = Object.assign({}, selectFilters, args);
}

function setGridOptions(args) {
  if (!args || typeof args !== "object") return;
  if (args.style != null) gridOptions.style = String(args.style);
  if (args.graphicSnap != null) gridOptions.graphicSnap = String(args.graphicSnap);
  paint();
}

function gridPitch() {
  const base = 10;
  const snap = String(gridOptions.graphicSnap || "1/1");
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

/** 壳层 token：内联写到 <html>，避免 Safari 在系统深色下仍吃 prefers-color-scheme / 旧 CSS。 */
function themeChromeVars(th) {
  const light = th !== "dark";
  return light
    ? {
        "--bg": "#f4f6f8",
        "--panel": "#ffffff",
        "--panel-2": "#eef2f7",
        "--line": "#d5dde8",
        "--text": "#1a2332",
        "--muted": "#5a6a7e",
        "--accent": "#2f6fed",
        "--canvas": "#fafbfc",
        "--hud-bg": "rgba(255, 255, 255, 0.92)",
        "--bar-grad-top": "#eef2f7",
        "--status-bg": "#e8ecf2",
        "--control-bg": "#ffffff",
        "--hq-color-scheme": "light",
        "--hq-bg": "#ffffff",
        "--hq-panel-bg": "rgb(222, 228, 240)",
        "--hq-surface": "#ffffff",
        "--hq-border": "#d5dde8",
        "--hq-text": "#1a2332",
        "--hq-text-secondary": "#5a6a7e",
        "--hq-tab-bg": "#d1d8e8",
        "--hq-tab-text": "#202020",
        "--hq-tab-selected-bg": "#3295e6",
        "--hq-tab-selected-text": "#ffffff",
        "--hq-control-hover-bg": "#b6d7f2",
        "--hqml-button-selected-color": "#ffffff",
      }
    : {
        "--bg": "#0e1116",
        "--panel": "#161b22",
        "--panel-2": "#1a212b",
        "--line": "#2a3340",
        "--text": "#e7eef7",
        "--muted": "#8b9bb0",
        "--accent": "#3d9cf0",
        "--canvas": "#12171e",
        "--hud-bg": "rgba(22, 27, 34, 0.92)",
        "--bar-grad-top": "#1a212b",
        "--status-bg": "#12171e",
        "--control-bg": "#10151c",
        "--hq-color-scheme": "dark",
        "--hq-bg": "#1e1e1e",
        "--hq-panel-bg": "#000000",
        "--hq-surface": "#2a2f36",
        "--hq-border": "#3a424e",
        "--hq-text": "#e7eef7",
        "--hq-text-secondary": "#8b9bb0",
        "--hq-tab-bg": "#2a2f36",
        "--hq-tab-text": "#c9d3de",
        "--hq-tab-selected-bg": "#2f8ed8",
        "--hq-tab-selected-text": "#ffffff",
        "--hq-control-hover-bg": "#3a424e",
        "--hqml-button-selected-color": "#ffffff",
      };
}

function applyThemeChrome() {
  const root = document.documentElement;
  root.setAttribute("data-theme", theme);
  // Safari：only 阻止系统深色强行改页面配色；再内联 token，不依赖选择器胜出。
  root.style.colorScheme = theme === "dark" ? "only dark" : "only light";
  const vars = themeChromeVars(theme);
  for (const [k, v] of Object.entries(vars)) root.style.setProperty(k, v);
  if (document.body) {
    document.body.style.background = vars["--bg"];
    document.body.style.color = vars["--text"];
  }
  const stage = document.querySelector(".stage");
  if (stage) stage.style.background = vars["--canvas"];
  document.querySelectorAll(".web-hqml-root").forEach((el) => {
    el.dataset.theme = theme;
  });
  try {
    let meta = document.querySelector('meta[name="color-scheme"]');
    if (!meta) {
      meta = document.createElement("meta");
      meta.setAttribute("name", "color-scheme");
      document.head.appendChild(meta);
    }
    // 只声明当前主题，避免 Safari 当成 light dark 双支持后跟系统深色。
    meta.setAttribute("content", theme);
  } catch (_) {}
  btnTheme.textContent = theme === "dark" ? t().themeDark : t().themeLight;
}

function syncUrlPrefs() {
  try {
    const u = new URL(location.href);
    u.searchParams.set("theme", theme);
    u.searchParams.set("lang", lang);
    history.replaceState(null, "", u.toString());
  } catch (_) {}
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
  titleEl.textContent =
    file + (doc.dirty ? "*" : "") + " · " + (page.navTitle || page.title || "") + (page.dirty ? "*" : "");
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
  // 窗口变化时自动 fit（online + 单一 HTML offline）
  if (doc?.pages?.length) fit();
  else paint();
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

/**
 * 画布显示色：深色主题下抬亮近黑描边（离线包常按浅色烘焙 scene，切深色壳时否则看不见）。
 * 与 fromHqsch.adaptColor 对齐。
 */
function displayColor(raw, fallbackDark, fallbackLight) {
  const fallback = theme === "dark" ? fallbackDark : fallbackLight;
  if (!raw) return fallback;
  if (theme !== "dark") return raw;
  const m = /^#([0-9a-f]{6})$/i.exec(String(raw));
  if (!m) return raw;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  if (lum >= 0.45) return raw;
  if (lum < 0.18) return fallback;
  const lift = (c) => Math.min(255, Math.round(c + (255 - c) * 0.72));
  return (
    "#" +
    lift(r).toString(16).padStart(2, "0") +
    lift(g).toString(16).padStart(2, "0") +
    lift(b).toString(16).padStart(2, "0")
  );
}

function paintPrim(p) {
  const pts = p.pts || [];
  const color = displayColor(
    p.color,
    p.kind === "text" ? "#e6e6e6" : "#c8d2e6",
    p.kind === "text" ? "#141414" : "#286ec8"
  );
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
      ctx.fillStyle = p.fillColor
        ? displayColor(p.fillColor, p.fillColor, p.fillColor)
        : color + "33";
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
    if (p.filled) {
      ctx.fillStyle = p.fillColor
        ? displayColor(p.fillColor, p.fillColor, p.fillColor)
        : color;
      ctx.fill();
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = strokeWidth(p.width);
    ctx.stroke();
    return;
  }
  if (p.kind === "dot" && pts.length >= 1) {
    const c = worldToScreen(pts[0].x, pts[0].y);
    // junction 半径 2 mil，随视图缩放；其它圆点仍按线宽。
    const r =
      p.role === "junction"
        ? Math.max(1.5, 2 * camera.scale)
        : Math.max(2, strokeWidth(p.width || 1.5));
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
    ctx.fillStyle = color;
    ctx.font = ht + "px IBM Plex Sans, sans-serif";
    const align = p.textAlign === "center" || p.textAlign === "right" ? p.textAlign : "left";
    const baseline =
      p.textBaseline === "top" ||
      p.textBaseline === "middle" ||
      p.textBaseline === "bottom" ||
      p.textBaseline === "alphabetic"
        ? p.textBaseline
        : "alphabetic";
    ctx.textAlign = align;
    ctx.textBaseline = baseline;
    const ang = Number(p.textAngle) || 0;
    if (ang) {
      ctx.save();
      ctx.translate(c.x, c.y);
      ctx.rotate((ang * Math.PI) / 180);
      ctx.fillText(String(p.text), 0, 0);
      ctx.restore();
    } else {
      ctx.fillText(String(p.text), c.x, c.y);
    }
  }
}

function paintPageFrame(page) {
  const f = page && page.frame;
  if (!f || !f.border || !(f.w > 0) || !(f.h > 0)) return;
  const color = theme === "dark" ? "#c5cad3" : "#111111";
  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineJoin = "miter";
  ctx.setLineDash([]);
  const strokeRect = (x, y, w, h, lw) => {
    if (!(w > 0) || !(h > 0)) return;
    const a = worldToScreen(x, y);
    const b = worldToScreen(x + w, y + h);
    ctx.lineWidth = lw;
    ctx.strokeRect(
      Math.min(a.x, b.x),
      Math.min(a.y, b.y),
      Math.abs(b.x - a.x),
      Math.abs(b.y - a.y)
    );
  };
  const strokeLine = (x0, y0, x1, y1) => {
    const a = worldToScreen(x0, y0);
    const b = worldToScreen(x1, y1);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  };
  strokeRect(f.x, f.y, f.w, f.h, 1.25);
  const hb = Math.max(0, f.hBand || 0);
  const vb = Math.max(0, f.vBand || 0);
  if (hb > 0 || vb > 0) {
    strokeRect(f.x + vb, f.y + hb, f.w - vb * 2, f.h - hb * 2, 1.75);
  }
  if (f.zones) {
    ctx.lineWidth = 1;
    const hc = f.hCount | 0;
    const vc = f.vCount | 0;
    if (hc > 1 && hb > 0) {
      const dx = f.w / hc;
      for (let i = 1; i < hc; i++) {
        const x = f.x + dx * i;
        strokeLine(x, f.y, x, f.y + hb);
        strokeLine(x, f.y + f.h - hb, x, f.y + f.h);
      }
    }
    if (vc > 1 && vb > 0) {
      const dy = f.h / vc;
      for (let i = 1; i < vc; i++) {
        const y = f.y + dy * i;
        strokeLine(f.x, y, f.x + vb, y);
        strokeLine(f.x + f.w - vb, y, f.x + f.w, y);
      }
    }
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const hLabels = f.hLabels || [];
    const vLabels = f.vLabels || [];
    if (hb > 0 && hLabels.length) {
      ctx.font = Math.max(1, hb * camera.scale * 0.55) + "px IBM Plex Sans, sans-serif";
      const dx = f.w / hLabels.length;
      for (let i = 0; i < hLabels.length; i++) {
        const x = f.x + dx * (i + 0.5);
        let s = worldToScreen(x, f.y + hb / 2);
        ctx.fillText(String(hLabels[i]), s.x, s.y);
        s = worldToScreen(x, f.y + f.h - hb / 2);
        ctx.fillText(String(hLabels[i]), s.x, s.y);
      }
    }
    if (vb > 0 && vLabels.length) {
      ctx.font = Math.max(1, vb * camera.scale * 0.55) + "px IBM Plex Sans, sans-serif";
      const dy = f.h / vLabels.length;
      for (let i = 0; i < vLabels.length; i++) {
        const y = f.y + dy * (i + 0.5);
        let s = worldToScreen(f.x + vb / 2, y);
        ctx.fillText(String(vLabels[i]), s.x, s.y);
        s = worldToScreen(f.x + f.w - vb / 2, y);
        ctx.fillText(String(vLabels[i]), s.x, s.y);
      }
    }
  }
  ctx.restore();
}

function frameInnerBox(page) {
  const f = page && page.frame;
  if (!f || !f.border || !(f.w > 0) || !(f.h > 0)) return null;
  const hb = Math.max(0, f.hBand || 0);
  const vb = Math.max(0, f.vBand || 0);
  const w = f.w - vb * 2;
  const h = f.h - hb * 2;
  if (!(w > 0) || !(h > 0)) return null;
  return { x: f.x + vb, y: f.y + hb, w: w, h: h };
}

function paintGrid(page) {
  const style = String(gridOptions.style || "line");
  if (style === "none") return;
  const inner = frameInnerBox(page);
  const box = inner || page.box;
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
  if (inner) {
    const a = worldToScreen(inner.x, inner.y);
    const b = worldToScreen(inner.x + inner.w, inner.y + inner.h);
    ctx.beginPath();
    ctx.rect(
      Math.min(a.x, b.x),
      Math.min(a.y, b.y),
      Math.abs(b.x - a.x),
      Math.abs(b.y - a.y)
    );
    ctx.clip();
  }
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

function paintGroupHighlight(page, gid) {
  const b = groupBounds(page, gid);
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

function paintNetHighlight(page) {
  const ids = new Set(selectedGroupIds);
  if (!ids.size) return;
  const glowColor = theme === "dark" ? "rgba(255, 212, 64, 0.35)" : "rgba(255, 136, 0, 0.32)";
  const coreColor = theme === "dark" ? "#ffd84d" : "#ff7a00";
  const drawnGroups = new Set();

  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.setLineDash([]);

  for (const p of page.prims || []) {
    if (!p || p.role === "junction") continue;
    if (typeof p.groupId !== "number" || !ids.has(p.groupId)) continue;
    if (p.role !== "wire" && p.role !== "wireAlias" && p.kind !== "line" && p.kind !== "poly") {
      continue;
    }
    const pts = p.pts || [];
    if (pts.length < 2) continue;
    let validCount = 0;
    const drawPath = () => {
      validCount = 0;
      ctx.beginPath();
      for (let i = 0; i < pts.length; i++) {
        if (!isFinitePoint(pts[i])) continue;
        const q = worldToScreen(pts[i].x, pts[i].y);
        if (validCount === 0) ctx.moveTo(q.x, q.y);
        else ctx.lineTo(q.x, q.y);
        validCount++;
      }
      if (validCount < 2) return false;
      if (p.closed) ctx.closePath();
      ctx.stroke();
      return true;
    };
    ctx.strokeStyle = glowColor;
    ctx.lineWidth = Math.max(8, strokeWidth(p.width) + 6);
    if (!drawPath()) continue;
    ctx.strokeStyle = coreColor;
    ctx.lineWidth = Math.max(2.5, strokeWidth(p.width) + 1.5);
    drawPath();
    drawnGroups.add(p.groupId);
  }

  for (const gid of ids) {
    if (drawnGroups.has(gid)) continue;
    const g = findGroup(gid);
    const cps = g && Array.isArray(g.connPts) ? g.connPts.filter(isFinitePoint) : [];
    if (cps.length >= 2) {
      const drawConn = () => {
        ctx.beginPath();
        const p0 = worldToScreen(cps[0].x, cps[0].y);
        ctx.moveTo(p0.x, p0.y);
        for (let i = 1; i < cps.length; i++) {
          const q = worldToScreen(cps[i].x, cps[i].y);
          ctx.lineTo(q.x, q.y);
        }
        ctx.stroke();
      };
      ctx.strokeStyle = glowColor;
      ctx.lineWidth = 8;
      drawConn();
      ctx.strokeStyle = coreColor;
      ctx.lineWidth = 2.5;
      drawConn();
      drawnGroups.add(gid);
    } else {
      paintGroupHighlight(page, gid);
    }
  }

  const pinRefs = selectedNet && Array.isArray(selectedNet.pinRefs) ? selectedNet.pinRefs : [];
  for (const ref of pinRefs) {
    const g = findGroup(ref.groupId);
    if (!g) continue;
    const pb = pinBounds(g, ref.pinIndex);
    if (!pb) continue;
    const pin = Array.isArray(g.pins) ? g.pins[ref.pinIndex] : null;
    const hx = pin && isFinitePoint({ x: pin.x, y: pin.y }) ? Number(pin.x) : pb.x;
    const hy = pin && isFinitePoint({ x: pin.x, y: pin.y }) ? Number(pin.y) : pb.y;
    const s = worldToScreen(hx, hy);
    ctx.strokeStyle = coreColor;
    ctx.fillStyle = glowColor;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(s.x, s.y, 5.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();
}

function paintSelection(page) {
  if (selectedNet && selectedGroupIds.length) {
    paintNetHighlight(page);
    return;
  }
  if (selectedPinIndex != null && selectedGroupId != null) {
    const g = findGroup(selectedGroupId);
    if (g && Array.isArray(g.pins)) {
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
  }
  const ids = selectedGroupIds.length
    ? selectedGroupIds
    : selectedGroupId != null
      ? [selectedGroupId]
      : [];
  for (const gid of ids) paintGroupHighlight(page, gid);
}

function paintSelectBand() {
  if (!selectBand.active || selectBand.w < 2 || selectBand.h < 2) return;
  ctx.save();
  if (selectBand.contain) {
    ctx.strokeStyle = "#3cb371";
    ctx.fillStyle = "rgba(60, 179, 113, 0.12)";
    ctx.setLineDash([4, 3]);
  } else {
    ctx.strokeStyle = "#3295e6";
    ctx.fillStyle = "rgba(50, 149, 230, 0.12)";
    ctx.setLineDash([6, 4]);
  }
  ctx.lineWidth = 1.5;
  ctx.fillRect(selectBand.x, selectBand.y, selectBand.w, selectBand.h);
  ctx.strokeRect(selectBand.x, selectBand.y, selectBand.w, selectBand.h);
  ctx.restore();
}

/**
 * 未接导线的管脚在热点画 5×5 框。
 * 元件的 Power 管脚不画；电源/离页/端口符号的管脚即使是 Power 也画。
 * @param {any} page
 */
function paintNoConnectMarkers(page) {
  if (!filterAllows("noConnect")) return;
  const connected = buildConnectedPinKeys(page);
  const color = theme === "dark" ? "#ff5a5a" : "#e02020";
  const half = 2.5 * camera.scale;
  const lw = Math.max(1, Math.min(2, camera.scale * 0.12 + 0.7));
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = lw;
  ctx.setLineDash([]);
  for (const g of page.groups || []) {
    if (!g || g.kind !== "symbol") continue;
    const pins = g.pins || [];
    for (let i = 0; i < pins.length; i++) {
      const pin = pins[i];
      if (!pin || pin.x == null || pin.y == null) continue;
      if (!isPlacedSymbol(g) && isPowerPinType(pin.type)) continue;
      if (pin.noConnect) continue;
      if (connected.has(g.id + ":" + i)) continue;
      const s = worldToScreen(pin.x, pin.y);
      ctx.strokeRect(s.x - half, s.y - half, half * 2, half * 2);
    }
  }
  ctx.restore();
}

function paint() {
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  ctx.clearRect(0, 0, w, h);
  // 不依赖 CSS 透底：Safari 系统深色时 transparent canvas 可能仍显暗。
  ctx.fillStyle = theme === "dark" ? "#12171e" : "#fafbfc";
  ctx.fillRect(0, 0, w, h);
  const page = currentPage();
  paintGrid(page);
  paintPageFrame(page);
  for (const p of page.prims || []) paintPrim(p);
  paintNoConnectMarkers(page);
  paintSelection(page);
  paintSelectBand();
}

function fillPageSelect() {
  pageSel.innerHTML = "";
  (doc.pages || []).forEach((pg, i) => {
    const opt = document.createElement("option");
    opt.value = String(i);
    opt.textContent = (pg.navTitle || pg.title || t().pageFallback(i + 1)) + (pg.dirty ? "*" : "");
    pageSel.appendChild(opt);
  });
  pageSel.value = String(pageIndex);
}

async function gunzipBase64ToText(b64) {
  const raw = Uint8Array.from(atob(String(b64 || "")), (c) => c.charCodeAt(0));
  if (typeof DecompressionStream === "undefined") {
    throw new Error(t().decompressUnsupported);
  }
  const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream("gzip"));
  const buf = await new Response(stream).arrayBuffer();
  return new TextDecoder("utf-8").decode(buf);
}

function embeddedSceneGzForTheme(cfg, wantTheme) {
  const by = cfg && cfg.sceneGzBase64ByTheme;
  if (by && typeof by === "object") {
    const hit = wantTheme === "dark" ? by.dark : by.light;
    if (hit) return String(hit);
  }
  if (cfg && cfg.sceneGzBase64) return String(cfg.sceneGzBase64);
  return "";
}

async function loadEmbeddedScene() {
  const cfg = typeof window !== "undefined" ? window.__SCHVIEW__ || null : null;
  if (!cfg || typeof cfg !== "object") return false;
  // 勿在每次 reload 用打包 theme 覆盖用户已选浅/深色（OS 深色时尤其明显）。
  if (cfg.theme && !qs.get("theme") && !readPref(LS_THEME, "")) {
    theme = normalizeTheme(cfg.theme);
  }
  if (cfg.lang && !qs.get("lang") && !qs.get("locale") && !readPref(LS_LANG, "")) {
    lang = normalizeLang(cfg.lang);
  }
  let text = "";
  if (cfg.sceneDoc && typeof cfg.sceneDoc === "object") {
    doc = cfg.sceneDoc;
    return true;
  }
  if (cfg.sceneText) {
    text = String(cfg.sceneText);
  } else {
    const gzB64 = embeddedSceneGzForTheme(cfg, theme);
    if (!gzB64) return false;
    text = await gunzipBase64ToText(gzB64);
  }
  doc = JSON.parse(text);
  return true;
}

/**
 * @param {{ keepView?: boolean }} [opts]
 * keepView=true：SSE 推送刷新时保留缩放/平移，只重绘。
 */
async function loadScene(opts = {}) {
  const firstLoad = !doc.pages.length;
  const keepView = !!(opts && opts.keepView);
  setStatus(t().statusLoading);
  const embedded = await loadEmbeddedScene();
  if (!embedded) {
    const params = new URLSearchParams();
    if (sessionId) params.set("session", sessionId);
    else if (boardPath) params.set("path", boardPath);
    else throw new Error(t().missingQuery);
    params.set("theme", theme);

    // 禁止浏览器缓存旧 gzip scene，否则 SSE 刷新仍看到编辑前画面
    const res = await fetch("/api/sch/scene?" + params.toString(), {
      cache: "no-store",
      headers: { "Cache-Control": "no-cache", Pragma: "no-cache" },
    });
    if (!res.ok) {
      throw new Error("scene HTTP " + res.status + " " + (await res.text()));
    }
    const bytes = await readBodyBytes(res);
    const text = new TextDecoder("utf-8").decode(bytes);
    doc = JSON.parse(text);
  }
  if (!doc.pages || !doc.pages.length) throw new Error(t().emptyPages);
  let restored = null;
  if (firstLoad && sessionId && window.parent !== window) {
    try {
      restored = readSchView(window.sessionStorage, viewKey, doc.pages, canvas.clientWidth, canvas.clientHeight);
    } catch { /* Fall back to fit on the first page. */ }
  }
  const prevPageIndex = pageIndex;
  pageIndex = restored?.index ?? Math.min(pageIndex, doc.pages.length - 1);
  if (restored) camera = restored.camera;
  const activePage = currentPage();
  if (prevPageIndex !== pageIndex) {
    selectedGroupId = null;
    selectedGroupIds = [];
    selectedPinIndex = null;
    selectedNet = null;
    selectedNetNodeId = "";
  } else if (selectedNet) {
    const refreshedNet = resolveNetSelection(activePage, {
      nodeId: selectedNet.id,
      netKey: selectedNet.netKey,
      netName: selectedNet.netName,
    });
    if (refreshedNet && refreshedNet.groupIds.length) {
      selectedNet = refreshedNet;
      selectedGroupIds = refreshedNet.groupIds.slice();
      selectedGroupId = selectedGroupIds[0];
      selectedNetNodeId = refreshedNet.id || "";
    } else {
      selectedGroupId = null;
      selectedGroupIds = [];
      selectedPinIndex = null;
      selectedNet = null;
      selectedNetNodeId = "";
    }
  } else if (selectedGroupIds.length) {
    const validIds = selectedGroupIds.filter((gid) => !!findGroup(gid));
    selectedGroupIds = validIds;
    selectedGroupId = validIds.length ? validIds[0] : null;
    if (!selectedGroupIds.length || selectedGroupIds.length > 1) {
      selectedPinIndex = null;
      selectedNetNodeId = "";
    } else if (selectedPinIndex != null) {
      const g = findGroup(selectedGroupId);
      if (!g || !Array.isArray(g.pins) || selectedPinIndex >= g.pins.length) {
        selectedPinIndex = null;
        selectedNetNodeId = "";
      }
    }
  }
  imageCache.clear();
  // 预热图框 bitmap，避免首帧空白
  for (const pg of doc.pages || []) {
    for (const p of pg.prims || []) {
      if (p && p.kind === "image" && p.imageSrc) getImageEntry(p.imageSrc);
    }
  }
  applyThemeChrome();
  applyChromeI18n();
  fillPageSelect();
  publishDrawing?.();
  updateTitleHud();
  setStatus(t().statusOk(doc.pages.length));
  if (keepView || restored) paint();
  else fit();
  schPanels?.refreshData?.();
}

/**
 * 订阅会话 SSE：HQSch 编辑（如放置导线）后服务端广播 scene.reload，浏览器自动拉 scene。
 * 离线嵌入页 / 无 session 时跳过。
 */
function connectSchEvents() {
  if (isOfflineEmbedded() || !sessionId) return null;
  const params = new URLSearchParams({ session: sessionId });
  // 兼容旧进程：优先 /api/sch/events，404 时回退 /api/pcb/events（同源 session hub）
  let es = new EventSource("/api/sch/events?" + params.toString());
  let loading = false;
  let again = false;
  let closed = false;
  let retry;
  let fellBack = false;

  async function reloadFromSse(reason) {
    if (closed) return;
    if (loading) {
      again = true;
      return;
    }
    clearTimeout(retry);
    loading = true;
    try {
      do {
        again = false;
        setStatus(
          (t().statusLoading || "loading…") +
            (reason ? " (" + reason + ")" : "")
        );
        await loadScene({ keepView: true });
        await schPanels?.start?.();
      } while (again && !closed);
    } catch (e) {
      if (!closed) {
        setStatus(String(e && e.message ? e.message : e));
        retry = setTimeout(() => reloadFromSse(reason), 1000);
      }
    } finally {
      loading = false;
    }
  }

  function bind(stream) {
    stream.addEventListener("hello", () => {
      setStatus(t().statusOk((doc && doc.pages && doc.pages.length) || 0) + " · SSE");
    });
    stream.addEventListener("scene.reload", (ev) => {
      let reason = "reload";
      try {
        const payload = JSON.parse(ev.data || "{}");
        if (payload && payload.reason) reason = String(payload.reason);
      } catch (_) {}
      void reloadFromSse(reason);
    });
    stream.addEventListener("session.closed", () => {
      closed = true;
      clearTimeout(retry);
      try {
        stream.close();
      } catch (_) {}
      setStatus(t().loadFailed);
    });
    stream.onerror = () => {
      // EventSource 自动重连；若 sch 路由不存在则改挂 pcb events 一次
      if (fellBack || closed) return;
      // readyState CONNECTING/CLOSED：给一次回退机会
      if (stream.readyState === EventSource.CLOSED) {
        fellBack = true;
        try {
          stream.close();
        } catch (_) {}
        es = new EventSource("/api/pcb/events?" + params.toString());
        bind(es);
      }
    };
  }
  bind(es);
  return es;
}

function isOfflineEmbedded() {
  return !!(
    typeof window !== "undefined" &&
    window.__SCHVIEW__ &&
    window.__SCHVIEW__.offlineEmbedded
  );
}

function setTheme(next) {
  theme = normalizeTheme(next);
  writePref(LS_THEME, theme);
  applyThemeChrome();
  syncUrlPrefs();
  // online / 离线双 scene：都重新 load，保证线色与壳主题一致。
  loadScene()
    .then(() => schPanels?.start?.())
    .then(() => {
      syncSelectionToPanels();
      applyThemeChrome();
    })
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
  schPanels?.start?.().then(() => syncSelectionToPanels()).catch(() => {});
}

pageSel.addEventListener("change", () => {
  selectPageIndex(pageSel.value);
});

document.getElementById("btnFit").addEventListener("click", () => { fit(); rememberView(); });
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

// 对齐 pcbview：中键平移；左键点选/框选（右拖=包含，左拖=触及）；空格/Alt+左键亦可平移。
canvas.addEventListener("auxclick", (ev) => {
  if (ev.button === 1) ev.preventDefault();
});
canvas.addEventListener("mousedown", (ev) => {
  if (ev.button === 1) ev.preventDefault();
});
window.addEventListener("keydown", (ev) => {
  if (ev.code === "Space") spacePan = true;
});
window.addEventListener("keyup", (ev) => {
  if (ev.code === "Space") spacePan = false;
});

function canvasLocal(ev) {
  const rect = canvas.getBoundingClientRect();
  return { sx: ev.clientX - rect.left, sy: ev.clientY - rect.top };
}

function endDrag(ev) {
  if (!dragging) return;
  const mode0 = dragMode;
  const moved = ptrDown.moved;
  const pressSx = ptrDown.sx;
  const pressSy = ptrDown.sy;
  dragging = false;
  dragMode = "";
  selectBand.active = false;
  canvas.classList.remove("dragging");
  canvas.style.cursor = "";
  try {
    canvas.releasePointerCapture?.(ev.pointerId);
  } catch (_) {
    /* ignore */
  }
  if (mode0 === "pan") {
    rememberView();
    paint();
    return;
  }
  const { sx, sy } = canvasLocal(ev);
  if (mode0 !== "box") return;
  if (!moved || Math.hypot(sx - pressSx, sy - pressSy) < DRAG_THRESH_PX) {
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
    return;
  }
  const a = screenToWorld(pressSx, pressSy);
  const b = screenToWorld(sx, sy);
  const boxMode = sx < pressSx ? "contain" : "intersect";
  const hits = pickInRect(a.x, a.y, b.x, b.y, boxMode);
  const langZh = lang !== "en";
  const tag =
    boxMode === "contain"
      ? langZh
        ? "包含"
        : "Contain"
      : langZh
        ? "触及"
        : "Intersect";
  applySelection(hits, null, tag);
}

canvas.addEventListener("pointerdown", (ev) => {
  const { sx, sy } = canvasLocal(ev);
  dragging = true;
  ptrDown = { x: ev.clientX, y: ev.clientY, sx, sy, moved: false };
  lastPtr = { x: ev.clientX, y: ev.clientY };
  selectBand = { active: false, x: 0, y: 0, w: 0, h: 0, contain: false };
  const panBtn =
    ev.button === 1 || (ev.button === 0 && (spacePan || ev.altKey));
  if (panBtn) {
    if (ev.button === 1) ev.preventDefault();
    dragMode = "pan";
    canvas.classList.add("dragging");
    canvas.style.cursor = "grabbing";
    canvas.setPointerCapture(ev.pointerId);
    return;
  }
  if (ev.button !== 0) {
    dragging = false;
    dragMode = "";
    return;
  }
  dragMode = "box";
  selectBand = {
    active: true,
    x: sx,
    y: sy,
    w: 0,
    h: 0,
    contain: false,
  };
  canvas.setPointerCapture(ev.pointerId);
});
canvas.addEventListener("pointermove", (ev) => {
  if (!dragging) return;
  const { sx, sy } = canvasLocal(ev);
  const dx = ev.clientX - lastPtr.x;
  const dy = ev.clientY - lastPtr.y;
  if (Math.hypot(sx - ptrDown.sx, sy - ptrDown.sy) >= DRAG_THRESH_PX) {
    ptrDown.moved = true;
  }
  lastPtr = { x: ev.clientX, y: ev.clientY };
  if (dragMode === "pan") {
    camera.x += dx;
    camera.y += dy;
    paint();
    return;
  }
  if (dragMode === "box") {
    selectBand.x = Math.min(ptrDown.sx, sx);
    selectBand.y = Math.min(ptrDown.sy, sy);
    selectBand.w = Math.abs(sx - ptrDown.sx);
    selectBand.h = Math.abs(sy - ptrDown.sy);
    selectBand.contain = sx < ptrDown.sx;
    selectBand.active = true;
    paint();
  }
});
canvas.addEventListener("pointerup", endDrag);
canvas.addEventListener("pointercancel", endDrag);
canvas.addEventListener("contextmenu", (ev) => {
  ev.preventDefault();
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
    rememberView();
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
  selectNet,
  getSelectionState,
  setSelectFilters,
  setGridOptions,
  getTheme: () => theme,
  getLang: () => lang,
  setStatus,
});

loadScene()
  .then(() => schPanels.start())
  .then(() => applyThemeChrome())
  .then(() => {
    connectSchEvents();
  })
  .catch((e) => {
    setStatus(String(e && e.message ? e.message : e));
    setHud(t().loadFailed);
  });

window.__SCHVIEW_APP__ = {
  getTheme: () => theme,
  setTheme,
  getLang: () => lang,
  ready: true,
};
