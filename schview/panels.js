/**
 * SchView 左右 HQML dock：挂载 builtin.sch.leftpanel / builtin.sch.property。
 */
import { openPluginPanel } from "/webview/webHqml.js?v=sch-row-expand-2";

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

  /**
   * Occurrence Mode：Design Resources → 文档 → 根原理图 → 页 → 子原理图 NAME(/occ) → …
   * 未被 block 引用的原理图与根原理图并列，挂在文档节点下。
   * @param {string} fileName
   * @param {object} doc scene（含 navTree）
   */
  function buildFileTreeOcc(fileName, doc) {
    /** @type {{ id:string, index:number }[]} */
    const pageIndexRows = [];
    /** @type {Record<string, number>} */
    const pageIndexById = {};
    const nav = doc && doc.navTree;
    if (!nav) {
      const legacy = buildFileTreeFlat(fileName, (doc && doc.pages) || []);
      return { ...legacy, pageIndexById: {} };
    }

    /**
     * @param {any} node
     * @returns {any}
     */
    function navToUi(node) {
      if (!node) return null;
      if (node.kind === "sch") {
        const id =
          "sch_" +
          String(node.title || "sch")
            .replace(/[^\w./()-]/g, "_")
            .replace(/\//g, "_");
        const kids = (node.children || [])
          .map((c) => navToUi(c))
          .filter(Boolean);
        return {
          id,
          title: String(node.title || ""),
          icon: ICONS.sheet,
          children: kids.length ? kids : undefined,
        };
      }
      if (node.kind === "page") {
        const idx =
          node.pageIndex != null && isFinite(Number(node.pageIndex))
            ? Number(node.pageIndex)
            : -1;
        const leafId = idx >= 0 ? `page_${idx}` : `page_${String(node.title || "PAGE")}`;
        if (idx >= 0) {
          pageIndexRows.push({ id: leafId, index: idx });
          pageIndexById[leafId] = idx;
        }
        const kids = (node.children || [])
          .map((c) => navToUi(c))
          .filter(Boolean);
        return {
          id: leafId,
          title: String(node.title || "PAGE1"),
          icon: ICONS.page,
          children: kids.length ? kids : undefined,
        };
      }
      return null;
    }

    const schRoot = navToUi(nav);
    const siblings = (doc.navSiblings || [])
      .map((node) => navToUi(node))
      .filter(Boolean);
    const docChildren = (schRoot ? [schRoot] : []).concat(siblings);
    const fileTree = [
      {
        id: "design_resources",
        title: "Design Resources",
        icon: ICONS.folder,
        children: [
          {
            id: "sch_doc",
            title: fileName || "Schematic",
            icon: ICONS.folder,
            children: docChildren,
          },
        ],
      },
    ];
    return { fileTree, pageIndexRows, pageIndexById };
  }

  /**
   * Instance Mode（扁平）：Design Resources → 文档 →（按 sch 名分组）→ 页。
   * @param {string} fileName
   * @param {any[]} pages
   */
  function buildFileTreeFlat(fileName, pages) {
    /** @type {Map<string, { id:string, title:string, icon:string, children:any[] }>} */
    const folders = new Map();
    /** @type {any[]} */
    const looseLeaves = [];
    /** @type {{ id:string, index:number }[]} */
    const pageIndexRows = [];

    (pages || []).forEach((pg, i) => {
      const raw = String((pg && pg.title) || `PAGE${i + 1}`).trim() || `PAGE${i + 1}`;
      const parts = raw.split("/").map((s) => String(s || "").trim()).filter(Boolean);
      const leafId = `page_${i}`;
      pageIndexRows.push({ id: leafId, index: i });

      if (parts.length >= 2) {
        const folderTitle = parts[0];
        const leafTitle = parts.slice(1).join("/") || parts[parts.length - 1];
        let folder = folders.get(folderTitle);
        if (!folder) {
          const isSheet = /schematic/i.test(folderTitle);
          folder = {
            id: `folder_${folderTitle}`,
            title: folderTitle,
            icon: isSheet ? ICONS.sheet : ICONS.folder,
            children: [],
          };
          folders.set(folderTitle, folder);
        }
        folder.children.push({
          id: leafId,
          title: leafTitle,
          icon: ICONS.page,
        });
      } else {
        looseLeaves.push({
          id: leafId,
          title: parts[0] || raw,
          icon: ICONS.page,
        });
      }
    });

    const docChildren = Array.from(folders.values()).concat(looseLeaves);
    const fileTree = [
      {
        id: "design_resources",
        title: "Design Resources",
        icon: ICONS.folder,
        children: [
          {
            id: "sch_doc",
            title: fileName || "Schematic",
            icon: ICONS.folder,
            children: docChildren,
          },
        ],
      },
    ];
    return { fileTree, pageIndexRows };
  }

  /**
   * 将导线端点吸附到最近元件管脚，供网络树第三层显示 REF.NUM。
   * @param {any} page
   * @param {{x:number,y:number}} pt
   * @param {number} tol
   */
  function nearestSymbolPin(page, pt, tol) {
    /** @type {{ groupId:number, ref:string, pinIndex:number, number:string, d:number }|null} */
    let best = null;
    for (const g of page.groups || []) {
      if (!g || g.kind !== "symbol") continue;
      const pins = g.pins || [];
      for (let i = 0; i < pins.length; i++) {
        const pin = pins[i] || {};
        let x = pin.x;
        let y = pin.y;
        if (x == null || y == null) {
          const c = (g.connPts || [])[i];
          if (!c) continue;
          x = c.x;
          y = c.y;
        }
        const d = Math.hypot(pt.x - x, pt.y - y);
        if (d <= tol && (!best || d < best.d)) {
          best = {
            groupId: g.id,
            ref: String(g.title || g.id),
            pinIndex: i,
            number: String(pin.number || i + 1),
            d,
          };
        }
      }
    }
    return best;
  }

  function buildTrees(doc, pageIndex) {
    const pages = (doc && doc.pages) || [];
    const fileName = doc && doc.path ? String(doc.path).split(/[/\\]/).pop() : "Schematic";
    const built = buildFileTreeOcc(fileName, doc);
    const fileTree = built.fileTree;
    const pageIndexRows = built.pageIndexRows;
    const pageIndexById = built.pageIndexById || {};

    const page = pages[pageIndex] || pages[0] || { groups: [], title: "" };
    const groups = page.groups || [];
    const symbols = groups.filter((g) => g && g.kind === "symbol");
    const wires = groups.filter((g) => g && g.kind === "wire");

    /** @type {{ id:string, index:number, groupId?:number, pinIndex?:number }[]} */
    const objIndexRows = [];

    const componentTree = [
      {
        id: "comp_root",
        title: `${String(page.title || "SCHEMATIC").split("/").pop()}(${symbols.length})`,
        icon: ICONS.sheet,
        children: symbols.map((g) => {
          const ref = String(g.title || g.id);
          objIndexRows.push({ id: `obj_${g.id}`, index: Number(g.id), groupId: Number(g.id) });
          const pinKids = (g.pins || []).map((pin, i) => {
            const num = String((pin && pin.number) || i + 1);
            const pinId = `pin_${g.id}_${i}`;
            objIndexRows.push({
              id: pinId,
              index: Number(g.id),
              groupId: Number(g.id),
              pinIndex: i,
            });
            return {
              id: pinId,
              title: `${ref}.${num}`,
              icon: ICONS.pin,
              groupId: Number(g.id),
              pinIndex: i,
            };
          });
          return {
            id: `obj_${g.id}`,
            title: g.value ? `${ref} (${g.value})` : ref,
            icon: ICONS.component,
            children: pinKids.length ? pinKids : undefined,
          };
        }),
      },
    ];

    /** @type {Map<string, {id:string,title:string,icon:string,children:any[], _seen:Set<string>}>} */
    const netMap = new Map();
    const pinTol = 8;
    for (const g of wires) {
      const name = String(g.title || "").trim() || `N${g.id}`;
      let node = netMap.get(name);
      if (!node) {
        node = {
          id: `net_${name}`,
          title: name,
          icon: ICONS.net,
          children: [],
          _seen: new Set(),
        };
        netMap.set(name, node);
      }
      for (const pt of g.connPts || []) {
        if (!pt) continue;
        const hit = nearestSymbolPin(page, pt, pinTol);
        if (!hit) continue;
        const pinTitle = `${hit.ref}.${hit.number}`;
        if (node._seen.has(pinTitle)) continue;
        node._seen.add(pinTitle);
        const pinId = `netpin_${hit.groupId}_${hit.pinIndex}`;
        objIndexRows.push({
          id: pinId,
          index: hit.groupId,
          groupId: hit.groupId,
          pinIndex: hit.pinIndex,
        });
        node.children.push({
          id: pinId,
          title: pinTitle,
          icon: ICONS.pin,
          groupId: hit.groupId,
          pinIndex: hit.pinIndex,
        });
      }
    }
    const netChildren = Array.from(netMap.values())
      .map((n) => {
        const { _seen, ...rest } = n;
        rest.children.sort((a, b) => String(a.title).localeCompare(String(b.title)));
        return rest;
      })
      .sort((a, b) => String(a.title).localeCompare(String(b.title)));
    const netTree = [
      {
        id: "net_root",
        title: `Net(${netChildren.length})`,
        icon: ICONS.net,
        children: netChildren,
      },
    ];

    const pageTitle = (pages[pageIndex] && pages[pageIndex].title) || "PAGE1";
    const pageLeaf =
      String(pageTitle).indexOf("/") >= 0
        ? String(pageTitle).split("/").pop()
        : pageTitle;

    return {
      fileTree,
      fileTreeAll: fileTree,
      componentTree,
      componentTreeAll: componentTree,
      netTree,
      netTreeAll: netTree,
      currentFileId: `page_${Math.max(0, pageIndex)}`,
      pageIndexRows,
      pageIndexById,
      objIndexRows,
      pageName: pageLeaf || pageTitle,
      pageNo: String((pageIndex | 0) + 1),
      pageCount: String(pages.length || 1),
      ...themeIcons(),
    };
  }

  function makeHqc() {
    return {
      selectPage(args) {
        const idx = Number(args && args.index);
        if (!isFinite(idx) || idx < 0) return;
        host.setPageIndex(idx);
      },
      selectObj(args) {
        const idx = Number(args && args.index);
        if (!isFinite(idx) || idx < 0) return;
        host.selectSymbol?.(idx);
      },
      selectPin(args) {
        host.selectPin?.(args || {});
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

  /** 电源/地、离页符、端口、标题栏：不是可放置元件。 */
  function isPlainSymbol(group) {
    const k = group && group.symbolKind;
    return k === "power" || k === "offpage" || k === "port" || k === "title";
  }

  /**
   * @param {object|null} group symbol group or null to clear
   * @param {number|null|undefined} pinIndex selected pin row index
   */
  function showSelection(group, pinIndex) {
    if (!rightApi || typeof rightApi.setData !== "function") return;
    if (!group) {
      rightApi.setData({
        hasSelection: false,
        noSelection: true,
        selectedGroupId: -1,
        selectedPinIndex: -1,
        showCompPins: false,
        compPropRows: [],
        compPinRows: [],
      });
      return;
    }
    const plain = isPlainSymbol(group);
    let props = Array.isArray(group.props) ? group.props.slice() : [];
    if (!props.length) {
      props = [
        { key: "名称", value: String(group.detail || group.value || group.title || "") },
        { key: "值", value: String(group.value || "") },
        { key: "位号", value: String(group.title || "") },
        { key: "PCB封装", value: String(group.detail || "") },
      ].filter((r) => r.value);
    }
    if (plain || (group && group.symbolKind === "block")) {
      props = props.filter((r) => r.key !== "位号" && r.key !== "PCB封装");
    }
    if (group && group.symbolKind === "block" && !props.some((r) => r.key === "原理图名称")) {
      const schName = String(group.detail || "");
      if (schName) props.push({ key: "原理图名称", value: schName });
    }
    const pinSel =
      pinIndex != null && isFinite(Number(pinIndex)) && Number(pinIndex) >= 0
        ? Number(pinIndex)
        : -1;
    let pins = !plain && Array.isArray(group.pins)
      ? group.pins.map((p, i) =>
          Object.assign({}, p, {
            index: i,
            selected: pinSel >= 0 && i === pinSel,
          })
        )
      : [];
    // Keep scene order (matches canvas pinIndex); do not re-sort by number.
    rightApi.setData({
      hasSelection: true,
      noSelection: false,
      selectedGroupId: Number(group.id),
      selectedPinIndex: plain ? -1 : pinSel,
      showCompPins: !plain,
      generalExpanded: true,
      pinsExpanded: !plain,
      compPropRows: props,
      compPinRows: pins,
    });
    if (leftApi && typeof leftApi.setData === "function") {
      leftApi.setData({
        currentComponentId:
          pinSel >= 0 ? `pin_${group.id}_${pinSel}` : `obj_${group.id}`,
        currentNetId: pinSel >= 0 ? `netpin_${group.id}_${pinSel}` : "",
      });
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
    if (leftApi && typeof leftApi.setData === "function") {
      leftApi.setData(patch);
    }
    if (rightApi && typeof rightApi.setData === "function") {
      rightApi.setData({
        pageName: patch.pageName,
        pageNo: patch.pageNo,
        pageCount: patch.pageCount,
        host_theme: patch.host_theme,
      });
    }
  }

  async function start() {
    await Promise.all([mountLeft(), mountRight()]);
    refreshData();
  }

  return { start, refreshData, mountLeft, mountRight, showSelection };
}
