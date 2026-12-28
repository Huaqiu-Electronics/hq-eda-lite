/**
 * SchView 左右 HQML dock：挂载 builtin.sch.leftpanel / builtin.sch.property。
 */
import { openPluginPanel } from "/webview/webHqml.js?v=bindinput-1";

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
          title: String(node.title || "PAGE1") + (doc.pages?.[idx]?.dirty ? "*" : ""),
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
          title: leafTitle + (pg?.dirty ? "*" : ""),
          icon: ICONS.page,
        });
      } else {
        looseLeaves.push({
          id: leafId,
          title: (parts[0] || raw) + (pg?.dirty ? "*" : ""),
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

  function isNamedNetSymbol(group) {
    const k = group && group.symbolKind;
    return k === "power" || k === "offpage" || k === "port";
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

  function pinHotspot(group, pin, index) {
    let x = pin && pin.x;
    let y = pin && pin.y;
    if (x == null || y == null) {
      const c = (group.connPts || [])[index];
      if (!c) return null;
      x = c.x;
      y = c.y;
    }
    if (x == null || y == null) return null;
    return { x, y };
  }

  /**
   * 导线端点吸附到最近 part 管脚，供网络树第三层显示 REF.NUM。
   * @param {any} page
   * @param {{x:number,y:number}} pt
   * @param {number} tol
   */
  function nearestPartPin(page, pt, tol) {
    /** @type {{ groupId:number, ref:string, pinIndex:number, number:string, d:number }|null} */
    let best = null;
    for (const g of page.groups || []) {
      if (!isPartSymbol(g)) continue;
      const pins = g.pins || [];
      for (let i = 0; i < pins.length; i++) {
        const pin = pins[i] || {};
        const hot = pinHotspot(g, pin, i);
        if (!hot) continue;
        const d = Math.hypot(pt.x - hot.x, pt.y - hot.y);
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

  /**
   * 空网名时从邻近电源/离页符/端口取 Name。
   * @param {any} page
   * @param {{x:number,y:number}} pt
   * @param {number} tol
   * @returns {string}
   */
  function nearestNamedNet(page, pt, tol) {
    let best = null;
    for (const g of page.groups || []) {
      if (!g || g.kind !== "symbol" || !isNamedNetSymbol(g)) continue;
      const name = asciiUpper(String(g.title || g.value || "").trim());
      if (!name || name.startsWith("$")) continue;
      const spots = [];
      const pins = g.pins || [];
      for (let i = 0; i < pins.length; i++) {
        const hot = pinHotspot(g, pins[i], i);
        if (hot) spots.push(hot);
      }
      if (!spots.length && Array.isArray(g.connPts)) {
        for (const c of g.connPts) if (c) spots.push(c);
      }
      for (const s of spots) {
        const d = Math.hypot(pt.x - s.x, pt.y - s.y);
        if (d <= tol && (!best || d < best.d)) best = { name, d };
      }
    }
    return best ? best.name : "";
  }

  /**
   * 全设计元件树：根原理图(总数) → occ 文件夹 → 元件 → 管脚。
   * @param {object} doc
   * @param {any[]} pages
   * @param {any[]} objIndexRows
   */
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
    /** @type {Map<string, {id:string,title:string,icon:string,children:any[],wireHits:any[],_seen:Set<string>}>} */
    const netMap = new Map();
    const pinTol = 8;

    (pages || []).forEach((page, pageIndex) => {
      const wires = (page.groups || []).filter((g) => g && g.kind === "wire");
      for (const g of wires) {
        let name = asciiUpper(String(g.title || "").trim());
        if (!name || name.startsWith("$")) {
          name = "";
          for (const pt of g.connPts || []) {
            if (!pt) continue;
            name = nearestNamedNet(page, pt, pinTol);
            if (name) break;
          }
        }
        if (!name) name = `N${pageIndex}_${g.id}`;
        let node = netMap.get(name);
        if (!node) {
          node = {
            id: `net_${name}`,
            title: name,
            icon: ICONS.net,
            children: [],
            wireHits: [],
            _seen: new Set(),
          };
          netMap.set(name, node);
        }
        node.wireHits.push({ pageIndex, groupId: Number(g.id) });
        for (const pt of g.connPts || []) {
          if (!pt) continue;
          const hit = nearestPartPin(page, pt, pinTol);
          if (!hit) continue;
          const refUp = asciiUpper(hit.ref);
          const pinTitle = `${refUp}.${hit.number}`;
          if (node._seen.has(pinTitle)) continue;
          node._seen.add(pinTitle);
          const pinId = `netpin_${pageIndex}_${hit.groupId}_${hit.pinIndex}`;
          objIndexRows.push({
            id: pinId,
            index: hit.groupId,
            groupId: hit.groupId,
            pinIndex: hit.pinIndex,
            pageIndex,
          });
          node.children.push({
            id: pinId,
            title: pinTitle,
            icon: ICONS.pin,
            groupId: hit.groupId,
            pinIndex: hit.pinIndex,
            pageIndex,
          });
        }
      }
    });

    const netChildren = Array.from(netMap.values())
      .map((n) => {
        const { _seen, ...rest } = n;
        rest.children.sort((a, b) =>
          String(a.title).localeCompare(String(b.title), undefined, {
            numeric: true,
            sensitivity: "base",
          })
        );
        objIndexRows.push({
          id: rest.id,
          kind: "net",
          netName: rest.title,
          wireHits: rest.wireHits,
          pageIndex: rest.wireHits.length ? rest.wireHits[0].pageIndex : 0,
          groupId: rest.wireHits.length ? rest.wireHits[0].groupId : -1,
          index: rest.wireHits.length ? rest.wireHits[0].groupId : -1,
        });
        return rest;
      })
      .sort((a, b) =>
        String(a.title).localeCompare(String(b.title), undefined, {
          numeric: true,
          sensitivity: "base",
        })
      );

    return [
      {
        id: "net_root",
        title: `Net(${netChildren.length})`,
        icon: ICONS.net,
        children: netChildren,
      },
    ];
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
    const built = buildFileTreeOcc(fileName + (doc?.dirty ? "*" : ""), doc);
    const fileTree = built.fileTree;
    const pageIndexRows = built.pageIndexRows;
    const pageIndexById = built.pageIndexById || {};

    /** @type {{ id:string, index:number, groupId?:number, pinIndex?:number, pageIndex?:number, kind?:string, wireHits?:any[] }[]} */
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
        const idx = Number(args && args.index);
        if (!isFinite(idx) || idx < 0) return;
        host.setPageIndex(idx);
      },
      selectObj(args) {
        const idx = Number(args && args.index);
        if (!isFinite(idx) || idx < 0) return;
        host.selectSymbol?.(idx, args || {});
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
      const pi = Number(host.getPageIndex?.()) | 0;
      const netTitle = group.kind === "wire" ? asciiUpper(String(group.title || "").trim()) : "";
      leftApi.setData({
        currentComponentId:
          pinSel >= 0 ? `pin_${pi}_${group.id}_${pinSel}` : `obj_${pi}_${group.id}`,
        currentNetId:
          pinSel >= 0
            ? `netpin_${pi}_${group.id}_${pinSel}`
            : netTitle
              ? `net_${netTitle}`
              : "",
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
