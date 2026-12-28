// 层显示（LeftPanelDemo）— 把 HQML 四件套页面（pages/left_panel）注入宿主左侧 dock。
// 复用华秋小程序容器的完整生命周期（编译 + 数据绑定 + setData），与右侧 Command 同一套
// showCommandPanel 机制；区别仅在交给宿主前把命令面板 slot 设为 "left"，从而落到左 dock。
// i18n：页面文案放在插件 i18n/*.yaml；loadPage 会注入为 data.i18n。
//       HqmlBundle 会按宿主语言合并 data.i18n，并在语言切换时自动刷新页面数据。
// 面板名对齐 pcbEdit：英文 Layer，中文「层显示」。

const CMD_LEFT_PANEL = "left_panel_demo";
const LEFT_PANEL_BUNDLE = "left_panel";
const INPUT_NAME_BUNDLE = "input_name";
const FILL_STYLE_BUNDLE = "fill_style";
const FILL_STYLE_COMPACT_BUNDLE = "fill_style_compact";
const TOPIC_LANGUAGE_APPLY = "pcb.ctrl.config.language.apply";
const TOPIC_THEME_APPLY = "pcb.ctrl.config.theme.apply";
const TOPIC_LAYER_SCHEMA_SNAPSHOT = "pcb.data.layer_schema.snapshot";
const TOPIC_LAYER_VISIBILITY = "pcb.data.layer_schema.layer_visibility_changed";
const TOPIC_LAYER_STACK_CHANGED = "pcb.data.layer_stack.changed";
const TOPIC_WS_REBIND = "ctrl.mainWindowWorkspaceRebind";
const TOPIC_WS_REBIND_ALT = "mainWindowWorkspaceRebind";
const SQL_LAYER_SCHEMA_LAYERS =
  "select top_layer_type, top_layer_id, top_layer_title, ordinal, layer_type, layer_id, title, visible, selectable, color, alpha, fill_method, fill_angle, fill_pitch, fill_width, is_current, layer_function from runtime.layer_schema_layers order by top_layer_type, ordinal";
const SQL_VIEW_OPTIONS =
  "select top_view_type, top_view_id, top_view_title, ordinal, view_type, view_id, title, visible, color, alpha, fill_method, fill_angle, fill_pitch, fill_width from runtime.view_options order by top_view_type, ordinal";
const SQL_VIEW_GRAY = "select grayscale from runtime.view_gray";
const LAYER_CHECKBOX_BLACK_CHECKED_ICON = "icons/black/checked.png";
const LAYER_CHECKBOX_BLACK_UNCHECKED_ICON = "icons/black/unchecked.png";
const LAYER_CHECKBOX_LIGHT_CHECKED_ICON = "icons/light/checked.png";
const LAYER_CHECKBOX_LIGHT_UNCHECKED_ICON = "icons/light/unchecked.png";
const LAYER_VISIBILITY_DARK_OPEN_ICON = "icons/black/LayerDisPlayOpen.png";
const LAYER_VISIBILITY_DARK_CLOSE_ICON = "icons/black/LayerDisPlayClose.png";
const LAYER_VISIBILITY_LIGHT_OPEN_ICON = "icons/light/LayerDisPlayOpenLight.png";
const LAYER_VISIBILITY_LIGHT_CLOSE_ICON = "icons/light/LayerDisPlayCloseLight.png";
const LAYER_TREE_DARK_EXPAND_ICON = "icons/black/LayerDisPlayDownArrow.png";
const LAYER_TREE_DARK_COLLAPSE_ICON = "icons/black/LayerDisPlayRightArrow.png";
const LAYER_TREE_LIGHT_EXPAND_ICON = "icons/light/LayerDisPlayDownArrowLight.png";
const LAYER_TREE_LIGHT_COLLAPSE_ICON = "icons/light/LayerDisPlayRightArrowLight.png";
let gRuntime = null;
let gLeftPanelContainer = null;
let gLanguageSubscriptionInstalled = false;
let gLayerSchemaSubscriptionInstalled = false;
let gWsRebindSubscriptionInstalled = false;
let gLanguagePollStarted = false;
let gLastPanelLang = "";
let gLastPanelTheme = "";
let gLayerSchemaQueryGen = 0;
let gViewOptionsQueryGen = 0;
let gViewGrayQueryGen = 0;
let gLeftPanelDataQueryGen = 0;
let gLayerSchemaReloadTimer = 0;
/** 合并多次 setData：非空时 apply* 只写入该对象，由调用方一次 setData。 */
let gLeftPanelSetDataBatch = null;
/** 开关层 setData 基准是否已跑过（开板后自动测一次）。 */
let gVisSetDataBenchDone = false;
/** 下次层表重查时强制整树替换（击败 tree-view 在稳定 node-key 下缓存旧 title）。 */
let gForceLayerTreeReload = false;
/** 显示方案快照：键为下拉名称，值为导入/保存时的层显示 JSON；切换方案才写回界面。 */
let gLayerAppearanceSchemes = {};
/** 当前已应用到层显示界面的方案名；不能读页面 selectedLayerSetIndex，picker 会先改选中项再发事件。 */
let gActiveLayerSetName = "Default";
/** 正在把方案写回 LayerSchema 时置位，避免切换过程中的二次刷新互相覆盖。 */
let gApplyingLayerAppearanceScheme = false;
// 当前面板的工作层由绑定主窗确认。SQL 仍提供层树，首个快照前也提供初始工作层。
const layerBinding = {
  windowName: "", target: "", workspaceId: "", revision: 0,
  commandTarget: null,
  confirmed: "", pending: "", request: 0, switching: false,
};

/** 图层写操作跟随面板所属窗口，切换中不允许写入旧工程。 */
function executeLayerCommand(rt, line) {
  var target = layerBinding.commandTarget;
  function reloadOnFailure() {
    // 异步返回时可能已经切换工程，新面板由自己的快照刷新。
    var current = layerBinding.commandTarget;
    if (layerBinding.switching || (current !== target && (!current || !target ||
        current.targetWindowId !== target.targetWindowId ||
        current.targetWorkspaceId !== target.targetWorkspaceId))) return;
    gForceLayerTreeReload = true;
    scheduleLayerSchemaReload(rt);
  }
  if (layerBinding.switching || (!target && layerBinding.target)) {
    reloadOnFailure();
    return Promise.resolve(1);
  }
  try {
    // 首次打开尚无快照时保留默认入口，换绑后必须收到明确目标。
    var result = target ? rt.executeCmdlet(line, target) : rt.executeCmdlet(line);
    if (result && typeof result.then === "function") {
      return result.then(function (rc) {
        if (Number(rc) !== 0) reloadOnFailure();
        return rc;
      }, function (error) {
        reloadOnFailure();
        throw error;
      });
    }
    if (Number(result) !== 0) reloadOnFailure();
    return result;
  } catch (error) {
    reloadOnFailure();
    throw error;
  }
}

/** 已展示的面板换板时立即作废在途查询，不能等到下一轮定时器才作废。 */
function invalidateLayerQueries() {
  if (gLeftPanelContainer && !gLeftPanelContainer.closed) {
    ++gLeftPanelDataQueryGen;
    ++gLayerSchemaQueryGen;
  }
}

/** 同一主窗的快照跨工作区递增，三条总线可能重复投递同一版。 */
function acceptLayerSnapshot(payload) {
  var win = String(payload.mainWindowContextId || "");
  var workspace = String(payload.workspaceObjectName || "");
  var revision = Number(payload.revision || 0);
  if (win && layerBinding.windowName && win !== layerBinding.windowName) return false;
  if (workspace && layerBinding.target && workspace !== layerBinding.target) return false;
  if (revision && revision <= layerBinding.revision) return false;
  var id = String(payload.currentLayerId || "");
  if (!id) return true;
  var workspaceId = String(payload.workspaceId || "");
  if (workspaceId && workspaceId !== layerBinding.workspaceId) {
    gForceLayerTreeReload = true;
    layerBinding.workspaceId = workspaceId;
  }
  layerBinding.windowName = win || layerBinding.windowName;
  // 只从已通过窗口、工作区和版本校验的快照成对取得命令目标。
  if (payload.targetWindowId && payload.targetWorkspaceId) {
    layerBinding.commandTarget = {
      targetWindowId: Number(payload.targetWindowId),
      targetWorkspaceId: Number(payload.targetWorkspaceId)
    };
  }
  layerBinding.revision = revision || layerBinding.revision;
  layerBinding.confirmed = id;
  layerBinding.pending = "";
  ++layerBinding.request;
  invalidateLayerQueries();
  // 切层回执不依赖视图、灰度查询成功；换板时等新树和当前层一起提交。
  var panel = gLeftPanelContainer;
  if (!gForceLayerTreeReload && panel && !panel.closed && panel.data &&
      panel.data.currentLayerId !== id) {
    leftPanelSetData({ currentLayerId: id });
  }
  return true;
}

// 兼容旧宿主：部分内置 HqmlBundle 版本在 applyI18nToData 内部查找裸 normalizeLocaleTag。
var normalizeLocaleTag =
  typeof globalThis !== "undefined" &&
  globalThis.PcbHqmlBundleNs &&
  typeof globalThis.PcbHqmlBundleNs.normalizeLocaleTag === "function"
    ? globalThis.PcbHqmlBundleNs.normalizeLocaleTag
    : function (tag) {
        return String(tag || "").trim().replace(/_/g, "-").toLowerCase();
      };

App({
  onAppInit() {
    gRuntime = this.runtime;
    gRuntime.registerCommandCallback(
      CMD_LEFT_PANEL,
      (_args) => openLeftPanel(gRuntime),
      panelTitleForLang(gRuntime),
      panelDescForLang(gRuntime)
    );
  },
  onWndInit() {
    gRuntime = this.runtime;
    // 左侧 dock 改由宿主 interactive_ready 后触发 CMD_LEFT_PANEL，避免与第四波插件装载争用事件循环。
    installLanguageLiveRefresh(gRuntime);
  },
});

function currentHostLang(runtime) {
  try {
    return String(runtime.hostLang() || "zh-CN");
  } catch (_e) {
    return "zh-CN";
  }
}

function currentHostTheme(runtime) {
  try {
    return String(runtime.hostTheme() || "light");
  } catch (_e) {
    return "light";
  }
}

function normLang(l) {
  return String(l || "").toLowerCase().indexOf("zh") === 0 ? "zh-CN" : "en-US";
}

/**
 * @brief 层显示面板短名（对齐 pcbEdit dock：Layer / 层显示）。
 * @param {*} runtime 插件 runtime。
 * @returns {string} 当前宿主语言下的面板标题。
 */
function panelTitleForLang(runtime) {
  return normLang(currentHostLang(runtime)) === "zh-CN" ? "层显示" : "Layer";
}

/**
 * @brief 打开层显示命令的说明文案。
 * @param {*} runtime 插件 runtime。
 * @returns {string} 当前宿主语言下的命令说明。
 */
function panelDescForLang(runtime) {
  return normLang(currentHostLang(runtime)) === "zh-CN"
    ? "打开层显示面板"
    : "Open the layer display panel";
}

function normTheme(theme) {
  return String(theme || "").toLowerCase().indexOf("dark") >= 0 ? "dark" : "light";
}

function applyLayerThemeIcons(data, theme) {
  if (!data || typeof data !== "object") {
    return;
  }
  var normalized = normTheme(theme);
  data.host_theme = normalized;
  data.layerCheckboxCheckedIcon =
    normalized === "dark" ? LAYER_CHECKBOX_BLACK_CHECKED_ICON : LAYER_CHECKBOX_LIGHT_CHECKED_ICON;
  data.layerCheckboxUncheckedIcon =
    normalized === "dark" ? LAYER_CHECKBOX_BLACK_UNCHECKED_ICON : LAYER_CHECKBOX_LIGHT_UNCHECKED_ICON;
  data.layerVisibilityOpenIcon =
    normalized === "dark" ? LAYER_VISIBILITY_DARK_OPEN_ICON : LAYER_VISIBILITY_LIGHT_OPEN_ICON;
  data.layerVisibilityCloseIcon =
    normalized === "dark" ? LAYER_VISIBILITY_DARK_CLOSE_ICON : LAYER_VISIBILITY_LIGHT_CLOSE_ICON;
  // 切换主题时重新取当前状态对应的图片，避免 All 保留上一主题的配色。
  data.allVisibilityIcon = layerEyeIcon(data, data.allVisible, data.allPartial);
  data.layerTreeExpandIcon =
    normalized === "dark" ? LAYER_TREE_DARK_EXPAND_ICON : LAYER_TREE_LIGHT_EXPAND_ICON;
  data.layerTreeCollapseIcon =
    normalized === "dark" ? LAYER_TREE_DARK_COLLAPSE_ICON : LAYER_TREE_LIGHT_COLLAPSE_ICON;
  var grayOn =
    data.viewGray === true ||
    data.viewGray === 1 ||
    String(data.viewGray) === "1" ||
    String(data.viewGray).toLowerCase() === "true";
  data.viewGrayIcon = grayOn ? data.layerCheckboxCheckedIcon : data.layerCheckboxUncheckedIcon;
}

function boolFromSql(v) {
  var s = String(v == null ? "" : v).toLowerCase();
  return s === "true" || s === "1" || s === "yes" || s === "on";
}

function queryRowsAsObjects(ds) {
  var columns = ds && ds.columns ? ds.columns : [];
  var rows = ds && ds.rows ? ds.rows : [];
  var out = [];
  for (var i = 0; i < rows.length; i++) {
    var row = rows[i];
    var obj = {};
    for (var c = 0; c < columns.length; c++) {
      obj[String(columns[c])] = row && row[c] != null ? row[c] : "";
    }
    out.push(obj);
  }
  return out;
}

/**
 * @brief 解析 Conductor 分组 S/P 徽标悬停文案。
 * @param {string} key 徽标键，通常为 "S" 或 "P"。
 * @returns {string} 提示文本；未知键返回空串。
 * @details 优先读页面 data.badgeTooltips（i18n 可覆盖）；缺省回退英文 Signal/Plane layer。
 */
function layerBadgeTooltipText(key) {
  var want = String(key || "");
  var data = gLeftPanelContainer && gLeftPanelContainer.data ? gLeftPanelContainer.data : null;
  var tips = data && data.badgeTooltips ? data.badgeTooltips : null;
  if (tips && typeof tips.length === "number") {
    for (var i = 0; i < tips.length; i++) {
      var item = tips[i];
      if (item && String(item.key) === want && item.text != null && String(item.text).length) {
        return String(item.text);
      }
    }
  } else if (tips && typeof tips === "object" && tips[want] != null) {
    return String(tips[want]);
  }
  if (want === "S") {
    return "Signal layer";
  }
  if (want === "P") {
    return "Plane layer";
  }
  return "";
}

/**
 * @brief 把当前语言的 S/P 提示写回图层树徽标，供 tree-view 徽标自身 tooltip 字段使用。
 * @param {object} data 面板 data；可空。
 * @returns {boolean} 是否改写了任一徽标。
 */
function stampLayerBadgeTooltips(data) {
  if (!data || !data.layerTree || typeof data.layerTree.length !== "number") {
    return false;
  }
  var changed = false;
  for (var i = 0; i < data.layerTree.length; i++) {
    var node = data.layerTree[i];
    if (!node || !node.badges || typeof node.badges.length !== "number") {
      continue;
    }
    for (var j = 0; j < node.badges.length; j++) {
      var badge = node.badges[j];
      if (!badge || typeof badge !== "object") {
        continue;
      }
      var tip = layerBadgeTooltipText(badge.key);
      if (String(badge.tooltip || "") !== tip) {
        badge.tooltip = tip;
        changed = true;
      }
    }
  }
  return changed;
}

