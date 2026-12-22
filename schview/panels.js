/**
 * SchView 左右 HQML dock：挂载 builtin.sch.leftpanel / builtin.sch.property。
 */
import { openPluginPanel } from "/webview/webHqml.js?v=bindinput-1";
import {
  buildSchTrees,
  buildSelectionViewState,
  parseNonNegInt,
  parseNonNegNumber,
} from "./interaction.js";

const LEFT_ID = "builtin.sch.leftpanel";
const LEFT_BUNDLE = "left_panel";
const PROP_ID = "builtin.sch.property";
const PROP_BUNDLE = "property";

/** @returns {Record<string, any>} */
function viewCfg() {
  if (typeof window === "undefined") return {};
  return window.__SCHVIEW__ || window.__PCBVIEW__ || {};
}

/**
 * gzip+base64 → ArrayBuffer（单一 HTML 嵌入插件静态）。
 * @param {string} b64
 * @returns {Promise<ArrayBuffer>}
 */
async function gunzipB64(b64) {
  const bin = Uint8Array.from(atob(String(b64 || "")), (c) => c.charCodeAt(0));
  if (typeof DecompressionStream === "undefined") {
    throw new Error("DecompressionStream unavailable");
  }
  return new Response(
    new Blob([bin]).stream().pipeThrough(new DecompressionStream("gzip"))
  ).arrayBuffer();
}

/**
 * 单文件：jsPluginStaticGzip[pluginId] 文本加载器。
 * @param {string} pluginId
 * @returns {null | ((url: string, required?: boolean) => Promise<string>)}
 */
