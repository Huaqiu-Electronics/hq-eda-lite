/**
 * SchView 左右 HQML dock：挂载 builtin.sch.leftpanel / builtin.sch.property。
 */
import { openPluginPanel } from "/webview/webHqml.js?v=sch-panels-4";

const LEFT_ID = "builtin.sch.leftpanel";
const LEFT_BUNDLE = "left_panel";
const PROP_ID = "builtin.sch.property";
const PROP_BUNDLE = "property";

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

  /**
   * 文件树：Design Resources → 文档 →（可选按 / 前缀分组）→ 页。
   * 标题含 `/` 为 4 层；不含则为 3 层。
   * @param {string} fileName
   * @param {any[]} pages
   */
  function buildFileTree(fileName, pages) {
    /** @type {Map<string, { id:string, title:string, children:any[] }>} */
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
          folder = {
            id: `folder_${folderTitle}`,
            title: folderTitle,
            children: [],
          };
          folders.set(folderTitle, folder);
        }
        folder.children.push({ id: leafId, title: leafTitle });
      } else {
        looseLeaves.push({
          id: leafId,
          title: parts[0] || raw,
        });
      }
    });

    const docChildren = Array.from(folders.values()).concat(looseLeaves);
    const fileTree = [
      {
        id: "design_resources",
        title: "Design Resources",
        children: [
          {
            id: "sch_doc",
            title: fileName || "Schematic",
            children: docChildren,
          },
        ],
      },
    ];
    return { fileTree, pageIndexRows };
  }

  function buildTrees(doc, pageIndex) {
    const pages = (doc && doc.pages) || [];
    const fileName = doc && doc.path ? String(doc.path).split(/[/\\]/).pop() : "Schematic";
    const built = buildFileTree(fileName, pages);
    const fileTree = built.fileTree;
    const pageIndexRows = built.pageIndexRows;

    const page = pages[pageIndex] || pages[0] || { groups: [], title: "" };
    const groups = page.groups || [];
    const symbols = groups.filter((g) => g && g.kind === "symbol");
    const wires = groups.filter((g) => g && g.kind === "wire");

    const componentTree = [
      {
        id: "comp_root",
        title: `${page.title || "SCHEMATIC"}(${symbols.length})`,
        children: symbols.map((g) => ({
          id: `obj_${g.id}`,
          title: g.value ? `${g.title} (${g.value})` : String(g.title || g.id),
        })),
      },
    ];

    /** @type {Map<string, {id:string,title:string,children:any[]}>} */
    const netMap = new Map();
    for (const g of wires) {
      const name = String(g.title || "").trim() || `N${g.id}`;
      let node = netMap.get(name);
      if (!node) {
        node = { id: `net_${name}`, title: name, children: [] };
        netMap.set(name, node);
      }
      node.children.push({
        id: `netpin_${g.id}`,
        title: g.detail || g.value || `seg ${g.id}`,
      });
    }
    const netChildren = Array.from(netMap.values()).sort((a, b) =>
      String(a.title).localeCompare(String(b.title))
    );
    const netTree = [
      {
        id: "net_root",
        title: `Net(${netChildren.length})`,
        children: netChildren,
      },
    ];

    const objIndexRows = symbols.map((g) => ({ id: `obj_${g.id}`, index: Number(g.id) }));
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
      setPageMeta() {},
      syncPageMeta() {},
      setGridOptions(args) {
        host.setGridOptions?.(args || {});
      },
      setGridReference() {},
    };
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
        compPropRows: [],
        compPinRows: [],
      });
      return;
    }
    let props = Array.isArray(group.props) ? group.props.slice() : [];
    if (!props.length) {
      props = [
        { key: "名称", value: String(group.detail || group.value || group.title || "") },
        { key: "值", value: String(group.value || "") },
        { key: "位号", value: String(group.title || "") },
        { key: "PCB封装", value: String(group.detail || "") },
      ].filter((r) => r.value);
    }
    const pinSel =
      pinIndex != null && isFinite(Number(pinIndex)) && Number(pinIndex) >= 0
        ? Number(pinIndex)
        : -1;
    let pins = Array.isArray(group.pins)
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
      selectedPinIndex: pinSel,
      generalExpanded: true,
      pinsExpanded: true,
      compPropRows: props,
      compPinRows: pins,
    });
    if (leftApi && typeof leftApi.setData === "function") {
      leftApi.setData({ currentComponentId: `obj_${group.id}` });
    }
  }

  async function mountLeft() {
    if (!leftMount) return;
    leftMount.innerHTML = "";
    const lang = host.getLang?.() === "en" ? "en" : "zh";
    try {
      window.__PCBVIEW__ = Object.assign({}, window.__PCBVIEW__ || {}, {
        theme: host.getTheme?.() || "light",
        lang,
      });
      leftApi = await openPluginPanel(
        `/api/plugins/${LEFT_ID}/`,
        LEFT_BUNDLE,
        leftMount,
        makeHqc(),
        undefined,
        undefined,
        {
          initialData: {
            ...buildTrees(host.getDoc(), host.getPageIndex()),
            activeTab: "files",
          },
          loadBothLocales: true,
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
      window.__PCBVIEW__ = Object.assign({}, window.__PCBVIEW__ || {}, {
        theme: host.getTheme?.() || "light",
        lang,
      });
      const trees = buildTrees(host.getDoc(), host.getPageIndex());
      rightApi = await openPluginPanel(
        `/api/plugins/${PROP_ID}/`,
        PROP_BUNDLE,
        rightMount,
        makeHqc(),
        undefined,
        undefined,
        {
          initialData: {
            pageName: trees.pageName,
            pageNo: trees.pageNo,
            pageCount: trees.pageCount,
            host_theme: trees.host_theme,
          },
          loadBothLocales: true,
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