/** 按叠层统计口径分类。未匹配物理层的行不参与任何一组。 */
function conductorBadgeKey(value) {
  var role = String(value || "").trim().toLowerCase();
  // Mixed 独立于两类开关，仍可通过单层和分组眼睛控制。
  return role === "signal" ? "S" : role === "plane" ? "P" : "";
}

/** 仅在同类层非空且全部显示时点亮，部分显示时下次点击全开。 */
function syncConductorBadges(group) {
  if (!group.badges) return;
  var layers = listFromMaybeArray(group.children);
  group.badges = listFromMaybeArray(group.badges).map(function (badge) {
    var matching = layers.filter(function (layer) { return layer.conductorKey === badge.key; });
    return { key: badge.key, label: badge.label, tooltip: badge.tooltip,
      active: matching.length > 0 && matching.every(function (layer) { return layer.visible === true; }) };
  });
}

function layerTreeFromQueryRows(rows) {
  // 虚拟表以文本传输列值；按数值序号恢复宿主层序，不能沿用 SQL 的字典序。
  rows = rows.slice().sort(function (a, b) {
    return Number(a.top_layer_type) - Number(b.top_layer_type) ||
      Number(a.ordinal) - Number(b.ordinal);
  });
  var groups = [];
  var byGroup = {};
  var selectableLayerIds = [];
  var currentLayerId = "";
  var selected = layerBinding.pending || layerBinding.confirmed;
  var selectedExists = false;
  for (var i = 0; i < rows.length; i++) {
    var row = rows[i] || {};
    var groupId = String(row.top_layer_id || "");
    if (!groupId) {
      groupId = "group_" + String(row.top_layer_title || "layers").toLowerCase().replace(/\s+/g, "_");
    }
    var group = byGroup[groupId];
    if (!group) {
      const groupTitle = String(row.top_layer_title || groupId);
      const topLayerType = Number(row.top_layer_type) || 0;
      group = {
        id: groupId,
        title: groupTitle,
        kind: "group",
        topLayerType: topLayerType,
        visible: false,
        children: [],
      };
      // 先建按钮，等分组内所有导体层到齐后统一计算亮灭。
      if (topLayerType === 0 || groupId === "group_conductor" || groupTitle.toLowerCase() === "conductor") {
        group.badges = [
          { key: "S", label: "S", active: false, tooltip: layerBadgeTooltipText("S") },
          { key: "P", label: "P", active: false, tooltip: layerBadgeTooltipText("P") },
        ];
      }
      byGroup[groupId] = group;
      groups.push(group);
    }
    var layerId = String(row.layer_id || "");
    if (!layerId) {
      continue;
    }
    var visible = boolFromSql(row.visible);
    var selectable = boolFromSql(row.selectable);
    var layer = {
      id: layerId,
      conductorKey: group.badges ? conductorBadgeKey(row.layer_function) : "",
      layerType: Number(row.layer_type) || 0,
      title: String(row.title || layerId),
      kind: "layer",
      isLayer: true,
      visible: visible,
      selectable: selectable,
      color: String(row.color || "#ffffff"),
      alpha: Number(row.alpha) || 255,
      fillMode: appearanceFillMode(row.fill_method, "solid"),
      fillAngle: Number(row.fill_angle) || 0,
      fillPitch: Number(row.fill_pitch) || 5,
      fillWidth: Number(row.fill_width) || 1,
    };
    group.children.push(layer);
    if (layerId === selected) selectedExists = true;
    if (selectable) {
      selectableLayerIds.push(layerId);
    }
    if (boolFromSql(row.is_current)) {
      currentLayerId = layerId;
    }
  }
  // 使用稳定层 ID，不能用另一工作区查询到的 is_current 覆盖点击或主窗确认。
  if (selectedExists) currentLayerId = selected;
  for (var g = 0; g < groups.length; g++) {
    var children = groups[g].children || [];
    groups[g].visible = layerGroupVisibility(children);
    syncConductorBadges(groups[g]);
    var allSelectable = children.length > 0;
    for (var j = 0; j < children.length; j++) {
      if (!children[j].selectable) {
        allSelectable = false;
        break;
      }
    }
    if (allSelectable) {
      selectableLayerIds.push(groups[g].id);
    }
  }
  var visibility = layerGroupVisibility(groups);
  return {
    layerTree: groups,
    selectableLayerIds: selectableLayerIds,
    currentLayerId: currentLayerId || (rows[0] ? String(rows[0].layer_id || "") : ""),
    allVisible: visibility === true,
    allPartial: visibility === 0,
  };
}

/**
 * 层树结构指纹（不含 visible/selectable）。开关层后若仅眼睛变化，用路径合并而非整树替换。
 */
function layerSchemaStructureSig(nodes) {
  var parts = [];
  function walk(list) {
    var arr = listFromMaybeArray(list);
    for (var i = 0; i < arr.length; i++) {
      var n = arr[i] || {};
      parts.push(
        [
          String(n.id || ""),
          String(n.kind || ""),
          String(n.title || ""),
          String(n.conductorKey || ""),
          String(n.color || ""),
          String(Number(n.alpha) || 0),
          String(n.fillMode || ""),
          String(Number(n.fillAngle) || 0),
          String(Number(n.fillPitch) || 0),
          String(Number(n.fillWidth) || 0),
        ].join("\x1f")
      );
      walk(n.children);
    }
  }
  walk(nodes);
  return parts.join("\x1e");
}

/**
 * 层树显示指纹（不含徽标等纯本地态）。用于判断 snapshot 是否只需改 current，避免整树 setData 闪烁。
 */
function layerSchemaTreeSig(nodes) {
  var parts = [];
  function walk(list) {
    var arr = listFromMaybeArray(list);
    for (var i = 0; i < arr.length; i++) {
      var n = arr[i] || {};
      parts.push(
        [
          String(n.id || ""),
          String(n.kind || ""),
          String(n.title || ""),
          String(n.conductorKey || ""),
          String(n.visible),
          n.selectable ? "1" : "0",
          String(n.color || ""),
          String(Number(n.alpha) || 0),
          String(n.fillMode || ""),
          String(Number(n.fillAngle) || 0),
          String(Number(n.fillPitch) || 0),
          String(Number(n.fillWidth) || 0),
        ].join("\x1f")
      );
      walk(n.children);
    }
  }
  walk(nodes);
  return parts.join("\x1e");
}

/**
 * 在结构不变时，把 model 的 visible/selectable 路径合并进 prev（兄弟子树共用引用）。
 * @param {*} prevNodes 页面当前树。
 * @param {*} modelNodes 查询结果树。
 * @return {*} 若有变更则新根，否则原 prevNodes。
 */
function mergeLayerTreeVisFlags(prevNodes, modelNodes) {
  var prevList = listFromMaybeArray(prevNodes);
  var modelList = listFromMaybeArray(modelNodes);
  if (prevList.length !== modelList.length) {
    return modelNodes;
  }
  var changed = false;
  var out = [];
  for (var i = 0; i < prevList.length; i++) {
    var prev = prevList[i] || {};
    var model = modelList[i] || {};
    if (String(prev.id || "") !== String(model.id || "")) {
      return modelNodes;
    }
    var childMerged = mergeLayerTreeVisFlags(prev.children, model.children);
    var visChanged = prev.visible !== model.visible;
    var selChanged = !!prev.selectable !== !!model.selectable;
    var kidsChanged = childMerged !== listFromMaybeArray(prev.children);
    if (!visChanged && !selChanged && !kidsChanged) {
      out.push(prev);
      continue;
    }
    var copy = {};
    for (var k in prev) {
      if (Object.prototype.hasOwnProperty.call(prev, k) && k !== "children") {
        copy[k] = prev[k];
      }
    }
    copy.visible = model.visible;
    if (model.badges) copy.badges = model.badges;
    copy.selectable = !!model.selectable;
    if (kidsChanged) {
      copy.children = childMerged;
    } else if (listFromMaybeArray(prev.children).length) {
      copy.children = prev.children;
    }
    out.push(copy);
    changed = true;
  }
  return changed ? out : prevNodes;
}

function sortedIdSig(ids) {
  return listFromMaybeArray(ids)
    .map(String)
    .slice()
    .sort()
    .join("\x1f");
}

/**
 * View 树结构指纹（不含 visible）。开关 View 眼睛时用于路径合并。
 */
function viewOptionsStructureSig(nodes) {
  var parts = [];
  function walk(list) {
    var arr = listFromMaybeArray(list);
    for (var i = 0; i < arr.length; i++) {
      var n = arr[i] || {};
      parts.push(
        [
          String(n.id || ""),
          String(n.kind || ""),
          String(n.title || ""),
          String(n.color || ""),
          String(Number(n.alpha) || 0),
          n.outline ? "1" : "0",
          String(n.fillMode || ""),
          String(Number(n.fillAngle) || 0),
          String(Number(n.fillPitch) || 0),
          String(Number(n.fillWidth) || 0),
          String(Number(n.topViewType) || Number(n.viewType) || 0),
        ].join("\x1f")
      );
      walk(n.children);
    }
  }
  walk(nodes);
  return parts.join("\x1e");
}

/**
 * View 选项树指纹（不含 Board/Footprint 徽标本地态）。
 * 选层等 snapshot 重查时若指纹不变则跳过 viewTree setData。
 */
function viewOptionsTreeSig(nodes) {
  var parts = [];
  function walk(list) {
    var arr = listFromMaybeArray(list);
    for (var i = 0; i < arr.length; i++) {
      var n = arr[i] || {};
      parts.push(
        [
          String(n.id || ""),
          String(n.kind || ""),
          String(n.title || ""),
          String(n.visible),
          String(n.color || ""),
          String(Number(n.alpha) || 0),
          n.outline ? "1" : "0",
          String(n.fillMode || ""),
          String(Number(n.fillAngle) || 0),
          String(Number(n.fillPitch) || 0),
          String(Number(n.fillWidth) || 0),
          String(Number(n.topViewType) || Number(n.viewType) || 0),
        ].join("\x1f")
      );
      walk(n.children);
    }
  }
  walk(nodes);
  return parts.join("\x1e");
}

/**
 * View 树仅合并 visible（结构不变时路径克隆）。
 * @param {*} prevNodes 当前 viewTree。
 * @param {*} modelNodes 查询结果。
 * @return {*} 有变更则新根，否则原引用。
 */
function mergeViewTreeVisFlags(prevNodes, modelNodes) {
  var prevList = listFromMaybeArray(prevNodes);
  var modelList = listFromMaybeArray(modelNodes);
  if (prevList.length !== modelList.length) {
    return modelNodes;
  }
  var changed = false;
  var out = [];
  for (var i = 0; i < prevList.length; i++) {
    var prev = prevList[i] || {};
    var model = modelList[i] || {};
    if (String(prev.id || "") !== String(model.id || "")) {
      return modelNodes;
    }
    var childMerged = mergeViewTreeVisFlags(prev.children, model.children);
    // 数字 0 表示半开，不能和全开合并为同一状态。
    var visChanged = prev.visible !== model.visible;
    var kidsChanged = childMerged !== listFromMaybeArray(prev.children);
    if (!visChanged && !kidsChanged) {
      out.push(prev);
      continue;
    }
    var copy = {};
    for (var k in prev) {
      if (Object.prototype.hasOwnProperty.call(prev, k) && k !== "children") {
        copy[k] = prev[k];
      }
    }
    copy.visible = model.visible;
    if (kidsChanged) {
      copy.children = childMerged;
    } else if (listFromMaybeArray(prev.children).length) {
      copy.children = prev.children;
    }
    out.push(copy);
    changed = true;
  }
  return changed ? out : prevNodes;
}

function leftPanelSetData(patch) {
  var container = gLeftPanelContainer;
  if (!container || container.closed || !patch || typeof patch !== "object") {
    return;
  }
  var keys = Object.keys(patch);
  if (!keys.length) {
    return;
  }
  if (gLeftPanelSetDataBatch) {
    for (var i = 0; i < keys.length; i++) {
      gLeftPanelSetDataBatch[keys[i]] = patch[keys[i]];
    }
    return;
  }
  container.setData(patch);
}

function applyLayerSchemaQueryResult(ds) {
  var container = gLeftPanelContainer;
  if (!container || container.closed || !container.data) {
    console.log("[LeftPanelDemo] skip layer apply: container unavailable");
    return;
  }
  var rows = queryRowsAsObjects(ds || {});
  if (!rows.length) {
    console.log("[LeftPanelDemo] layer schema query returned no rows");
    return;
  }
  var prev = container.data || {};
  var model = layerTreeFromQueryRows(rows);
  var eyeIcon = layerEyeIcon(prev, model.allVisible, model.allPartial);
  var forceTree = gForceLayerTreeReload;
  gForceLayerTreeReload = false;
  // 结构与显示字段未变时（例如仅 layer_schema.select），只 patch 选中/勾选，勿替换 layerTree。
  if (!forceTree && layerSchemaTreeSig(prev.layerTree) === layerSchemaTreeSig(model.layerTree)) {
    var patch = {};
    if (String(prev.currentLayerId || "") !== String(model.currentLayerId || "")) {
      patch.currentLayerId = model.currentLayerId;
    }
    if (sortedIdSig(prev.selectableLayerIds) !== sortedIdSig(model.selectableLayerIds)) {
      patch.selectableLayerIds = model.selectableLayerIds;
      patch.allSelectable = model.selectableLayerIds.length > 0;
    }
    if (prev.allVisible !== model.allVisible || prev.allPartial !== model.allPartial) {
      patch.allVisibilityIcon = eyeIcon;
      patch.allPartial = model.allPartial;
      patch.allVisible = model.allVisible;
      patch.allVisibleText = model.allVisible ? "o" : "-";
    }
    if (Object.keys(patch).length > 0) {
      leftPanelSetData(patch);
    }
    return;
  }
  // 仅眼睛/可选变化（HQS 已乐观写或 telnet 开关层）：路径合并 visible，勿整树换新对象。
  if (
    !forceTree &&
    layerSchemaStructureSig(prev.layerTree) === layerSchemaStructureSig(model.layerTree)
  ) {
    var mergedTree = mergeLayerTreeVisFlags(prev.layerTree, model.layerTree);
    var visPatch = {};
    if (mergedTree !== prev.layerTree) {
      visPatch.layerTree = mergedTree;
    }
    if (sortedIdSig(prev.selectableLayerIds) !== sortedIdSig(model.selectableLayerIds)) {
      visPatch.selectableLayerIds = model.selectableLayerIds;
      visPatch.allSelectable = model.selectableLayerIds.length > 0;
    }
    if (prev.allVisible !== model.allVisible || prev.allPartial !== model.allPartial) {
      visPatch.allVisibilityIcon = eyeIcon;
      visPatch.allPartial = model.allPartial;
      visPatch.allVisible = model.allVisible;
      visPatch.allVisibleText = model.allVisible ? "o" : "-";
    }
    if (String(prev.currentLayerId || "") !== String(model.currentLayerId || "")) {
      visPatch.currentLayerId = model.currentLayerId;
    }
    if (Object.keys(visPatch).length > 0) {
      leftPanelSetData(visPatch);
    }
    return;
  }
  // Layer Stack 改名后强制先清空再写入，避免 tree-view 按稳定 id 复用旧 label。
  // 批处理模式下空树会被最终 layerTree 覆盖，无需单独刷一帧。
  if (forceTree && !gLeftPanelSetDataBatch) {
    leftPanelSetData({ layerTree: [] });
  }
  leftPanelSetData({
    layerTree: model.layerTree,
    selectableLayerIds: model.selectableLayerIds,
    currentLayerId: model.currentLayerId,
    allVisibilityIcon: eyeIcon,
    allPartial: model.allPartial,
    allVisible: model.allVisible,
    allVisibleText: model.allVisible ? "o" : "-",
    allSelectable: model.selectableLayerIds.length > 0,
    status: String(container.data.statusLayerSchemaLoaded || "Layer schema loaded"),
  });
}

