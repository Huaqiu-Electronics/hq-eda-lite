/**
 * SchView 左右 HQML dock：挂载 builtin.sch.leftpanel / builtin.sch.property。
 */
import { openPluginPanel } from "/webview/webHqml.js?v=bindinput-1";
import {
  buildFileTreeOcc,
  buildPageNetIndex,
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
 * @param {(gid:number|null, extra?:{pageIndex?:number}) => void} [host.selectSymbol]
 * @param {(args:{groupId?:number,pinIndex?:number,pageIndex?:number}) => void} [host.selectPin]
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

  /** 电源/离页符/端口/标题栏/层次块：不是 part 实例。 */
  function isSpecialSymbolKind(kind) {
    return (
      kind === "power" ||
      kind === "offpage" ||
      kind === "port" ||
      kind === "title" ||
      kind === "block"
    );
  }

  function isPartSymbol(group) {
    return !!(group && group.kind === "symbol" && !isSpecialSymbolKind(group.symbolKind));
  }

  function occPathOf(page) {
    const raw = page && page.occPath;
    if (raw == null || String(raw).trim() === "") return "/";
    return String(raw);
  }

  function schematicNameOf(page) {
    const key = String((page && (page.baseKey || page.title)) || "");
    const first = key.split("/")[0].trim();
    return first || "";
  }

  function asciiUpper(s) {
    return String(s || "").replace(/[a-z]/g, (c) =>
      String.fromCharCode(c.charCodeAt(0) - 32)
    );
  }

  function buildComponentTree(doc, pages, objIndexRows) {
    /** @type {Map<string, { schematic: string, parts: { pageIndex:number, g:any }[] }>} */
    const byOcc = new Map();

    function ensureOcc(path, schematic) {
      let rec = byOcc.get(path);
      if (!rec) {
        rec = { schematic: schematic || "", parts: [] };
        byOcc.set(path, rec);
      } else if (schematic && !rec.schematic) {
        rec.schematic = schematic;
      }
      return rec;
    }

    function ensureAncestors(path) {
      if (!path || path === "/") return;
      const segs = path.split("/").filter(Boolean);
      let acc = "";
      for (let i = 0; i < segs.length; i++) {
        acc += "/" + segs[i];
        ensureOcc(acc, "");
      }
    }

    ensureOcc("/", String((doc && doc.rootSchematic) || ""));
    (pages || []).forEach((page, pageIndex) => {
      const occ = occPathOf(page);
      const sch = schematicNameOf(page);
      ensureAncestors(occ);
      ensureOcc(occ, sch);
      for (const g of page.groups || []) {
        if (!isPartSymbol(g)) continue;
        byOcc.get(occ).parts.push({ pageIndex, g });
      }
    });

    const rootSch =
      String((doc && doc.rootSchematic) || "").trim() ||
      (byOcc.get("/") && byOcc.get("/").schematic) ||
      schematicNameOf(pages[0]) ||
      "SCHEMATIC";
    let total = 0;
    for (const rec of byOcc.values()) total += rec.parts.length;

    const rootNode = {
      id: "comp_root",
      title: `${rootSch}(${total})`,
      icon: ICONS.sheet,
      children: [],
    };
    /** @type {Map<string, any>} */
    const folderByPath = new Map();
    folderByPath.set("", rootNode);
    folderByPath.set("/", rootNode);

    const paths = Array.from(byOcc.keys()).sort((a, b) => {
      const da = a === "/" ? 0 : a.split("/").filter(Boolean).length;
      const db = b === "/" ? 0 : b.split("/").filter(Boolean).length;
      if (da !== db) return da - db;
      return a.localeCompare(b);
    });

    for (const path of paths) {
      if (path === "/" || path === "") continue;
      const nFind = path.lastIndexOf("/");
      const parentPath = nFind <= 0 ? "/" : path.slice(0, nFind);
      const last = path.slice(nFind + 1);
      const sch = byOcc.get(path).schematic || last;
      const folder = {
        id: "occ_" + path.replace(/\W/g, "_"),
        title: `${last} (${sch})`,
        icon: ICONS.folder,
        children: [],
      };
      const parent = folderByPath.get(parentPath) || rootNode;
      parent.children.push(folder);
      folderByPath.set(path, folder);
    }

    function comparePart(a, b) {
      const ra = asciiUpper(a.g.title || a.g.id);
      const rb = asciiUpper(b.g.title || b.g.id);
      return ra.localeCompare(rb, undefined, { numeric: true, sensitivity: "base" });
    }

    for (const path of paths) {
      const rec = byOcc.get(path);
      rec.parts.sort(comparePart);
      const folder = folderByPath.get(path) || rootNode;
      for (const { pageIndex, g } of rec.parts) {
        const ref = String(g.title || g.id);
        const refUp = asciiUpper(ref);
        const valUp = g.value ? asciiUpper(g.value) : "";
        const objId = `obj_${pageIndex}_${g.id}`;
        objIndexRows.push({
          id: objId,
          index: Number(g.id),
          groupId: Number(g.id),
          pageIndex,
        });
        const pinKids = (g.pins || []).map((pin, i) => {
          const num = String((pin && pin.number) || i + 1);
          const pinId = `pin_${pageIndex}_${g.id}_${i}`;
          objIndexRows.push({
            id: pinId,
            index: Number(g.id),
            groupId: Number(g.id),
            pinIndex: i,
            pageIndex,
          });
          return {
            id: pinId,
            title: `${refUp}.${num}`,
            icon: ICONS.pin,
            groupId: Number(g.id),
            pinIndex: i,
            pageIndex,
          };
        });
        folder.children.push({
          id: objId,
          title: valUp ? `${refUp} (${valUp})` : refUp,
          icon: ICONS.component,
          children: pinKids.length ? pinKids : undefined,
          groupId: Number(g.id),
          pageIndex,
        });
      }
    }

    return [rootNode];
  }

  /**
   * 全设计网络树：Net(N) → 网名(大写，跨页同名合并) → REF.PIN。
   * @param {any[]} pages
   * @param {any[]} objIndexRows
   */
  function buildNetTree(pages, objIndexRows) {
    const nets = new Map();
    pages.forEach((page, pageIndex) => {
      const parts = new Set((page.groups || []).filter(isPartSymbol).map(g => Number(g.id)));
      for (const net of buildPageNetIndex(page).nets) {
        // Named nets span pages. Unnamed wire group IDs are local to one page.
        const id = net.netKey.startsWith("u:") ? net.id + "_" + pageIndex : net.id;
        let node = nets.get(id);
        if (!node) {
          node = { id, title: asciiUpper(net.netName), icon: ICONS.net, children: [], pageIndices: [] };
          nets.set(id, node);
          objIndexRows.push({ id, kind: "net", netKey: net.netKey, netName: net.netName,
            nodeId: net.id, pageIndices: node.pageIndices });
        }
        node.pageIndices.push(pageIndex);
        for (const pin of net.pinRefs) {
          if (!parts.has(pin.groupId)) continue;
          const pinId = pin.id + "_" + pageIndex;
          objIndexRows.push({ id: pinId, index: pin.groupId, groupId: pin.groupId,
            pinIndex: pin.pinIndex, netNodeId: pin.id, netKey: net.netKey, pageIndex });
          node.children.push({ id: pinId, title: asciiUpper(pin.title), icon: ICONS.pin });
        }
      }
    });
    const compare = (a, b) => a.title.localeCompare(b.title, undefined, { numeric: true, sensitivity: "base" });
    const children = [...nets.values()].sort(compare);
    for (const net of children) net.children.sort(compare);
    return [{ id: "net_root", title: 'Net(' + children.length + ')', icon: ICONS.net, children }];
  }

  function pageChrome(doc, pageIndex) {
    const pages = (doc && doc.pages) || [];
    const pageTitle = (pages[pageIndex] && pages[pageIndex].title) || "PAGE1";
    const pageLeaf =
      String(pageTitle).indexOf("/") >= 0
        ? String(pageTitle).split("/").pop()
        : pageTitle;
    return {
      currentFileId: `page_${Math.max(0, pageIndex)}`,
      pageName: pageLeaf || pageTitle,
      pageNo: String((pageIndex | 0) + 1),
      pageCount: String(pages.length || 1),
      ...themeIcons(),
    };
  }

  function buildTrees(doc, pageIndex) {
    const pages = (doc && doc.pages) || [];
    const fileName = doc && doc.path ? String(doc.path).split(/[/\\]/).pop() : "Schematic";
    const built = buildFileTreeOcc(fileName + (doc?.dirty ? "*" : ""), doc, ICONS);
    const fileTree = built.fileTree;
    const pageIndexRows = built.pageIndexRows;
    const pageIndexById = built.pageIndexById || {};

    /** @type {{ id:string, index:number, groupId?:number, pinIndex?:number, pageIndex?:number, kind?:string, pageIndices?:number[], netKey?:string, netName?:string, nodeId?:string, netNodeId?:string }[]} */
    const objIndexRows = [];
    const componentTree = buildComponentTree(doc, pages, objIndexRows);
    const netTree = buildNetTree(pages, objIndexRows);
    const chrome = pageChrome(doc, pageIndex);

    return {
      fileTree,
      fileTreeAll: fileTree,
      componentTree,
      componentTreeAll: componentTree,
      netTree,
      netTreeAll: netTree,
      pageIndexRows,
      pageIndexById,
      objIndexRows,
      ...chrome,
    };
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
        host.selectSymbol?.(idx, args);
      },
      selectPin(args) {
        host.selectPin?.(args || {});
      },
      selectNet(args) {
        const pages = args?.pageIndices;
        const pageIndex = pages?.includes(host.getPageIndex()) ? host.getPageIndex() : pages?.[0];
        host.selectNet?.({ ...args, pageIndex });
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
  function workspaceSelection(patch) {
    const pi = host.getPageIndex();
    const component = patch.currentComponentId || "";
    const net = patch.currentNetId || "";
    return {
      currentComponentId: component.replace(/^(obj|pin)_/, (_, kind) => kind + "_" + pi + "_"),
      currentNetId: /^(netpin_|net_u_)/.test(net) ? net + "_" + pi : net,
    };
  }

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
      leftApi.setData(workspaceSelection(state.leftPatch));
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
      leftApi.setData(Object.assign({}, patch, workspaceSelection(selView.leftPatch)));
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

  /** 换页时只更新页码/文件树高亮，不重建元件树和网络树。 */
  function syncPageChrome() {
    const chrome = pageChrome(host.getDoc(), host.getPageIndex());
    if (leftApi && typeof leftApi.setData === "function") {
      leftApi.setData({
        currentFileId: chrome.currentFileId,
        pageName: chrome.pageName,
        pageNo: chrome.pageNo,
        pageCount: chrome.pageCount,
        host_theme: chrome.host_theme,
        treeExpandIcon: chrome.treeExpandIcon,
        treeCollapseIcon: chrome.treeCollapseIcon,
      });
    }
    if (rightApi && typeof rightApi.setData === "function") {
      rightApi.setData({
        pageName: chrome.pageName,
        pageNo: chrome.pageNo,
        pageCount: chrome.pageCount,
        host_theme: chrome.host_theme,
      });
    }
  }

  async function start() {
    await Promise.all([mountLeft(), mountRight()]);
    refreshData();
  }

  return { start, refreshData, syncPageChrome, mountLeft, mountRight, showSelection };
}