function makeEmbeddedLoader(pluginId) {
  const table = (viewCfg().jsPluginStaticGzip || {})[pluginId];
  if (!table || typeof table !== "object") return null;
  const prefix = `/api/plugins/${pluginId}/`;
  return async (url, required) => {
    let rel = String(url || "");
    if (rel.startsWith(prefix)) rel = rel.slice(prefix.length);
    else {
      const marker = "/api/plugins/";
      const i = rel.indexOf(marker);
      if (i >= 0) {
        const rest = rel.slice(i + marker.length);
        const slash = rest.indexOf("/");
        rel = slash >= 0 ? rest.slice(slash + 1) : rest;
      }
    }
    rel = rel.replace(/^\.\//, "");
    const b64 = table[rel];
    if (!b64) {
      if (required) throw new Error("jsPluginStaticGzip missing: " + pluginId + "/" + rel);
      return "";
    }
    const ab = await gunzipB64(String(b64));
    return new TextDecoder().decode(ab);
  };
}

/**
 * 图标等二进制 → blob URL 表。
 * @param {string} pluginId
 * @returns {Promise<Record<string, string>>}
 */
async function buildAssetBlobMap(pluginId) {
  const table = (viewCfg().jsPluginStaticGzip || {})[pluginId];
  if (!table || typeof table !== "object") return {};
  const prefix = `/api/plugins/${pluginId}/`;
  /** @type {Record<string, string>} */
  const map = {};
  for (const [rel, b64] of Object.entries(table)) {
    if (!/\.(png|svg|jpe?g|gif|webp)$/i.test(rel)) continue;
    try {
      const ab = await gunzipB64(String(b64));
      const ext = rel.split(".").pop().toLowerCase();
      const mime =
        ext === "svg"
          ? "image/svg+xml"
          : ext === "jpg" || ext === "jpeg"
            ? "image/jpeg"
            : ext === "gif"
              ? "image/gif"
              : ext === "webp"
                ? "image/webp"
                : "image/png";
      const url = URL.createObjectURL(new Blob([ab], { type: mime }));
      map[rel] = url;
      map[prefix + rel] = url;
    } catch (e) {
      console.warn("[schview] asset blob", pluginId, rel, e);
    }
  }
  return map;
}

/**
 * @param {object} host
 * @param {() => object} host.getDoc
 * @param {() => number} host.getPageIndex
 * @param {(i:number) => void} host.setPageIndex
 * @param {(gid:number|null) => void} [host.selectSymbol]
 * @param {() => string} host.getTheme
 * @param {() => string} host.getLang
 * @param {(msg:string) => void} [host.setStatus]
 */
export function createSchPanels(host) {
  const leftMount = document.getElementById("sch-left-panel");
  const rightMount = document.getElementById("sch-right-panel");
  let leftApi = null;
  let rightApi = null;

  function themeIcons() {
    const dark = String(host.getTheme?.() || "light").toLowerCase() === "dark";
    const folder = dark ? "black" : "light";
    return {
      host_theme: dark ? "dark" : "light",
      treeExpandIcon: `icons/${folder}/LayerDisPlayDownArrow${dark ? "" : "Light"}.png`,
      treeCollapseIcon: `icons/${folder}/LayerDisPlayRightArrow${dark ? "" : "Light"}.png`,
    };
  }

  const ICONS = {
    folder: "icons/folder.svg",
    sheet: "icons/sheet.svg",
    page: "icons/page.svg",
    component: "icons/component.svg",
    pin: "icons/pin.svg",
    net: "icons/net.svg",
  };

  function buildTrees(doc, pageIndex) {
    return buildSchTrees(doc, pageIndex, themeIcons(), ICONS);
  }

  function makeHqc() {
    return {
      selectPage(args) {
        const idx = parseNonNegInt(args && args.index);
        if (idx == null) return;
        host.setPageIndex(idx);
      },
      selectObj(args) {
        const idx = parseNonNegNumber(args && args.index);
        if (idx == null) return;
        host.selectSymbol?.(idx);
      },
      selectPin(args) {
        host.selectPin?.(args || {});
      },
      selectNet(args) {
        host.selectNet?.(args || {});
      },
      refreshTrees() {
        refreshData();
      },
      setSelectFilters(args) {
        host.setSelectFilters?.(args || {});
      },
      setGridOptions(args) {
        host.setGridOptions?.(args || {});
      },
      setGridReference() {},
    };
  }

  function currentPage() {
    const doc = host.getDoc?.() || {};
    const pages = Array.isArray(doc.pages) ? doc.pages : [];
    const idx = clampLocalPageIndex(pages, host.getPageIndex?.());
    return pages[idx] || { groups: [], prims: [], title: "" };
  }

  function clampLocalPageIndex(pages, idx) {
    if (!pages.length) return 0;
    const n = parseNonNegInt(idx);
    if (n == null) return 0;
    return Math.max(0, Math.min(n, pages.length - 1));
  }

  /**
   * @param {object|null} group symbol/wire group or null to clear
   * @param {number|null|undefined} pinIndex selected pin row index
   * @param {{ net?:object|null, netNodeId?:string }} [meta]
   */
  function showSelection(group, pinIndex, meta) {
    const net = meta && meta.net ? meta.net : null;
    const selection =
      net || group
        ? {
            group: net ? null : group,
            pinIndex: net ? null : pinIndex,
            net,
            netNodeId: meta && meta.netNodeId ? String(meta.netNodeId) : "",
          }
        : null;
    const state = buildSelectionViewState(
      currentPage(),
      selection,
      host.getLang?.() === "en" ? "en" : "zh"
    );
    if (rightApi && typeof rightApi.setData === "function") {
      rightApi.setData(state.rightPatch);
    }
    if (leftApi && typeof leftApi.setData === "function") {
      leftApi.setData(state.leftPatch);
    }
  }

  function syncHostChrome(lang) {
    const cfg = viewCfg();
    window.__PCBVIEW__ = Object.assign({}, window.__PCBVIEW__ || {}, cfg, {
      theme: host.getTheme?.() || "light",
      lang,
      jsPluginStaticGzip: cfg.jsPluginStaticGzip || (window.__PCBVIEW__ || {}).jsPluginStaticGzip,
      plugins: cfg.plugins || (window.__PCBVIEW__ || {}).plugins,
    });
  }

  async function mountLeft() {
    if (!leftMount) return;
    leftMount.innerHTML = "";
    const lang = host.getLang?.() === "en" ? "en" : "zh";
    try {
      syncHostChrome(lang);
      const loadText = makeEmbeddedLoader(LEFT_ID);
      const assetBlobMap = await buildAssetBlobMap(LEFT_ID);
      leftApi = await openPluginPanel(
        `/api/plugins/${LEFT_ID}/`,
        LEFT_BUNDLE,
        leftMount,
        makeHqc(),
        undefined,
        loadText || undefined,
        {
          initialData: {
            ...buildTrees(host.getDoc(), host.getPageIndex()),
            activeTab: "files",
          },
          loadBothLocales: true,
          assetBlobMap,
        }
      );
      host.setStatus?.(lang === "en" ? "Left panel ready" : "左侧面板就绪");
    } catch (e) {
      console.error("[schview] left panel", e);
      leftMount.textContent = String(e && e.message ? e.message : e);
      host.setStatus?.("Left panel: " + (e && e.message ? e.message : e));
    }
  }

  async function mountRight() {
    if (!rightMount) return;
    rightMount.innerHTML = "";
    const lang = host.getLang?.() === "en" ? "en" : "zh";
    try {
      syncHostChrome(lang);
      const trees = buildTrees(host.getDoc(), host.getPageIndex());
      const loadText = makeEmbeddedLoader(PROP_ID);
      const assetBlobMap = await buildAssetBlobMap(PROP_ID);
      rightApi = await openPluginPanel(
        `/api/plugins/${PROP_ID}/`,
        PROP_BUNDLE,
        rightMount,
        makeHqc(),
        undefined,
        loadText || undefined,
        {
          initialData: {
            pageName: trees.pageName,
            pageNo: trees.pageNo,
            pageCount: trees.pageCount,
            host_theme: trees.host_theme,
          },
          loadBothLocales: true,
          assetBlobMap,
        }
      );
      host.setStatus?.(lang === "en" ? "Property panel ready" : "属性面板就绪");
    } catch (e) {
      console.error("[schview] property panel", e);
      rightMount.textContent = String(e && e.message ? e.message : e);
      host.setStatus?.("Property: " + (e && e.message ? e.message : e));
    }
  }

  function refreshData() {
    const patch = buildTrees(host.getDoc(), host.getPageIndex());
    const selState = typeof host.getSelectionState === "function" ? host.getSelectionState() : null;
    const selView = buildSelectionViewState(
      currentPage(),
      selState,
      host.getLang?.() === "en" ? "en" : "zh"
    );
    if (leftApi && typeof leftApi.setData === "function") {
      leftApi.setData(Object.assign({}, patch, selView.leftPatch));
    }
    if (rightApi && typeof rightApi.setData === "function") {
      rightApi.setData(
        Object.assign(
          {
            pageName: patch.pageName,
            pageNo: patch.pageNo,
            pageCount: patch.pageCount,
            host_theme: patch.host_theme,
          },
          selView.rightPatch
        )
      );
    }
  }

  async function start() {
    await Promise.all([mountLeft(), mountRight()]);
    refreshData();
  }

  return { start, refreshData, mountLeft, mountRight, showSelection };
}