/**
 * 合并短时间内多次 snapshot，避免 setTimeout(0)+gen 与 Promise 排队互相踩掉最后一次 apply。
 * @param {*} runtime
 * @returns {void}
 */
function scheduleLayerSchemaReload(runtime) {
  var rt = runtime || gRuntime;
  if (gLayerSchemaReloadTimer && typeof clearTimeout === "function") {
    clearTimeout(gLayerSchemaReloadTimer);
    gLayerSchemaReloadTimer = 0;
  }
  // 打开工程时主线程可能刚退出阻塞；用 0 延迟合并连发 snapshot，勿再等 50ms。
  if (typeof setTimeout !== "function") {
    reloadLeftPanelDataFromQuery(rt);
    return;
  }
  // 诊断：snapshot 事件到真正开查的排队延迟（singleShot 0）。
  var schedAt = Date.now();
  gLayerSchemaReloadTimer = setTimeout(function () {
    gLayerSchemaReloadTimer = 0;
    console.log(
      "[LeftPanelDemo][layerSwitch] snapshotReload queuedMs=" + (Date.now() - schedAt)
    );
    reloadLeftPanelDataFromQuery(rt);
  }, 0);
}

/**
 * 等层表/视图/灰度三份 query 都 settle。
 * @details runtime.query 返回桥接 thenable（非原生 Promise）；勿用 Promise.all，QJSEngine 下可能永不回调。
 * @param {*} runtime 插件 runtime。
 * @param {function(*,*,*):void} onReady 三份结果。
 * @param {function(*):void} onFail 任一查询失败。
 * @returns {void}
 */
function whenLeftPanelQueriesReady(runtime, onReady, onFail) {
  var pLayer = runtime.query(SQL_LAYER_SCHEMA_LAYERS);
  var pView = runtime.query(SQL_VIEW_OPTIONS);
  var pGray = runtime.query(SQL_VIEW_GRAY);
  pLayer.then(
    function (layerDs) {
      pView.then(
        function (viewDs) {
          pGray.then(
            function (grayDs) {
              onReady(layerDs, viewDs, grayDs);
            },
            onFail
          );
        },
        onFail
      );
    },
    onFail
  );
}

/**
 * 并行查询层表 / 视图 / 灰度，收齐后一次 setData，避免开面板连刷三帧。
 * @param {*} runtime
 * @returns {void}
 */
function reloadLeftPanelDataFromQuery(runtime) {
  // 首次创建有独立的查询回调，不能让换绑期间的定时刷新挤掉该回调。
  if (layerBinding.switching || !gLeftPanelContainer || gLeftPanelContainer.closed) return;
  var rt = runtime || gRuntime;
  if (!rt || typeof rt.query !== "function") {
    console.log("[LeftPanelDemo] runtime.query unavailable");
    return;
  }
  var gen = ++gLeftPanelDataQueryGen;
  ++gLayerSchemaQueryGen;
  ++gViewOptionsQueryGen;
  ++gViewGrayQueryGen;
  // 诊断：三路 runtime.query（层/视图/灰度）+ 一次 setData 的总耗时。
  var queryAt = Date.now();
  var onAll = function (layerDs, viewDs, grayDs) {
    if (gen !== gLeftPanelDataQueryGen) {
      return;
    }
    var queryMs = Date.now() - queryAt;
    var container = gLeftPanelContainer;
    if (!container || container.closed || !container.data) {
      return;
    }
    gLeftPanelSetDataBatch = {};
    var applyAt = Date.now();
    try {
      applyLayerSchemaQueryResult(layerDs || {});
      applyViewOptionsQueryResult(viewDs || {});
      applyViewGrayQueryResult(grayDs || {});
    } finally {
      var batch = gLeftPanelSetDataBatch;
      gLeftPanelSetDataBatch = null;
      // HQS 已乐观写过 currentLayerId / 指纹跳过 view 后，去掉与 data 同值的标量，避免空刷或仅同值 patch。
      if (batch) {
        var data = container.data || {};
        var bk = Object.keys(batch);
        for (var bi = 0; bi < bk.length; bi++) {
          var key = bk[bi];
          var val = batch[key];
          if (val !== null && typeof val === "object") {
            continue;
          }
          if (data[key] === val || String(data[key]) === String(val)) {
            delete batch[key];
          }
        }
      }
      var keyList = batch ? Object.keys(batch) : [];
      if (keyList.length > 0) {
        container.setData(batch);
      }
      console.log(
        "[LeftPanelDemo][layerSwitch] panelReload queryMs=" +
          queryMs +
          " applySetDataMs=" +
          (Date.now() - applyAt) +
          " keys=" +
          keyList.join(",")
      );
    }
  };
  var onFail = function (err) {
    if (gen !== gLeftPanelDataQueryGen) {
      return;
    }
    console.log("[LeftPanelDemo] left panel data query failed", String(err || ""));
  };
  try {
    whenLeftPanelQueriesReady(rt, onAll, onFail);
  } catch (e) {
    console.log("[LeftPanelDemo] left panel data query exception", String(e && e.message ? e.message : e));
  }
}

function reloadLayerSchemaFromQuery(runtime) {
  var rt = runtime || gRuntime;
  if (!rt || typeof rt.query !== "function") {
    console.log("[LeftPanelDemo] runtime.query unavailable");
    return;
  }
  var gen = ++gLayerSchemaQueryGen;
  try {
    rt.query(SQL_LAYER_SCHEMA_LAYERS).then(
      function (ds) {
        if (gen !== gLayerSchemaQueryGen) {
          return;
        }
        applyLayerSchemaQueryResult(ds || {});
      },
      function (err) {
        if (gen !== gLayerSchemaQueryGen) {
          return;
        }
        console.log("[LeftPanelDemo] layer schema query failed", String(err || ""));
      }
    );
  } catch (e) {
    console.log("[LeftPanelDemo] layer schema query exception", String(e && e.message ? e.message : e));
  }
}

function viewTreeFromQueryRows(rows) {
  var groups = [];
  var byGroup = {};
  for (var i = 0; i < rows.length; i++) {
    var row = rows[i] || {};
    var groupId = String(row.top_view_id || "");
    if (!groupId) {
      groupId = "group_" + String(row.top_view_title || "view").toLowerCase().replace(/\s+/g, "_");
    }
    var group = byGroup[groupId];
    if (!group) {
      var topType = Number(row.top_view_type) || 0;
      group = {
        id: groupId,
        title: String(row.top_view_title || groupId),
        kind: "group",
        topViewType: topType,
        visible: false,
        children: [],
      };
      // All Objects 组保留 Board/Footprint 徽标；后端 isBoardVisible/isFootPrintVisible 暂未进 view_options 表，
      // 故此处为前端默认值，徽标开关仍走 onViewBadgeToggle 本地回写（与 layer 徽标一致）。
      if (topType === 0) {
        group.badges = [
          { key: "board", label: "Board", active: true },
          { key: "footprint", label: "Footprint", active: true },
        ];
      }
      byGroup[groupId] = group;
      groups.push(group);
    }
    var viewId = String(row.view_id || "");
    if (!viewId) {
      continue;
    }
    var visible = boolFromSql(row.visible);
    var fillMode = appearanceFillMode(row.fill_method, "solid");
    var node = {
      id: viewId,
      viewType: Number(row.view_type) || 0,
      title: String(row.title || viewId),
      kind: "view",
      visible: visible,
      color: String(row.color || "#ffffff"),
      // 全透明是有效值，重新读取显示项时保留零。
      alpha: row.alpha == null || row.alpha === "" ? 255 : Number(row.alpha),
      outline: fillMode === "outline",
      fillMode: fillMode,
      fillAngle: Number(row.fill_angle) || 0,
      fillPitch: Number(row.fill_pitch) || 5,
      fillWidth: Number(row.fill_width) || 1,
    };
    group.children.push(node);
  }
  // 与 Layers 共用三态汇总，首次打开和宿主回写均按子项的实际状态显示。
  for (var g = 0; g < groups.length; g++) {
    groups[g].visible = layerGroupVisibility(groups[g].children);
  }
  return { viewTree: groups };
}

function applyViewOptionsQueryResult(ds) {
  var container = gLeftPanelContainer;
  if (!container || container.closed || !container.data) {
    return;
  }
  var rows = queryRowsAsObjects(ds || {});
  if (!rows.length) {
    console.log("[LeftPanelDemo] view options query returned no rows");
    return;
  }
  var model = viewTreeFromQueryRows(rows);
  var prev = container.data || {};
  // 切层/可见性未改 View 时指纹相同：勿 setData 整棵 viewTree（此前每次 select 都刷，HQML 约 190ms+）。
  if (viewOptionsTreeSig(prev.viewTree) === viewOptionsTreeSig(model.viewTree)) {
    return;
  }
  // 仅眼睛变化：路径合并，保留未改动的兄弟子树引用。
  if (viewOptionsStructureSig(prev.viewTree) === viewOptionsStructureSig(model.viewTree)) {
    var mergedView = mergeViewTreeVisFlags(prev.viewTree, model.viewTree);
    if (mergedView !== prev.viewTree) {
      leftPanelSetData({ viewTree: mergedView });
    }
    return;
  }
  leftPanelSetData({
    viewTree: model.viewTree,
  });
}

function applyViewGrayQueryResult(ds) {
  var container = gLeftPanelContainer;
  if (!container || container.closed || !container.data) {
    return;
  }
  var rows = queryRowsAsObjects(ds || {});
  // 无行或未写入时默认彩色（关闭灰度）。
  var on = false;
  if (rows.length) {
    var raw = rows[0].grayscale;
    on = raw === true || raw === 1 || String(raw).toLowerCase() === "true" || String(raw) === "1";
  }
  var checked = container.data.layerCheckboxCheckedIcon || "icons/light/checked.png";
  var unchecked = container.data.layerCheckboxUncheckedIcon || "icons/light/unchecked.png";
  var nextGray = on ? 1 : 0;
  var nextIcon = on ? checked : unchecked;
  var prev = container.data || {};
  // 灰度未变则跳过，避免与 viewTree 一并拖进一次昂贵 setData。
  if (Number(prev.viewGray) === nextGray && String(prev.viewGrayIcon || "") === String(nextIcon)) {
    return;
  }
  leftPanelSetData({
    viewGray: nextGray,
    viewGrayIcon: nextIcon,
  });
}

function reloadViewGrayFromQuery(runtime) {
  var rt = runtime || gRuntime;
  if (!rt || typeof rt.query !== "function") {
    return;
  }
  var gen = ++gViewGrayQueryGen;
  try {
    rt.query(SQL_VIEW_GRAY).then(
      function (ds) {
        if (gen !== gViewGrayQueryGen) {
          return;
        }
        applyViewGrayQueryResult(ds || {});
      },
      function (err) {
        if (gen !== gViewGrayQueryGen) {
          return;
        }
        console.log("[LeftPanelDemo] view gray query failed", String(err || ""));
      }
    );
  } catch (e) {
    console.log("[LeftPanelDemo] view gray query exception", String(e && e.message ? e.message : e));
  }
}

/**
 * 通过 cmdlet 设置画布灰度显示。
 * @param {boolean} gray 为 true 时开启亮度灰阶。
 * @returns {Promise<*>} executeCmdlet 结果。
 */
function setViewGray(gray) {
  var rt = gRuntime;
  if (!rt || typeof rt.executeCmdlet !== "function") {
    console.log("[LeftPanelDemo] executeCmdlet unavailable for setViewGray");
    return Promise.resolve(1);
  }
  return executeLayerCommand(rt, "layer_schema.view_gray " + (gray ? "1" : "0"));
}

function reloadViewOptionsFromQuery(runtime) {
  var rt = runtime || gRuntime;
  if (!rt || typeof rt.query !== "function") {
    console.log("[LeftPanelDemo] runtime.query unavailable (view options)");
    return;
  }
  var gen = ++gViewOptionsQueryGen;
  try {
    rt.query(SQL_VIEW_OPTIONS).then(
      function (ds) {
        if (gen !== gViewOptionsQueryGen) {
          return;
        }
        applyViewOptionsQueryResult(ds || {});
      },
      function (err) {
        if (gen !== gViewOptionsQueryGen) {
          return;
        }
        console.log("[LeftPanelDemo] view options query failed", String(err || ""));
      }
    );
  } catch (e) {
    console.log("[LeftPanelDemo] view options query exception", String(e && e.message ? e.message : e));
  }
  reloadViewGrayFromQuery(rt);
}

function langFromLanguageApplyPayload(payloadJson) {
  try {
    var payload = JSON.parse(String(payloadJson || "{}"));
    var raw = String(payload.language || "").trim();
    if (raw && raw.toLowerCase() !== "system") {
      return normLang(raw);
    }
  } catch (_e) {
  }
  return "";
}

function applyI18nToData(data, lang) {
  var ns =
    typeof globalThis !== "undefined" && globalThis.PcbHqmlBundleNs ? globalThis.PcbHqmlBundleNs : null;
  if (ns && typeof ns.applyI18nToData === "function") {
    ns.applyI18nToData(data, lang);
    return;
  }
  var table = data && data.i18n;
  if (!table || typeof table !== "object") {
    return;
  }
  var key = normLang(lang);
  var bundle = table[key] || table[key.toLowerCase()];
  if (!bundle && key === "zh-CN") {
    bundle = table.zh || table["zh-cn"];
  }
  if (!bundle && key === "en-US") {
    bundle = table.en || table["en-us"];
  }
  if (!bundle || typeof bundle !== "object") {
    return;
  }
  for (var k in bundle) {
    if (Object.prototype.hasOwnProperty.call(bundle, k)) {
      data[k] = bundle[k];
    }
  }
}

function refreshLeftPanelUi(runtime, langHint, themeHint) {
  var container = gLeftPanelContainer;
  if (!container || container.closed || !container.data) {
    console.log("[LeftPanelDemo] live UI refresh skipped: no active container");
    return;
  }
  var lang = normLang(langHint || currentHostLang(runtime));
  var theme = normTheme(themeHint || currentHostTheme(runtime));
  if (lang === gLastPanelLang && theme === gLastPanelTheme) {
    return;
  }
  gLastPanelLang = lang;
  gLastPanelTheme = theme;
  console.log("[LeftPanelDemo] live UI refresh", lang, theme);
  container.data.host_lang = lang;
  container.data.hostLang = lang;
  container.data.lang = lang;
  applyLayerThemeIcons(container.data, theme);
  applyI18nToData(container.data, lang);
  // 语言切换后同步 S/P 徽标悬停文案，避免树节点仍持有旧语言 tooltip。
  stampLayerBadgeTooltips(container.data);
  if (container.data.statusMode === "ticked") {
    container.data.status = String(container.data.statusTicked || "") + " " + Number(container.data.tickCount || 0);
  } else if (container.data.statusMode === "echoed") {
    container.data.status = container.data.statusEchoed;
  } else {
    container.data.status = container.data.statusLoaded;
  }
  if (container.stash) {
    container.stash.lastLang = lang;
    container.stash.lastTheme = theme;
    try {
      if (typeof HqHtmlToQml !== "undefined" && typeof HqHtmlToQml.processHqss === "function") {
        var vp = container.stash.vp || {};
        var hr = HqHtmlToQml.processHqss(
          container.stash.hqssText || "",
          container.stash.bundleDir || "",
          container.stash.pluginRoot || "",
          {
            window_width: Number(vp.window_width || vp.width || 1024),
            window_height: Number(vp.window_height || vp.height || 768),
            color_scheme: theme,
            locale: lang,
          },
          container.stash.globalHqss || ""
        );
        if (hr && hr.ok) {
          container._activeSheet = String(hr.active_sheet || "");
          if (hr.vars && typeof hr.vars === "object") {
            container.data.hqss = container.data.hqss || {};
            container.data.hqss.vars = hr.vars;
          }
        }
      }
    } catch (eTheme) {
      console.log("[LeftPanelDemo] live theme process failed", String(eTheme && eTheme.message ? eTheme.message : eTheme));
    }
  }
  if (typeof container.recompileAndSwapInnerQmlForLayoutBinding === "function") {
    try {
      if (container.recompileAndSwapInnerQmlForLayoutBinding()) {
        return;
      }
    } catch (e) {
      console.log("[LeftPanelDemo] live theme recompile failed", String(e && e.message ? e.message : e));
    }
  }
  if (typeof container.pushStateToQml === "function") {
    container.pushStateToQml();
  }
}

function startLanguagePolling(runtime) {
  if (gLanguagePollStarted || !runtime) {
    return;
  }
  gLanguagePollStarted = true;
  function poll() {
    try {
      if (gLeftPanelContainer && !gLeftPanelContainer.closed) {
        var lang = normLang(currentHostLang(gRuntime || runtime));
        if (lang !== gLastPanelLang) {
          refreshLeftPanelUi(gRuntime || runtime, lang, currentHostTheme(gRuntime || runtime));
        } else {
          var theme = normTheme(currentHostTheme(gRuntime || runtime));
          if (theme !== gLastPanelTheme) {
            refreshLeftPanelUi(gRuntime || runtime, lang, theme);
          }
        }
      }
    } catch (e) {
      console.log("[LeftPanelDemo] language poll failed", String(e && e.message ? e.message : e));
    }
    setTimeout(poll, 250);
  }
  setTimeout(poll, 250);
}

function installLanguageLiveRefresh(runtime) {
  if (gLanguageSubscriptionInstalled || !runtime || typeof runtime.subscribeControlEvent !== "function") {
    return;
  }
  setTimeout(function () {
    if (gLanguageSubscriptionInstalled) {
      return;
    }
    try {
      runtime.subscribeControlEvent(TOPIC_LANGUAGE_APPLY, function (_topic, payloadJson) {
        console.log("[LeftPanelDemo] language apply event", String(payloadJson || ""));
        refreshLeftPanelUi(gRuntime || runtime, langFromLanguageApplyPayload(payloadJson), "");
      });
      runtime.subscribeControlEvent(TOPIC_THEME_APPLY, function () {
        refreshLeftPanelUi(gRuntime || runtime, "", currentHostTheme(gRuntime || runtime));
      });
      gLanguageSubscriptionInstalled = true;
    } catch (e) {
      console.log("[LeftPanelDemo] language live refresh subscribe failed", String(e && e.message ? e.message : e));
    }
  }, 0);
}

function installLayerSchemaRefresh(runtime) {
  if (gLayerSchemaSubscriptionInstalled || !runtime || typeof runtime.subscribeDataEvent !== "function") {
    return;
  }
  try {
    runtime.subscribeDataEvent(TOPIC_LAYER_SCHEMA_SNAPSHOT, function (_topic, payloadJson) {
      // 换板 / 打开工程快照带 forceTreeReload：必须整树替换，否则指纹相同时仍显示上一工程。
      try {
        var raw = payloadJson;
        var payload = null;
        if (typeof raw === "string" && raw.length > 0) {
          payload = JSON.parse(raw);
        } else if (raw && typeof raw === "object") {
          payload = raw;
        }
        if (payload && !acceptLayerSnapshot(payload)) return;
        if (payload && (payload.forceTreeReload === true || payload.forceTreeReload === 1
            || payload.forceTreeReload === "true" || payload.forceTreeReload === "1")) {
          gForceLayerTreeReload = true;
        }
      } catch (e) {
        // 忽略解析失败，仍按常规重查。
      }
      // 合并延后重查：等 openNew 先 init 完层表，并避开 SqlHost 嵌套循环里连发 snapshot 踩掉 apply。
      scheduleLayerSchemaReload(gRuntime || runtime);
    });
    // Layer Stack 保存后广播；强制整树刷新层标题别名。
    runtime.subscribeDataEvent(TOPIC_LAYER_STACK_CHANGED, function () {
      gForceLayerTreeReload = true;
      scheduleLayerSchemaReload(gRuntime || runtime);
    });
    // 开关层：宿主只发 layer_visibility_changed（不发 snapshot）。面板路径克隆 setData，并打计时便于验证。
    runtime.subscribeDataEvent(TOPIC_LAYER_VISIBILITY, function (_topic, payloadJson) {
      applyLayerVisibilityBusToPanel(payloadJson);
    });
    gLayerSchemaSubscriptionInstalled = true;
  } catch (e) {
    console.log("[LeftPanelDemo] layer schema refresh subscribe failed", String(e && e.message ? e.message : e));
  }
}

/**
 * 多 PCB Tab 换绑完成：强制整树重查，不依赖 snapshot 是否被指纹跳过。
 * @param {*} runtime 插件 runtime。
 * @returns {void}
 */
function installWorkspaceRebindRefresh(runtime) {
  if (gWsRebindSubscriptionInstalled || !runtime || typeof runtime.subscribeControlEvent !== "function") {
    return;
  }
  function onRebind(_topic, payloadJson) {
    var phase = "";
    try {
      var raw = payloadJson;
      var payload = null;
      if (typeof raw === "string" && raw.length > 0) {
        payload = JSON.parse(raw);
      } else if (raw && typeof raw === "object") {
        payload = raw;
      }
      phase = payload ? String(payload.rebindPhase || "") : "";
      if (payload && (phase === "begin" || phase === "complete")) {
        var win = String(payload.mainWindowObjectName || "");
        if (win && layerBinding.windowName && win !== layerBinding.windowName) return;
        layerBinding.windowName = win || layerBinding.windowName;
        var target = String(payload.newWorkspaceObjectName || "");
        layerBinding.switching = phase === "begin";
        gForceLayerTreeReload = true;
        if (phase === "begin" || target !== layerBinding.target) {
          layerBinding.target = target;
          layerBinding.commandTarget = null;
          layerBinding.confirmed = "";
          layerBinding.pending = "";
          ++layerBinding.request;
        }
        // complete 可能早于首次层快照，使用同一通知里的窗口和工作区实例号。
        if (phase === "complete" && payload.mainWindowInstanceId && payload.newWorkspaceInstanceId) {
          layerBinding.commandTarget = {
            targetWindowId: Number(payload.mainWindowInstanceId),
            targetWorkspaceId: Number(payload.newWorkspaceInstanceId)
          };
        }
        invalidateLayerQueries();
        // 换板开始即丢弃旧方案快照，避免套到新工程。
        if (phase === "begin") {
          gLayerAppearanceSchemes = {};
          gActiveLayerSetName = "Default";
        }
      }
    } catch (e) {
      phase = "";
    }
    // begin 阶段 query 面可能仍指旧区；只在 complete 后重查。
    if (phase && phase !== "complete") {
      return;
    }
    gForceLayerTreeReload = true;
    scheduleLayerSchemaReload(gRuntime || runtime);
  }
  try {
    runtime.subscribeControlEvent(TOPIC_WS_REBIND, onRebind);
    runtime.subscribeControlEvent(TOPIC_WS_REBIND_ALT, onRebind);
    gWsRebindSubscriptionInstalled = true;
  } catch (e) {
    console.log("[LeftPanelDemo] workspace rebind subscribe failed", String(e && e.message ? e.message : e));
  }
}

/**
 * 读取左侧面板当前显示方案名称列表。
 * @returns {Array<string>} 下拉框中的方案名，缺省至少含 Default。
 */
function listPanelLayerSets() {
  var container = gLeftPanelContainer;
  var src = container && container.data ? container.data.layerSets : null;
  var sets = [];
  if (src && typeof src === "object" && typeof src.length === "number") {
    for (var i = 0; i < src.length; i++) {
      var item = String(src[i] || "").trim();
      if (item) {
        sets.push(item);
      }
    }
  }
  if (!sets.length) {
    sets.push("Default");
  }
  return sets;
}

/**
 * 读取下拉框当前选中的显示方案名。
 * @returns {string} 当前方案名；面板未就绪时回退 Default。
 */
function currentPanelLayerSetName() {
  var container = gLeftPanelContainer;
  var sets = listPanelLayerSets();
  var idx = 0;
  if (container && container.data) {
    idx = Number(container.data.selectedLayerSetIndex);
    if (!isFinite(idx) || idx < 0) {
      idx = 0;
    }
  }
  return sets[idx] || sets[0] || "Default";
}

/**
 * 把方案名写入下拉列表；导入时只追加不改选中项，避免立刻刷新层显示。
 * @param {string} name 方案名。
 * @param {boolean} select 为 true 时选中该方案。
 * @param {string} status 写入后的状态栏文案。
 * @returns {boolean} 面板可写时为 true。
 */
function writeLayerSetDropdown(name, select, status) {
  var container = gLeftPanelContainer;
  var trimmed = String(name || "").trim();
  if (!trimmed || !container || container.closed || !container.data) {
    return false;
  }
  var sets = listPanelLayerSets();
  var idx = sets.indexOf(trimmed);
  if (idx < 0) {
    sets.push(trimmed);
    idx = sets.length - 1;
  }
  var patch = { layerSets: sets };
  if (select) {
    patch.selectedLayerSetIndex = String(idx);
    gActiveLayerSetName = trimmed;
  }
  if (status) {
    patch.status = String(status);
  }
  container.setData(patch);
  return true;
}

/**
 * 保存当前显示为命名方案：先快照再选中，界面保持当前层显示。
 * @param {string} name 用户输入的方案名。
 * @returns {void}
 */
function applyLayerSetName(name) {
  var trimmed = String(name || "").trim();
  if (!trimmed) {
    return;
  }
  captureCurrentAppearance(
    gRuntime,
    function (payload) {
      payload.name = trimmed;
      gLayerAppearanceSchemes[trimmed] = payload;
      writeLayerSetDropdown(trimmed, true, "Layer set saved -> " + trimmed);
    },
    function () {
      setLeftPanelStatus("statusSaveDialogUnavailable", "Save dialog unavailable");
    }
  );
}

/**
 * 打开独立命名弹窗（input_name 页 → showMPModal 原生对话框窗口）；
 * 弹窗 OK 时经 hqa.confirmName 回到这里写回下拉框。
 */
function listFromMaybeArray(v) {
  if (Array.isArray(v)) {
    return v;
  }
  var out = [];
  if (v && typeof v === "object" && typeof v.length === "number") {
    for (var i = 0; i < v.length; i++) {
      out.push(v[i]);
    }
  }
  return out;
}

function shallowCopyTreeNode(node) {
  var copy = {};
  if (!node || typeof node !== "object") {
    return copy;
  }
  for (var k in node) {
    if (Object.prototype.hasOwnProperty.call(node, k)) {
      copy[k] = node[k];
    }
  }
  return copy;
}

/** HQML 图片只绑定路径，三态选择在脚本中完成。 */
function layerEyeIcon(data, visible, partial) {
  if (partial) return data.layerVisibilityPartialIcon;
  return visible ? data.layerVisibilityOpenIcon : data.layerVisibilityCloseIcon;
}

/**
 * 汇总分组和 All 的眼睛。数字 0 表示半开，点击取反时全开；
 * 只有布尔 false 才会让树控件将全部子层色块置灰。
 */
function layerGroupVisibility(children) {
  var list = listFromMaybeArray(children);
  if (!list.length) return false;
  var first = list[0].visible;
  for (var i = 1; i < list.length; i++) {
    if (list[i].visible !== first) return 0;
  }
  return first;
}

function cloneSubtreeSetVisible(nodes, on) {
  return listFromMaybeArray(nodes).map(function (node) {
    var copy = shallowCopyTreeNode(node);
    if (copy.visible !== undefined) {
      copy.visible = on;
    }
    var kids = listFromMaybeArray(node.children);
    if (kids.length) {
      copy.children = cloneSubtreeSetVisible(kids, on);
    }
    return copy;
  });
}

/**
 * 就地改写层树可见性（与 left_panel.hqs mutateTreeVisibleInPlace 同源）。
 * @param {*} nodes 树根。
 * @param {string} key 节点 id。
 * @param {boolean} on 目标可见。
 * @return {boolean} 是否命中。
 */
function mutateTreeVisibleInPlace(nodes, key, on) {
  var list = listFromMaybeArray(nodes);
  for (var i = 0; i < list.length; i++) {
    var node = list[i];
    if (!node || typeof node !== "object") {
      continue;
    }
    if (String(node.id) === key) {
      node.visible = on;
      var kids = listFromMaybeArray(node.children);
      if (kids.length) {
        setTreeVisibleInPlace(kids, on);
      }
      return true;
    }
    if (mutateTreeVisibleInPlace(node.children, key, on)) {
      node.visible = layerGroupVisibility(node.children);
      return true;
    }
  }
  return false;
}

/**
 * 子树就地统一 visible（分组级联）。
 * @param {*} nodes 子树。
 * @param {boolean} on 目标可见。
 * @returns {void}
 */
function setTreeVisibleInPlace(nodes, on) {
  listFromMaybeArray(nodes).forEach(function (node) {
    if (!node) {
      return;
    }
    if (node.visible !== undefined) {
      node.visible = on;
    }
    setTreeVisibleInPlace(node.children, on);
  });
}

/**
 * 路径克隆更新层/View 树可见性（与 left_panel.hqs 同源逻辑）。
 * @param {*} nodes 原树。
 * @param {string} key 节点 id。
 * @param {boolean} on 目标可见。
 * @return {*} 有变更则新根，否则原引用。
 */
function patchTreeNodeVisible(nodes, key, on) {
  var list = listFromMaybeArray(nodes);
  var changed = false;
  var out = [];
  for (var i = 0; i < list.length; i++) {
    var node = list[i];
    if (!node || typeof node !== "object") {
      out.push(node);
      continue;
    }
    if (String(node.id) === key) {
      var hit = shallowCopyTreeNode(node);
      hit.visible = on;
      var hitKids = listFromMaybeArray(node.children);
      if (hitKids.length) {
        hit.children = cloneSubtreeSetVisible(hitKids, on);
      }
      syncConductorBadges(hit);
      out.push(hit);
      changed = true;
      continue;
    }
    var childList = listFromMaybeArray(node.children);
    if (childList.length) {
      var newChildren = patchTreeNodeVisible(childList, key, on);
      if (newChildren !== childList) {
        var gcopy = shallowCopyTreeNode(node);
        gcopy.children = newChildren;
        gcopy.visible = layerGroupVisibility(newChildren);
        syncConductorBadges(gcopy);
        out.push(gcopy);
        changed = true;
        continue;
      }
    }
    out.push(node);
  }
  return changed ? out : nodes;
}

function findTreeNodeById(nodes, key) {
  var list = listFromMaybeArray(nodes);
  for (var i = 0; i < list.length; i++) {
    if (String(list[i].id) === String(key)) {
      return list[i];
    }
    var child = findTreeNodeById(list[i].children, key);
    if (child) {
      return child;
    }
  }
  return null;
}

/**
 * 消费 layer_visibility_changed：若面板树尚未对齐则更新对应分组和总开关。
 * @param {string|object} payloadJson 总线载荷。
 * @returns {void}
 */
function applyLayerVisibilityBusToPanel(payloadJson) {
  var container = gLeftPanelContainer;
  if (!container || container.closed || !container.data) {
    return;
  }
  var payload = null;
  try {
    if (typeof payloadJson === "string" && payloadJson.length > 0) {
      payload = JSON.parse(payloadJson);
    } else if (payloadJson && typeof payloadJson === "object") {
      payload = payloadJson;
    }
  } catch (e) {
    return;
  }
  if (!payload) {
    return;
  }
  var id = String(payload.layerId || "").trim();
  if (!id) {
    return;
  }
  var on = payload.visible === true || payload.visible === 1 || String(payload.visible) === "1";
  var prevTree = container.data.layerTree;
  var cur = findTreeNodeById(prevTree, id);
  // HQS 已乐观写过：跳过二次 setData（验证日志 keys 侧可见 skipped=1）。
  if (cur && (cur.visible !== false) === on) {
    console.log(
      "[LeftPanelDemo][layerSwitch] visiblePanelSetDataMs=0 skipped=1 id=" + id + " on=" + (on ? "1" : "0")
    );
    return;
  }
  // 宿主发起的变化没有页面点击事件，必须主动推送更新后的树。
  if (!cur) return;
  var tree = patchTreeNodeVisible(prevTree, id, on);
  var allOn = layerGroupVisibility(tree);
  leftPanelSetData({
    layerTree: tree,
    allVisibilityIcon: layerEyeIcon(container.data, allOn, allOn === 0),
    allPartial: allOn === 0,
    allVisible: allOn === true,
    allVisibleText: allOn ? "o" : "-",
  });
}

/**
 * 开板后自动基准：就地 mutate + 仅标量 setData（目标 &lt;100ms），对照路径克隆整树。
 * @returns {void}
 */
function scheduleVisSetDataBench() {
  if (gVisSetDataBenchDone || typeof setTimeout !== "function") {
    return;
  }
  gVisSetDataBenchDone = true;
  setTimeout(function () {
    var container = gLeftPanelContainer;
    if (!container || container.closed || !container.data) {
      gVisSetDataBenchDone = false;
      return;
    }
    var tree0 = container.data.layerTree;
    var leafId = "";
    function findLeaf(nodes) {
      var arr = listFromMaybeArray(nodes);
      for (var i = 0; i < arr.length; i++) {
        var n = arr[i] || {};
        var kids = listFromMaybeArray(n.children);
        if (kids.length) {
          var f = findLeaf(kids);
          if (f) {
            return f;
          }
          continue;
        }
        if (n.id != null && String(n.id) !== "") {
          return String(n.id);
        }
      }
      return "";
    }
    leafId = findLeaf(tree0);
    if (!leafId) {
      console.log("[LeftPanelDemo][layerSwitch] visSetDataBench skip: no leaf");
      return;
    }
    var cur = findTreeNodeById(tree0, leafId);
    var origOn = !cur || cur.visible !== false;
    function oneShotZeroSetData(on, tag) {
      var t0 = Date.now();
      mutateTreeVisibleInPlace(container.data.layerTree, leafId, on);
      var allOn = layerGroupVisibility(container.data.layerTree);
      container.data.allVisibilityIcon = layerEyeIcon(container.data, allOn, allOn === 0);
      container.data.allPartial = allOn === 0;
      container.data.allVisible = allOn === true;
      container.data.allVisibleText = allOn ? "o" : "-";
      console.log(
        "[LeftPanelDemo][layerSwitch] visSetDataBench " +
          tag +
          " id=" +
          leafId +
          " setDataMs=0 skipSetData=1 totalMs=" +
          (Date.now() - t0)
      );
    }
    oneShotZeroSetData(!origOn, "zero_toggle");
    oneShotZeroSetData(origOn, "zero_restore");
    oneShotZeroSetData(!origOn, "zero_warm");
    oneShotZeroSetData(origOn, "zero_warm_restore");
    // 对照：仅标量 setData（仍慢，证明不能靠瘦 patch）。
    function oneShotScalar(on, tag) {
      var tMut = Date.now();
      mutateTreeVisibleInPlace(container.data.layerTree, leafId, on);
      var mutMs = Date.now() - tMut;
      var allOn = layerGroupVisibility(container.data.layerTree);
      var tSet = Date.now();
      container.setData({
        allVisibilityIcon: layerEyeIcon(container.data, allOn, allOn === 0),
        allPartial: allOn === 0,
        allVisible: allOn === true,
        allVisibleText: allOn ? "o" : "-",
        status: "visBench " + tag,
      });
      console.log(
        "[LeftPanelDemo][layerSwitch] visSetDataBench " +
          tag +
          " id=" +
          leafId +
          " setDataMs=" +
          (Date.now() - tSet) +
          " mutMs=" +
          mutMs
      );
    }
    oneShotScalar(!origOn, "scalar_toggle");
    oneShotScalar(origOn, "scalar_restore");
    // 对照：路径克隆 + setData(layerTree)。
    function oneShotPath(on, tag) {
      var tPatch = Date.now();
      var tree = patchTreeNodeVisible(container.data.layerTree, leafId, on);
      var patchMs = Date.now() - tPatch;
      var tSet = Date.now();
      if (tree !== container.data.layerTree) {
        var allOn = layerGroupVisibility(tree);
        container.setData({
          layerTree: tree,
          allVisibilityIcon: layerEyeIcon(container.data, allOn, allOn === 0),
          allPartial: allOn === 0,
          allVisible: allOn === true,
          allVisibleText: allOn ? "o" : "-",
        });
      }
      console.log(
        "[LeftPanelDemo][layerSwitch] visSetDataBench " +
          tag +
          " id=" +
          leafId +
          " setDataMs=" +
          (Date.now() - tSet) +
          " patchMs=" +
          patchMs
      );
    }
    oneShotPath(!origOn, "path_toggle");
    oneShotPath(origOn, "path_restore");
    // 对照：整树深拷贝 + setData（优化前路径），同叶翻转一次。
    function deepCloneTree(nodes) {
      return listFromMaybeArray(nodes).map(function (node) {
        var copy = shallowCopyTreeNode(node);
        var kids = listFromMaybeArray(node.children);
        if (kids.length) {
          copy.children = deepCloneTree(kids);
        }
        return copy;
      });
    }
    var tDeep = Date.now();
    var deep = deepCloneTree(container.data.layerTree);
    var deepCloneMs = Date.now() - tDeep;
    function setVisDeep(nodes, key, on) {
      var list = listFromMaybeArray(nodes);
      for (var i = 0; i < list.length; i++) {
        if (String(list[i].id) === key) {
          list[i].visible = on;
          return true;
        }
        if (setVisDeep(list[i].children, key, on)) {
          return true;
        }
      }
      return false;
    }
    setVisDeep(deep, leafId, !origOn);
    var tDeepSet = Date.now();
    container.setData({ layerTree: deep });
    console.log(
      "[LeftPanelDemo][layerSwitch] visSetDataBench fullClone id=" +
        leafId +
        " cloneMs=" +
        deepCloneMs +
        " setDataMs=" +
        (Date.now() - tDeepSet)
    );
    oneShot(origOn, "after_full_restore");
  }, 200);
}

function updateTreeNodeStyle(nodes, targetId, style) {
  var list = listFromMaybeArray(nodes);
  for (var i = 0; i < list.length; i++) {
    var node = list[i];
    if (!node || typeof node !== "object") {
      continue;
    }
    if (String(node.id || "") === targetId) {
      node.color = String(style.color || node.color || "");
      if (node.kind === "view" && style.alpha != null && isFinite(Number(style.alpha))) {
        node.alpha = Number(style.alpha);
      } else {
        node.alpha = Number(style.alpha) || Number(node.alpha) || 0;
      }
      node.fillMode = String(style.mode || node.fillMode || "solid");
      node.fillAngle = Number(style.angle) || 0;
      node.fillPitch = Math.max(1, Number(style.pitch) || 5);
      node.fillWidth = Math.max(1, Number(style.width) || 1);
      if (node.kind === "view") {
        node.outline = String(node.fillMode || "").toLowerCase() === "outline";
      }
      return node;
    }
    var found = updateTreeNodeStyle(node.children, targetId, style);
    if (found) {
      return found;
    }
  }
  return null;
}

function updateAllTreeNodeStyles(nodes, style) {
  var list = listFromMaybeArray(nodes);
  var count = 0;
  for (var i = 0; i < list.length; i++) {
    var node = list[i];
    if (!node || typeof node !== "object") {
      continue;
    }
    if (node.color !== undefined && node.color !== null && String(node.color || "").length > 0) {
      node.fillMode = String(style.mode || node.fillMode || "solid");
      node.fillAngle = Number(style.angle) || 0;
      node.fillPitch = Math.max(1, Number(style.pitch) || 5);
      node.fillWidth = Math.max(1, Number(style.width) || 1);
      count += 1;
    }
    count += updateAllTreeNodeStyles(node.children, style);
  }
  return count;
}

/** 是否为可写 layer_schema 的真实层节点（排除 group_* 分组）。 */
function isLayerTreeNode(node) {
  return !!(node && node.id && (node.kind === "layer" || node.isLayer));
}

/** 深度遍历层树，仅对真实层节点调用 fn(layerId, node)。 */
function forEachLayerNode(nodes, fn) {
  var list = listFromMaybeArray(nodes);
  for (var i = 0; i < list.length; i++) {
    var node = list[i];
    if (!node || typeof node !== "object") {
      continue;
    }
    if (isLayerTreeNode(node)) {
      fn(String(node.id), node);
    }
    forEachLayerNode(node.children, fn);
  }
}

/**
 * 按树节点当前颜色/填充与 stylePatch 合并后，逐层下发 layer_schema.display。
 * @param {Array|object} nodes 层树根或子树。
 * @param {object} stylePatch 覆盖字段：mode/angle/pitch/width/color/alpha（缺省取节点值）。
 */
function applyLayerDisplayBulkFromTree(nodes, stylePatch) {
  var patch = stylePatch && typeof stylePatch === "object" ? stylePatch : {};
  forEachLayerNode(nodes, function (layerId, node) {
    var color = String(patch.color || node.color || "").trim();
    if (!color) {
      return;
    }
    var alpha = patch.alpha;
    if (alpha == null || alpha === "" || Number(alpha) === 0) {
      alpha = node.alpha;
    }
    setLayerDisplay(layerId, {
      color: color,
      alpha: alpha,
      mode: String(patch.mode || node.fillMode || "line"),
      angle: patch.angle != null ? Number(patch.angle) : Number(node.fillAngle) || 0,
      pitch: patch.pitch != null ? Math.max(1, Number(patch.pitch)) : Math.max(1, Number(node.fillPitch) || 5),
      width: patch.width != null ? Math.max(1, Number(patch.width)) : Math.max(1, Number(node.fillWidth) || 1),
    });
  });
}

function openInputNameDialog(runtime) {
  if (!runtime || typeof runtime.showMPModal !== "function") {
    console.log("[LeftPanelDemo] showMPModal unavailable");
    return 0;
  }
  var r = runtime.showMPModal(INPUT_NAME_BUNDLE, {
    confirmName: function (name) {
      applyLayerSetName(name);
    },
  });
  if (!r || !r.ok) {
    console.log("[LeftPanelDemo] input_name modal failed: " + (r && r.error ? String(r.error) : "unknown"));
    return 0;
  }
  return Number(r.dialogId) || 0;
}

/**
 * 规范化取色结果：Qt 常给 #AARRGGBB，cmdlet 要 #RRGGBB + 独立 alpha。
 * @param {string} color 色值（可含 #）。
 * @param {number|string} alphaHint 已有 alpha（0–255）；8 位色优先生效。
 * @returns {{color:string, alpha:number}}
 */
function normalizeLayerColorArg(color, alphaHint) {
  var c = String(color || "").trim();
  var a = Number(alphaHint);
  if (!isFinite(a) || a < 0) {
    a = 255;
  } else if (a > 255) {
    a = 255;
  }
  if (c.charAt(0) === "#") {
    c = c.slice(1);
  }
  if (c.length === 8 && /^[0-9a-fA-F]+$/.test(c)) {
    // Qt HexArgb：AARRGGBB
    a = parseInt(c.slice(0, 2), 16);
    c = c.slice(2);
  } else if (c.length !== 6 || !/^[0-9a-fA-F]+$/.test(c)) {
    return { color: String(color || "").trim(), alpha: Math.round(a) };
  }
  return { color: "#" + c.toLowerCase(), alpha: Math.round(a) };
}

/**
 * 层/视图 alpha：SQL 与 Raster 为 0–255；fill_style 对话框 yaml 为 0–100 百分数。
 * @param {number|string} a255 0–255 不透明度。
 * @returns {number} 0–100 百分数。
 */
function alpha255ToUiPercent(a255) {
  var n = Number(a255);
  if (!isFinite(n) || n < 0) {
    return 100;
  }
  if (n > 255) {
    n = 255;
  }
  return Math.round((n / 255) * 100);
}

/**
 * fill_style 百分数（或旧直写 0–255）→ Raster/SQL 的 0–255。
 * @param {number|string} p UI 百分数；>100 时视为已是 0–255。
 * @returns {number} 0–255。
 */
function uiPercentToAlpha255(p) {
  var n = Number(p);
  if (!isFinite(n) || n < 0) {
    return 255;
  }
  if (n > 100) {
    return Math.min(255, Math.round(n));
  }
  return Math.round((n / 100) * 255);
}

/**
 * 通过 cmdlet 设置层显示配置（颜色 + 填充方式，写入 LayerSchemaService 并经 DataBus 通知 Raster）。
 */
function setLayerDisplay(layerId, style) {
  var id = String(layerId || "").trim();
  var cfg = style && typeof style === "object" ? style : {};
  var rawColor = String(cfg.color || "").trim();
  if (!id || !rawColor) {
    return Promise.resolve(1);
  }
  var rt = gRuntime;
  if (!rt || typeof rt.executeCmdlet !== "function") {
    console.log("[LeftPanelDemo] executeCmdlet unavailable for setLayerDisplay");
    return Promise.resolve(1);
  }
  var normalized = normalizeLayerColorArg(rawColor, cfg.alpha);
  var color = normalized.color;
  var alpha = normalized.alpha;
  var mode = String(cfg.mode || "line").trim().toLowerCase();
  if (mode !== "outline" && mode !== "solid" && mode !== "line" && mode !== "hatch") {
    mode = "line";
  }
  var angle = Number(cfg.angle);
  if (!isFinite(angle)) {
    angle = 0;
  }
  var pitch = Number(cfg.pitch);
  if (!isFinite(pitch) || pitch < 1) {
    pitch = 5;
  }
  var width = Number(cfg.width);
  if (!isFinite(width) || width < 1) {
    width = 1;
  }
  return executeLayerCommand(rt,
    "layer_schema.display " +
      id +
      " " +
      color +
      " " +
      Math.round(alpha) +
      " " +
      mode +
      " " +
      Math.round(angle) +
      " " +
      Math.round(pitch) +
      " " +
      Math.round(width)
  );
}

/**
 * 通过 cmdlet 设置 View Options 可见性（写入 LayerSchema，并触发 Raster tip/选中样式同步）。
 */
function setViewVisible(viewId, visible) {
  var id = String(viewId || "").trim();
  if (!id) {
    return Promise.resolve(1);
  }
  var rt = gRuntime;
  if (!rt || typeof rt.executeCmdlet !== "function") {
    console.log("[LeftPanelDemo] executeCmdlet unavailable for setViewVisible");
    return Promise.resolve(1);
  }
  var vis = visible ? "1" : "0";
  return executeLayerCommand(rt, "layer_schema.view_visible " + id + " " + vis);
}

/**
 * 通过 cmdlet 设置 View Options 显示配置（颜色 + fillMode/angle/pitch/width，写入 LayerSchema）。
 * Pre-selected 同步 hover 槽；Selected 同步 select 槽；Highlight 同步 style_highlight_style；
 * Rats 同步 type_* 飞线 class；System Text 同步 tip_style_*。
 */
function setViewDisplay(viewId, style) {
  var id = String(viewId || "").trim();
  var cfg = style && typeof style === "object" ? style : {};
  var rawColor = String(cfg.color || "").trim();
  if (!id || !rawColor) {
    return Promise.resolve(1);
  }
  var rt = gRuntime;
  if (!rt || typeof rt.executeCmdlet !== "function") {
    console.log("[LeftPanelDemo] executeCmdlet unavailable for setViewDisplay");
    return Promise.resolve(1);
  }
  // 与 setLayerDisplay 相同：把 #AARRGGBB 拆成 #RRGGBB + alpha
  var normalized = normalizeLayerColorArg(rawColor, cfg.alpha);
  var color = normalized.color;
  var alpha = normalized.alpha;
  var mode = String(cfg.mode || "solid").trim().toLowerCase();
  if (mode !== "outline" && mode !== "solid" && mode !== "line" && mode !== "hatch") {
    mode = "solid";
  }
  var angle = Math.round(Number(cfg.angle) || 0);
  var pitch = Math.max(1, Math.round(Number(cfg.pitch) || 5));
  var width = Math.max(1, Math.round(Number(cfg.width) || 1));
  return executeLayerCommand(rt,
    "layer_schema.view_display " +
      id +
      " " +
      color +
      " " +
      Math.round(alpha) +
      " " +
      mode +
      " " +
      angle +
      " " +
      pitch +
      " " +
      width
  );
}

/**
 * 把填充样式写回左侧 dock，并保存可供其他入口复用的完整显示配置。
 */
function applyFillStyle(style, target) {
  var container = gLeftPanelContainer;
  var cfg = style && typeof style === "object" ? style : {};
  if (!container || container.closed || !container.data) {
    return;
  }
  var mode = String(cfg.mode || "line");
  var angle = Number(cfg.angle) || 0;
  var pitch = Math.max(1, Number(cfg.pitch) || 5);
  var width = Math.max(1, Number(cfg.width) || 1);
  var targetInfo = target && typeof target === "object" ? target : null;
  var targetId = targetInfo ? String(targetInfo.id || "") : "";
  if (targetId) {
    var scope = String(targetInfo.scope || "layer");
    var treeKey = scope === "view" ? "viewTree" : "layerTree";
    var tree = listFromMaybeArray(container.data[treeKey]);
    var updated = updateTreeNodeStyle(tree, targetId, {
      mode: mode,
      color: String(cfg.color || ""),
      alpha: Number(cfg.alpha) || 0,
      angle: angle,
      pitch: pitch,
      width: width,
    });
    if (updated) {
      var patch = {
        selectedStyleTarget: {
          id: String(updated.id || ""),
          title: String(updated.title || updated.name || targetInfo.title || ""),
          scope: scope,
          color: String(updated.color || ""),
          fillMode: String(updated.fillMode || ""),
          fillAngle: Number(updated.fillAngle) || 0,
          fillPitch: Number(updated.fillPitch) || 0,
          fillWidth: Number(updated.fillWidth) || 0,
          alpha: Number(updated.alpha) || 0,
          visible: updated.visible !== false,
          effectiveVisible: targetInfo.effectiveVisible !== false,
        },
        status:
          "Fill style -> " + String(updated.title || updated.id || targetId) + " " + mode + " " + angle + " pitch " + pitch + " width " + width,
      };
      patch[treeKey] = tree;
      container.setData(patch);
      if (scope === "layer" && targetId) {
        setLayerDisplay(targetId, {
          color: String(cfg.color || ""),
          alpha: Number(cfg.alpha),
          mode: mode,
          angle: angle,
          pitch: pitch,
          width: width,
        });
      } else if (scope === "view" && targetId) {
        return setViewDisplay(targetId, {
          color: String(cfg.color || ""),
          alpha: Number(cfg.alpha),
          mode: mode,
          angle: angle,
          pitch: pitch,
          width: width,
        });
      }
      return;
    }
  }
  // 对象被移除时不能将其样式误用到所有图层。
  if (targetId && targetInfo.scope === "view") return 1;
  var allTree = listFromMaybeArray(container.data.layerTree);
  updateAllTreeNodeStyles(allTree, {
    mode: mode,
    color: String(cfg.color || ""),
    alpha: Number(cfg.alpha) || 0,
    angle: angle,
    pitch: pitch,
    width: width,
  });
  container.setData({
    layerTree: allTree,
    fillMode: mode,
    fillAngle: String(angle),
    fillPitch: String(pitch),
    fillWidth: String(width),
    fillStyleConfig: {
      mode: mode,
      color: String(cfg.color || ""),
      alpha: Number(cfg.alpha) || 0,
      angle: angle,
      pitch: pitch,
      width: width,
    },
    status:
      "Fill style -> " + mode + " " + angle + "° pitch " + pitch + " width " + width,
  });
  applyLayerDisplayBulkFromTree(allTree, {
    mode: mode,
    color: String(cfg.color || ""),
    alpha: Number(cfg.alpha) || 0,
    angle: angle,
    pitch: pitch,
    width: width,
  });
}

/**
 * 打开独立取色对话框，并返回在用户确认或取消时完成的 thenable。
 */
function openColorPickDialog(runtime, currentColor, rgbOnly) {
  var colorDialogTitle =
    gLeftPanelContainer && gLeftPanelContainer.data
      ? String(gLeftPanelContainer.data.colorDialogTitle || "Select Color")
      : "Select Color";
  var raw =
    runtime && typeof runtime.chooseColor === "function"
      ? runtime.chooseColor({
          title: colorDialogTitle,
          color: String(currentColor || "#ffffff"),
          showAlphaChannel: !rgbOnly,
        })
      : { ok: false, cancel: true, color: "" };
  // WebView chooseColor 可能返回 thenable；桌面为同步 {ok,color}。
  function finish(result) {
    var value = result && result.ok ? String(result.color || "") : "";
    return {
      then: function (onFulfilled) {
        if (onFulfilled) {
          onFulfilled(value);
        }
        return this;
      },
    };
  }
  if (raw && typeof raw.then === "function") {
    return {
      then: function (onFulfilled, onRejected) {
        return raw.then(
          function (result) {
            var wrapped = finish(result);
            return wrapped.then(onFulfilled);
          },
          onRejected
        );
      },
    };
  }
  return finish(raw);
}

/**
 * 打开填充样式对话框（fill_style 页 → showMPModal 独立窗口）；OK 时经 hqa.confirmFillStyle 回到这里写回。
 */
function openFillStyleDialog(runtime, options) {
  if (!runtime || typeof runtime.showMPModal !== "function") {
    console.log("[LeftPanelDemo] showMPModal unavailable");
    return 0;
  }
  var opts = options && typeof options === "object" ? options : {};
  var compact = !!opts.compact;
  var target = opts.target && typeof opts.target === "object" ? opts.target : null;
  // 右键事件中的节点来自树控件代理。按当前工程的最新快照恢复样式。
  var workspaceId = layerBinding.workspaceId;
  if (target && target.scope === "view" && gLeftPanelContainer && gLeftPanelContainer.data) {
    var latest = findTreeNodeById(gLeftPanelContainer.data.viewTree, target.id);
    if (latest) target = Object.assign({}, target, latest);
  }
  var current = target && target.id
    ? {
        mode: target.fillMode,
        color: target.color,
        alpha: target.alpha,
        angle: target.fillAngle,
        pitch: target.fillPitch,
        width: target.fillWidth,
      }
    : gLeftPanelContainer && gLeftPanelContainer.data
    ? gLeftPanelContainer.data.fillStyleConfig || {}
    : {};
  // 按工程返回的显示项分组和顺序区分编辑权限，不依赖翻译、展开状态或图层名称。
  var group = !compact && target && target.scope === "view" && gLeftPanelContainer &&
    listFromMaybeArray(gLeftPanelContainer.data.viewTree).find(function (item) {
      return item && !!findTreeNodeById(item.children, target.id);
    });
  var objectsOnly = group && group.topViewType === 0;
  var system = group && (group.topViewType === 1 || group.topViewType === 2);
  // System Text 末三项仅开放不透明度，颜色沿用工程值。
  var opacityOnly = system && group.topViewType === 2 &&
    listFromMaybeArray(group.children).slice(-3).some(function (node) { return node.id === target.id; });
  var originalAlpha = current.alpha == null ? 255 : Number(current.alpha);
  var opacity = alpha255ToUiPercent(originalAlpha);
  var showOutlineSolid = !compact;
  var currentMode = String(current.mode || "line");
  if (objectsOnly && currentMode !== "outline") currentMode = "solid";
  if (!showOutlineSolid && currentMode !== "line" && currentMode !== "hatch") {
    currentMode = "line";
  }
  var currentAngle = Number(current.angle) || 0;
  var optionValues = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15"];
  var pitchIndex = optionValues.indexOf(String(Number(current.pitch) || 5));
  var widthIndex = optionValues.indexOf(String(Number(current.width) || 1));
  var modalCtx = {
    openScene: "all_hatch",
    showLineHatch: true,
    showHatchOptions: true,
    // 完整窗需容纳色板+模式+选项+OK/Cancel；与 fill_style.yaml window.height 对齐，避免预编译/合并后高度回落裁切按钮。
    dialogPageWidth: "470",
    dialogPageHeight: compact ? "230" : "450",
    showColor: showOutlineSolid,
    showOutlineSolid: showOutlineSolid,
    colorValue: String(current.color || "#e51f36"),
    // 对话框按 0–100 百分数编辑；节点/SQL 存 0–255。
    alphaValue: String(alpha255ToUiPercent(current.alpha == null ? 255 : current.alpha)),
    modeValue: currentMode,
    modeOutline: currentMode === "outline",
    modeOutlineOff: currentMode !== "outline",
    modeSolid: currentMode === "solid",
    modeSolidOff: currentMode !== "solid",
    modeLine: currentMode === "line",
    modeLineOff: currentMode !== "line",
    modeHatch: currentMode === "hatch",
    modeHatchOff: currentMode !== "hatch",
    angleValue: String(currentAngle),
    lineRotation: String(currentAngle),
    crossRotation: String(currentAngle + 90),
    angle0: currentAngle === 0,
    angle0Off: currentAngle !== 0,
    angle45: currentAngle === 45,
    angle45Off: currentAngle !== 45,
    angle90: currentAngle === 90,
    angle90Off: currentAngle !== 90,
    angle135: currentAngle === 135,
    angle135Off: currentAngle !== 135,
    pitchIndex: String(pitchIndex >= 0 ? pitchIndex : 0),
    pitchValue: String(Number(current.pitch) || 5),
    widthIndex: String(widthIndex >= 0 ? widthIndex : 0),
    widthValue: String(Number(current.width) || 1),
  };
  if (system) {
    modalCtx.colorValue = normalizeLayerColorArg(current.color, originalAlpha).color;
    modalCtx.allowColor = !opacityOnly;
    modalCtx.colorDialogTitle = gLeftPanelContainer.data.colorDialogTitle || "Select Color";
  }
  var r = runtime.showMPModal(
    system ? (opacityOnly ? "system_opacity" : "system_color") :
      compact ? FILL_STYLE_COMPACT_BUNDLE : objectsOnly ? "fill_style_objects" : FILL_STYLE_BUNDLE,
    {
      confirmFillStyle: function (style) {
        var payload = style && typeof style === "object" ? Object.assign({}, style) : {};
        if (objectsOnly || system) {
          // 系统项没有填充编辑器，保留原参数。分离 RGB 与滑块，防止旧 ARGB 覆盖新透明度。
          if (system) {
            payload.mode = current.mode;
            payload.angle = current.angle;
            payload.pitch = current.pitch;
            payload.width = current.width;
          }
          var rgb = system && !opacityOnly ? payload.color : current.color;
          payload.color = normalizeLayerColorArg(rgb, originalAlpha).color;
          var percent = Number(payload.alpha);
          payload.alpha = !isFinite(percent) || percent === opacity
            ? originalAlpha : uiPercentToAlpha255(Math.max(0, Math.min(100, percent)));
        } else {
          payload.alpha = uiPercentToAlpha255(payload.alpha);
        }
        if (!objectsOnly && !system) {
          applyFillStyle(payload, target);
          return;
        }
        // 等命令结束后读取工程值，防止界面临时值被误认为已保存。
        if (layerBinding.switching || workspaceId !== layerBinding.workspaceId) return { ok: false };
        return Promise.resolve(applyFillStyle(payload, target)).then(function (rc) {
          if (Number(rc) !== 0 || layerBinding.switching || workspaceId !== layerBinding.workspaceId)
            return { ok: false };
          return runtime.query(SQL_VIEW_OPTIONS).then(function (ds) {
            if (layerBinding.switching || workspaceId !== layerBinding.workspaceId) return { ok: false };
            var row = queryRowsAsObjects(ds).find(function (item) { return item.view_id === target.id; });
            if (!row) return { ok: false };
            // 使用服务返回的 alpha 和填充模式刷新面板，后续右键沿用该工程的值。
            applyViewOptionsQueryResult(ds);
            return { ok: Number(row.alpha) === payload.alpha && String(row.fill_method).toLowerCase() === payload.mode };
          });
        });
      },
      pickColor: function (_index, currentColor) {
        return openColorPickDialog(runtime, currentColor, system);
      },
    },
    modalCtx
  );
  if (!r || !r.ok) {
    console.log("[LeftPanelDemo] fill_style modal failed: " + (r && r.error ? String(r.error) : "unknown"));
    return 0;
  }
  return Number(r.dialogId) || 0;
}

/**
 * 把面板状态栏写成指定 i18n 键对应文案。
 * @param {string} key 页面 data / i18n 键。
 * @param {string} fallback 键缺失时的英文回退。
 * @returns {void}
 */
function setLeftPanelStatus(key, fallback) {
  var container = gLeftPanelContainer;
  if (!container || container.closed || typeof container.setData !== "function") {
    return;
  }
  var data = container.data || {};
  var text = data[key] != null && String(data[key]).length ? String(data[key]) : String(fallback || "");
  container.setData({ status: text });
}

/**
 * 规范化层/视图填充模式，只保留 layer_schema.display 可写回的标签。
 * @param {*} mode 原始填充标签；隐藏层查询应已给出隐藏前模式，不再依赖 invisible。
 * @param {string} fallback 非法时使用的模式。
 * @returns {string} outline|solid|line|hatch
 */
function appearanceFillMode(mode, fallback) {
  var m = String(mode || "").trim().toLowerCase();
  // 边框填充必须原样保留，不能在快照阶段改成 solid。
  if (m === "outline" || m === "solid" || m === "line" || m === "hatch") {
    return m;
  }
  var fb = String(fallback || "solid").trim().toLowerCase();
  if (fb === "outline" || fb === "solid" || fb === "line" || fb === "hatch") {
    return fb;
  }
  return "solid";
}

/**
 * 从 chooseFile 结果取首个绝对路径。
 * @param {*} picked chooseFile 返回对象。
 * @returns {string} 绝对路径；取消或失败时为空串。
 */
function firstChosenFilePath(picked) {
  var files = picked && picked.files ? picked.files : [];
  if (!files || typeof files.length !== "number" || files.length < 1) {
    return "";
  }
  var first = files[0] || {};
  return String(first.path || "").trim();
}

/**
 * 读取用户选中的 UTF-8 文本。
 * @param {*} runtime 插件 runtime。
 * @param {string} path 绝对路径。
 * @returns {string} 文件内容；失败为空串。
 */
function readAppearanceFile(runtime, path) {
  var rt = runtime || gRuntime;
  // 用户选择的绝对路径须走 readFile；带超时接口只解析插件根内相对路径。
  if (!rt || typeof rt.readFile !== "function") {
    return "";
  }
  return String(rt.readFile(path) || "");
}

/**
 * 解析导入文件中的布尔开关。
 * @param {*} value JSON 中的 visible/selectable。
 * @param {boolean} fallback 字段缺失时的默认值。
 * @returns {boolean} 解析后的开关。
 */
function appearanceFlag(value, fallback) {
  if (value === undefined || value === null || value === "") {
    return !!fallback;
  }
  if (value === false || value === 0) {
    return false;
  }
  return boolFromSql(value) || value === true;
}

/**
 * 按顺序执行导入写回任务，避免 cmdlet 并发踩同一层配置。
 * @param {Array<Function>} jobs 每项返回 thenable 或同步结果。
 * @param {number} index 当前任务下标。
 * @param {Function} onDone 全部成功回调。
 * @param {Function} onFail 任一项失败回调。
 * @returns {void}
 */
function runAppearanceJobs(jobs, index, onDone, onFail) {
  if (index >= jobs.length) {
    onDone();
    return;
  }
  var result;
  try {
    result = jobs[index]();
  } catch (err) {
    onFail(err);
    return;
  }
  var next = function (rc) {
    if (rc != null && Number(rc) !== 0) {
      onFail(rc);
      return;
    }
    runAppearanceJobs(jobs, index + 1, onDone, onFail);
  };
  if (result && typeof result.then === "function") {
    result.then(next, onFail);
    return;
  }
  next(result);
}

/**
 * 判断对象是否为可保存的层显示方案。
 * @param {*} payload 导入或快照对象。
 * @returns {boolean} 含 layers 列表时为 true。
 */
function isAppearancePayload(payload) {
  return !!(payload && typeof payload === "object" && payload.layers && typeof payload.layers.length === "number");
}

/**
 * 从文件路径取出不含扩展名的方案名。
 * @param {string} path 绝对路径。
 * @returns {string} 文件主名；无法解析时为空串。
 */
function appearanceSchemeNameFromPath(path) {
  var base = String(path || "").replace(/\\/g, "/").split("/").pop() || "";
  return base.replace(/\.json$/i, "").trim();
}

/**
 * 导入方案名：优先 JSON 的 name，否则用文件主名。
 * @param {*} payload 已解析 JSON。
 * @param {string} path 源文件路径。
 * @returns {string} 非空方案名；都缺失时为空串。
 */
function resolveImportedSchemeName(payload, path) {
  var fileName = appearanceSchemeNameFromPath(path);
  var named = payload && payload.name != null ? String(payload.name).trim() : "";
  // 导出若仍写 Default，多次导入会互相覆盖；此时改用文件主名区分方案。
  if (named && named !== "Default") {
    return named;
  }
  if (fileName) {
    return fileName;
  }
  return named || "Default";
}

/**
 * 把当前查询结果编成层显示方案快照。
 * @param {*} layerDs 层表查询结果。
 * @param {*} viewDs 显示项查询结果。
 * @param {*} grayDs 灰度查询结果。
 * @param {string} name 方案名。
 * @returns {object} 可写入下拉方案库的 JSON 对象。
 */
function buildAppearancePayload(layerDs, viewDs, grayDs, name) {
  var layerRows = queryRowsAsObjects(layerDs);
  var viewRows = queryRowsAsObjects(viewDs);
  var grayRows = queryRowsAsObjects(grayDs);
  var payload = {
    format: "pcb.layer_appearance",
    version: 1,
    name: String(name || currentPanelLayerSetName() || "Default"),
    viewGray: grayRows.length ? boolFromSql(grayRows[0].grayscale) : false,
    layers: [],
    views: [],
  };
  for (var i = 0; i < layerRows.length; i++) {
    var row = layerRows[i] || {};
    var layerId = String(row.layer_id || "").trim();
    if (!layerId) {
      continue;
    }
    payload.layers.push({
      id: layerId,
      visible: boolFromSql(row.visible),
      selectable: boolFromSql(row.selectable),
      color: String(row.color || "#ffffff"),
      alpha: Number(row.alpha) || 255,
      fillMode: appearanceFillMode(row.fill_method, "solid"),
      fillAngle: Number(row.fill_angle) || 0,
      fillPitch: Math.max(1, Number(row.fill_pitch) || 5),
      fillWidth: Math.max(1, Number(row.fill_width) || 1),
    });
  }
  for (var v = 0; v < viewRows.length; v++) {
    var view = viewRows[v] || {};
    var viewId = String(view.view_id || "").trim();
    if (!viewId) {
      continue;
    }
    payload.views.push({
      id: viewId,
      visible: boolFromSql(view.visible),
      color: String(view.color || "#ffffff"),
      alpha: Number(view.alpha) || 255,
      fillMode: appearanceFillMode(view.fill_method, "solid"),
      fillAngle: Number(view.fill_angle) || 0,
      fillPitch: Math.max(1, Number(view.fill_pitch) || 5),
      fillWidth: Math.max(1, Number(view.fill_width) || 1),
    });
  }
  return payload;
}

/**
 * 若 Default 尚无快照，把当前层显示记为 Default。
 * @param {*} runtime 插件 runtime。
 * @returns {void}
 */
function rememberDefaultAppearance(runtime) {
  if (gLayerAppearanceSchemes.Default) {
    return;
  }
  captureCurrentAppearance(
    runtime,
    function (payload) {
      if (!gLayerAppearanceSchemes.Default) {
        payload.name = "Default";
        gLayerAppearanceSchemes.Default = payload;
      }
    },
    function () {}
  );
}

/**
 * 查询当前工程层显示并生成方案快照。
 * @param {*} runtime 插件 runtime。
 * @param {Function} onOk 成功回调，参数为方案对象。
 * @param {Function} onFail 查询失败回调。
 * @returns {void}
 */
function captureCurrentAppearance(runtime, onOk, onFail) {
  var rt = runtime || gRuntime;
  if (!rt || typeof rt.query !== "function") {
    if (typeof onFail === "function") {
      onFail("query unavailable");
    }
    return;
  }
  // runtime.query 是桥接 thenable，沿用嵌套 then，避免 QJSEngine 下 Promise 不回调。
  whenLeftPanelQueriesReady(
    rt,
    function (layerDs, viewDs, grayDs) {
      if (typeof onOk === "function") {
        onOk(buildAppearancePayload(layerDs, viewDs, grayDs, gActiveLayerSetName || currentPanelLayerSetName()));
      }
    },
    onFail
  );
}

/**
 * 把方案快照写回当前工程 LayerSchema；仅在切换显示方案时调用。
 * @param {*} runtime 插件 runtime。
 * @param {object} payload 已存储的方案。
 * @param {Function} onOk 写回并刷新面板后的成功回调。
 * @param {Function} onFail 查询或写回失败回调。
 * @returns {void}
 */
function applyAppearancePayload(runtime, payload, onOk, onFail) {
  var rt = runtime || gRuntime;
  var fail = typeof onFail === "function" ? onFail : function () {};
  if (!rt || typeof rt.query !== "function" || !isAppearancePayload(payload)) {
    fail("invalid appearance");
    return;
  }
  rt.query(SQL_LAYER_SCHEMA_LAYERS).then(
    function (layerDs) {
      rt.query(SQL_VIEW_OPTIONS).then(
        function (viewDs) {
          var currentLayers = {};
          var layerRows = queryRowsAsObjects(layerDs);
          for (var i = 0; i < layerRows.length; i++) {
            var lid = String((layerRows[i] && layerRows[i].layer_id) || "").trim();
            if (lid) {
              currentLayers[lid] = true;
            }
          }
          var currentViews = {};
          var viewRows = queryRowsAsObjects(viewDs);
          for (var v = 0; v < viewRows.length; v++) {
            var vid = String((viewRows[v] && viewRows[v].view_id) || "").trim();
            if (vid) {
              currentViews[vid] = true;
            }
          }
          var jobs = [];
          for (var li = 0; li < payload.layers.length; li++) {
            (function (item) {
              var id = String((item && item.id) || "").trim();
              if (!id || !currentLayers[id]) {
                return;
              }
              // 先写颜色/填充，再写显隐和可选，避免 display 覆盖隐藏态。
              jobs.push(function () {
                return setLayerDisplay(id, {
                  color: String(item.color || "#ffffff"),
                  alpha: item.alpha,
                  mode: appearanceFillMode(item.fillMode, "solid"),
                  angle: item.fillAngle,
                  pitch: item.fillPitch,
                  width: item.fillWidth,
                });
              });
              jobs.push(function () {
                return executeLayerCommand(
                  rt,
                  "layer_schema.visible " + id + " " + (appearanceFlag(item.visible, true) ? "1" : "0") + " perm"
                );
              });
              jobs.push(function () {
                return executeLayerCommand(
                  rt,
                  "layer_schema.selectable " + id + " " + (appearanceFlag(item.selectable, true) ? "1" : "0") + " perm"
                );
              });
            })(payload.layers[li] || {});
          }
          var views = payload.views && typeof payload.views.length === "number" ? payload.views : [];
          for (var vi = 0; vi < views.length; vi++) {
            (function (item) {
              var id = String((item && item.id) || "").trim();
              if (!id || !currentViews[id]) {
                return;
              }
              jobs.push(function () {
                return setViewDisplay(id, {
                  color: String(item.color || "#ffffff"),
                  alpha: item.alpha,
                  mode: appearanceFillMode(item.fillMode, "solid"),
                  angle: item.fillAngle,
                  pitch: item.fillPitch,
                  width: item.fillWidth,
                });
              });
              jobs.push(function () {
                return setViewVisible(id, appearanceFlag(item.visible, true));
              });
            })(views[vi] || {});
          }
          if (payload.viewGray === true || payload.viewGray === false) {
            jobs.push(function () {
              return setViewGray(payload.viewGray === true);
            });
          }
          if (!jobs.length) {
            fail("no matching layers");
            return;
          }
          runAppearanceJobs(
            jobs,
            0,
            function () {
              gForceLayerTreeReload = true;
              reloadLeftPanelDataFromQuery(rt);
              if (typeof onOk === "function") {
                onOk();
              }
            },
            function (err) {
              gForceLayerTreeReload = true;
              reloadLeftPanelDataFromQuery(rt);
              fail(err);
            }
          );
        },
        fail
      );
    },
    fail
  );
}

/**
 * 切换显示方案：先记住离开前的当前显示，再把目标方案写回层显示界面。
 * @param {string} name 目标方案名。
 * @param {string} previousName 切换前的方案名；页面已改选中项时必须传入。
 * @returns {void}
 */
function applyLayerSetScheme(name, previousName) {
  var trimmed = String(name || "").trim();
  var rt = gRuntime;
  if (!trimmed || gApplyingLayerAppearanceScheme) {
    return;
  }
  // picker 会先把 selectedLayerSetIndex 写成新值，上一方案只能用插件内记录。
  var previous = String(gActiveLayerSetName || previousName || "").trim() || "Default";
  if (previous === trimmed) {
    return;
  }
  gApplyingLayerAppearanceScheme = true;
  var startApply = function () {
    var payload = gLayerAppearanceSchemes[trimmed];
    if (!payload) {
      // 尚未保存过的方案名保持当前界面，只更新下拉选中项。
      writeLayerSetDropdown(trimmed, true, "Layer set -> " + trimmed);
      gApplyingLayerAppearanceScheme = false;
      return;
    }
    applyAppearancePayload(
      rt,
      payload,
      function () {
        writeLayerSetDropdown(trimmed, true, "Layer set -> " + trimmed);
        gApplyingLayerAppearanceScheme = false;
      },
      function () {
        writeLayerSetDropdown(previous, true, "");
        setLeftPanelStatus("statusImportLayerSetFail", "Import layer appearance failed");
        gApplyingLayerAppearanceScheme = false;
      }
    );
  };
  // 离开当前方案前先快照，切回去时才能恢复用户刚才看到的层显示。
  captureCurrentAppearance(
    rt,
    function (payload) {
      payload.name = previous;
      gLayerAppearanceSchemes[previous] = payload;
      startApply();
    },
    function () {
      startApply();
    }
  );
}

/**
 * 导出当前工程层显示（层树 + 显示项 + 灰度）为 JSON。
 * @param {*} runtime 插件 runtime。
 * @returns {void}
 */
function exportLayerAppearance(runtime) {
  var rt = runtime || gRuntime;
  if (!rt || typeof rt.query !== "function" || typeof rt.chooseFile !== "function") {
    setLeftPanelStatus("statusExportLayerSetFail", "Export layer appearance failed");
    return;
  }
  if (typeof rt.writeFile !== "function") {
    setLeftPanelStatus("statusExportLayerSetFail", "Export layer appearance failed");
    return;
  }
  captureCurrentAppearance(
    rt,
    function (payload) {
      var picked = rt.chooseFile({
        title: "Export Layer Appearance",
        accept: ".json",
        mode: "save",
        multiple: false,
      }) || {};
      if (!picked.ok) {
        setLeftPanelStatus("statusLayerSetCancelled", "Layer appearance file cancelled");
        return;
      }
      var path = firstChosenFilePath(picked);
      if (!path) {
        setLeftPanelStatus("statusExportLayerSetFail", "Export layer appearance failed");
        return;
      }
      if (!/\.json$/i.test(path)) {
        path += ".json";
      }
      // 用导出文件主名作为方案名，避免多次导出都叫 Default 导致导入互相覆盖。
      var exportName = appearanceSchemeNameFromPath(path);
      if (exportName) {
        payload.name = exportName;
      }
      var text = "";
      try {
        text = JSON.stringify(payload, null, 2);
      } catch (serErr) {
        setLeftPanelStatus("statusExportLayerSetFail", "Export layer appearance failed");
        return;
      }
      if (!rt.writeFile(path, text + "\n")) {
        setLeftPanelStatus("statusExportLayerSetFail", "Export layer appearance failed");
        return;
      }
      setLeftPanelStatus("statusExportLayerSetOk", "Exported layer appearance");
    },
    function () {
      setLeftPanelStatus("statusExportLayerSetFail", "Export layer appearance failed");
    }
  );
}

/**
 * 导入层显示 JSON：只按方案名存入下拉列表，不改当前层显示界面。
 * @param {*} runtime 插件 runtime。
 * @returns {void}
 */
function importLayerAppearance(runtime) {
  var rt = runtime || gRuntime;
  if (!rt || typeof rt.chooseFile !== "function") {
    setLeftPanelStatus("statusImportLayerSetFail", "Import layer appearance failed");
    return;
  }
  var picked = rt.chooseFile({
    title: "Import Layer Appearance",
    accept: ".json",
    mode: "open",
    multiple: false,
  }) || {};
  if (!picked.ok) {
    setLeftPanelStatus("statusLayerSetCancelled", "Layer appearance file cancelled");
    return;
  }
  var path = firstChosenFilePath(picked);
  if (!path) {
    setLeftPanelStatus("statusImportLayerSetFail", "Import layer appearance failed");
    return;
  }
  var raw = readAppearanceFile(rt, path);
  var payload = null;
  try {
    payload = JSON.parse(String(raw || ""));
  } catch (parseErr) {
    payload = null;
  }
  if (!isAppearancePayload(payload)) {
    setLeftPanelStatus("statusImportLayerSetFail", "Import layer appearance failed");
    return;
  }
  var name = resolveImportedSchemeName(payload, path);
  if (!name) {
    setLeftPanelStatus("statusImportLayerSetFail", "Import layer appearance failed");
    return;
  }
  payload.name = name;
  gLayerAppearanceSchemes[name] = payload;
  // 只把名称加入显示方案列表，选中项与层树保持导入前状态。
  if (!writeLayerSetDropdown(name, false, "Imported layer appearance -> " + name)) {
    setLeftPanelStatus("statusImportLayerSetFail", "Import layer appearance failed");
    return;
  }
  setLeftPanelStatus("statusImportLayerSetOk", "Imported layer appearance");
}

function leftPanelHostMethods(runtime) {
  return {
    openSaveLayerSetDialog: function () {
      return openInputNameDialog(gRuntime || runtime);
    },
    importLayerAppearance: function () {
      return importLayerAppearance(gRuntime || runtime);
    },
    exportLayerAppearance: function () {
      return exportLayerAppearance(gRuntime || runtime);
    },
    applyLayerSet: function (name, previousName) {
      return applyLayerSetScheme(name, previousName);
    },
    openFillStyleDialog: function () {
      return openFillStyleDialog(gRuntime || runtime, { compact: true });
    },
    openFullFillStyleDialog: function () {
      return openFillStyleDialog(gRuntime || runtime, { compact: false, target: arguments[0] });
    },
    showContextMenu: function (opts) {
      var rt = gRuntime || runtime;
      if (!rt || typeof rt.showContextMenu !== "function") {
        console.log("[LeftPanelDemo] showContextMenu unavailable");
        return { ok: false, cancel: true, tapIndex: -1, label: "" };
      }
      try {
        return rt.showContextMenu(opts || {}) || { ok: false, cancel: true, tapIndex: -1, label: "" };
      } catch (err) {
        console.log("[LeftPanelDemo] showContextMenu failed", String(err && err.message ? err.message : err));
        return { ok: false, cancel: true, tapIndex: -1, label: "" };
      }
    },
    selectCurrentLayer: function (layerId) {
      var id = String(layerId || "").trim();
      if (!id) {
        return Promise.resolve(1);
      }
      var rt = gRuntime || runtime;
      if (!rt || typeof rt.executeCmdlet !== "function") {
        console.log("[LeftPanelDemo] executeCmdlet unavailable for selectCurrentLayer");
        return Promise.resolve(1);
      }
      // 诊断：HQML→executeCmdlet(RPC) 往返；与 telnet 同命令对比可看出插件桥开销。
      var t0 = Date.now();
      var request = ++layerBinding.request;
      layerBinding.pending = id;
      // 换板或收到更新的主窗确认后，旧命令的失败回调不能再回滚面板。
      function restoreSelection() {
        if (request !== layerBinding.request) return;
        layerBinding.pending = "";
        reloadLayerSchemaFromQuery(rt);
      }
      var p;
      try {
        p = executeLayerCommand(rt, "layer_schema.select " + id);
      } catch (err) {
        restoreSelection();
        throw err;
      }
      if (p && typeof p.then === "function") {
        return p.then(
          function (rc) {
            console.log(
              "[LeftPanelDemo][layerSwitch] selectCurrentLayer id=" +
                id +
                " cmdletMs=" +
                (Date.now() - t0) +
                " rc=" +
                String(rc)
            );
            // 页面高亮先于 RPC；失败必须由宿主真源恢复，不能留下假切层。
            if (Number(rc) !== 0) restoreSelection();
            return rc;
          },
          function (err) {
            console.log(
              "[LeftPanelDemo][layerSwitch] selectCurrentLayer FAIL id=" +
                id +
                " cmdletMs=" +
                (Date.now() - t0) +
                " err=" +
                String(err && err.message ? err.message : err)
            );
            restoreSelection();
            throw err;
          }
        );
      }
      console.log(
        "[LeftPanelDemo][layerSwitch] selectCurrentLayer id=" +
          id +
          " cmdletMs=" +
          (Date.now() - t0) +
          " sync"
      );
      if (Number(p) !== 0) restoreSelection();
      return p;
    },
    setLayerVisible: function (layerId, visible, scope) {
      var id = String(layerId || "").trim();
      if (!id) {
        return Promise.resolve(1);
      }
      // 左侧面板用户显隐须传 perm；省略 scope 时保持 temp，避免工具临时开层被保存。
      var rt = gRuntime || runtime;
      if (!rt || typeof rt.executeCmdlet !== "function") {
        console.log("[LeftPanelDemo] executeCmdlet unavailable for setLayerVisible");
        return Promise.resolve(1);
      }
      var vis = visible ? "1" : "0";
      var sc = String(scope || "temp").trim().toLowerCase();
      if (sc !== "perm" && sc !== "permanent") {
        sc = "temp";
      } else {
        sc = "perm";
      }
      // 诊断：可见性切换的插件 executeCmdlet 耗时（不含此前 HQS cloneTree/setData）。
      var t0 = Date.now();
      var p = executeLayerCommand(rt, "layer_schema.visible " + id + " " + vis + " " + sc);
      if (p && typeof p.then === "function") {
        return p.then(
          function (rc) {
            console.log(
              "[LeftPanelDemo][layerSwitch] setLayerVisible id=" +
                id +
                " vis=" +
                vis +
                " cmdletMs=" +
                (Date.now() - t0) +
                " rc=" +
                String(rc)
            );
            return rc;
          },
          function (err) {
            console.log(
              "[LeftPanelDemo][layerSwitch] setLayerVisible FAIL id=" +
                id +
                " cmdletMs=" +
                (Date.now() - t0)
            );
            throw err;
          }
        );
      }
      return p;
    },
    setOnlyThisLayers: function (layerIds, scope) {
      var ids = [];
      if (Array.isArray(layerIds)) {
        for (var i = 0; i < layerIds.length; i++) {
          var one = String(layerIds[i] != null ? layerIds[i] : "").trim();
          if (one) {
            ids.push(one);
          }
        }
      } else {
        var single = String(layerIds != null ? layerIds : "").trim();
        if (single) {
          ids.push(single);
        }
      }
      if (!ids.length) {
        return Promise.resolve(1);
      }
      var rt = gRuntime || runtime;
      if (!rt || typeof rt.executeCmdlet !== "function") {
        console.log("[LeftPanelDemo] executeCmdlet unavailable for setOnlyThisLayers");
        return Promise.resolve(1);
      }
      var sc = String(scope || "temp").trim().toLowerCase();
      if (sc !== "perm" && sc !== "permanent") {
        sc = "temp";
      } else {
        sc = "perm";
      }
      return executeLayerCommand(rt, "layer_schema.only_this " + ids.join(" ") + " " + sc);
    },
    setLayerSelectable: function (layerId, selectable, scope) {
      var id = String(layerId || "").trim();
      if (!id) {
        return Promise.resolve(1);
      }
      var rt = gRuntime || runtime;
      if (!rt || typeof rt.executeCmdlet !== "function") {
        console.log("[LeftPanelDemo] executeCmdlet unavailable for setLayerSelectable");
        return Promise.resolve(1);
      }
      var sel = selectable ? "1" : "0";
      var sc = String(scope || "temp").trim().toLowerCase();
      if (sc !== "perm" && sc !== "permanent") {
        sc = "temp";
      } else {
        sc = "perm";
      }
      return executeLayerCommand(rt, "layer_schema.selectable " + id + " " + sel + " " + sc);
    },
    setLayerDisplay: function (layerId, style) {
      return setLayerDisplay(layerId, style);
    },
    setViewVisible: function (viewId, visible) {
      return setViewVisible(viewId, visible);
    },
    setViewDisplay: function (viewId, style) {
      return setViewDisplay(viewId, style);
    },
    setViewGray: function (gray) {
      return setViewGray(!!gray);
    },
    applyLayerDisplayBulkFromTree: function (nodes, stylePatch) {
      applyLayerDisplayBulkFromTree(nodes, stylePatch);
    },
  };
}

/**
 * 收齐层表/视图/灰度 + 主题图标为一次 patch。
 * @details openWithHost→prepareState 会重建 container.data，故不能在 open 前写 data；
 *          应把本 patch 经 hostCtx 传入，由 prepareState 合并后再首次 pushStateToQml。
 * @param {*} layerDs 层表查询结果。
 * @param {*} viewDs 视图选项查询结果。
 * @param {*} grayDs 灰度查询结果。
 * @param {string} theme 宿主主题（light/dark）。
 * @returns {Object} 供 hostCtx / setData 使用的扁平 patch。
 */
function collectLeftPanelSeedPatch(layerDs, viewDs, grayDs, theme) {
  var stub = { data: {}, closed: false };
  var prev = gLeftPanelContainer;
  gLeftPanelContainer = stub;
  gLeftPanelSetDataBatch = {};
  try {
    applyLayerThemeIcons(stub.data, theme);
    applyLayerSchemaQueryResult(layerDs || {});
    applyViewOptionsQueryResult(viewDs || {});
    applyViewGrayQueryResult(grayDs || {});
  } finally {
    var batch = gLeftPanelSetDataBatch || {};
    gLeftPanelSetDataBatch = null;
    gLeftPanelContainer = prev;
  }
  var patch = {};
  var sk = Object.keys(stub.data);
  for (var i = 0; i < sk.length; i++) {
    patch[sk[i]] = stub.data[sk[i]];
  }
  var bk = Object.keys(batch);
  for (var j = 0; j < bk.length; j++) {
    patch[bk[j]] = batch[bk[j]];
  }
  return patch;
}

/**
 * 查齐数据后打开左侧 dock：seed 经 hostCtx 在首次 push 前注入。
 * @param {*} runtime 插件 runtime。
 * @param {*} HB HqmlBundle API。
 * @param {*} layerDs 层表查询结果。
 * @param {*} viewDs 视图选项查询结果。
 * @param {*} grayDs 灰度查询结果。
 * @returns {number} CommandResult：0 成功，1 失败。
 */
function presentLeftPanel(runtime, HB, layerDs, viewDs, grayDs) {
  var theme = currentHostTheme(runtime);
  var seed = collectLeftPanelSeedPatch(layerDs, viewDs, grayDs, theme);
  var hostCtx = {};
  var seedKeys = Object.keys(seed);
  for (var i = 0; i < seedKeys.length; i++) {
    hostCtx[seedKeys[i]] = seed[seedKeys[i]];
  }
  hostCtx.hostLang = currentHostLang(runtime);
  var container = HB.createContainer(runtime, LEFT_PANEL_BUNDLE, {}, {
    hostCtx: hostCtx,
    hostMethods: leftPanelHostMethods(runtime),
  });
  var dialogId = container.openWithHost(function (qml, context) {
    context.__pcb_command_panel_slot = "left";
    return runtime.showCommandPanel(qml, context);
  });
  if (container.dlg) {
    gLeftPanelContainer = container;
    gActiveLayerSetName = "Default";
    // 兜底：若 prepareState 未带上业务字段，再一次 setData（仍单帧）。
    var needPush = false;
    for (var k = 0; k < seedKeys.length; k++) {
      var key = seedKeys[k];
      if (container.data[key] === undefined) {
        needPush = true;
        break;
      }
    }
    if (needPush && typeof container.setData === "function") {
      container.setData(seed);
    }
    gLastPanelLang = normLang(container.data && (container.data.host_lang || container.data.hostLang || container.data.lang));
    gLastPanelTheme = normTheme(container.data && container.data.host_theme);
    startLanguagePolling(runtime);
    // 记下开面板时的 Default，之后切回该方案才能还原层显示。
    rememberDefaultAppearance(runtime);
    console.log("[LeftPanelDemo] active left panel container ready (data-first hostCtx)");
  }
  return container.dlg ? 0 : 1;
}

function openLeftPanel(runtime) {
  installLanguageLiveRefresh(runtime);
  installLayerSchemaRefresh(runtime);
  installWorkspaceRebindRefresh(runtime);
  const HB =
    typeof HqmlBundle !== "undefined" && HqmlBundle
      ? HqmlBundle
      : typeof globalThis !== "undefined"
        ? globalThis.HqmlBundle
        : null;
  if (!HB || typeof HB.createContainer !== "function") {
    console.log("[LeftPanelDemo] HqmlBundle unavailable");
    return 1;
  }
  // 已打开：只重查并一次 setData，勿再 openWithHost。
  // 宿主曾被其它面板（如 Sch sch_hier）clearPanelContainer 时 dlg 已死但 closed 未置位。
  if (gLeftPanelContainer && gLeftPanelContainer.dlg && !gLeftPanelContainer.closed) {
    var stillAlive = false;
    try {
      stillAlive =
        typeof gLeftPanelContainer.dlg.dialogId === "function" &&
        Number(gLeftPanelContainer.dlg.dialogId() || 0) > 0;
    } catch (e) {
      stillAlive = false;
    }
    if (stillAlive) {
      // 切 PCB Tab 再开：必须整树替换，勿走指纹跳过。
      gForceLayerTreeReload = true;
      reloadLeftPanelDataFromQuery(runtime);
      rememberDefaultAppearance(runtime);
      return 0;
    }
    gLeftPanelContainer.closed = true;
    gLeftPanelContainer = null;
  }
  // 先查齐层表/视图/灰度，再 create+open，避免空壳先显示再连刷。
  if (!runtime || typeof runtime.query !== "function") {
    console.log("[LeftPanelDemo] runtime.query unavailable; open without schema data");
    return presentLeftPanel(runtime, HB, {}, {}, {});
  }
  var gen = ++gLeftPanelDataQueryGen;
  ++gLayerSchemaQueryGen;
  ++gViewOptionsQueryGen;
  ++gViewGrayQueryGen;
  var onReady = function (layerDs, viewDs, grayDs) {
    if (gen !== gLeftPanelDataQueryGen) {
      return;
    }
    presentLeftPanel(runtime, HB, layerDs, viewDs, grayDs);
  };
  var onFail = function (err) {
    if (gen !== gLeftPanelDataQueryGen) {
      return;
    }
    console.log("[LeftPanelDemo] open data query failed", String(err || ""));
    presentLeftPanel(runtime, HB, {}, {}, {});
  };
  try {
    whenLeftPanelQueriesReady(runtime, onReady, onFail);
  } catch (e) {
    console.log("[LeftPanelDemo] open data query exception", String(e && e.message ? e.message : e));
    return presentLeftPanel(runtime, HB, {}, {}, {});
  }
  // 异步展示：命令先返回成功；面板在数据就绪后注入。
  return 0;
}
