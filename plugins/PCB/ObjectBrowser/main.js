const CMD_OPEN_OBJECT_BROWSER = "builtin.object_browser.open";
const OBJECT_BROWSER_BUNDLE = "object_browser";
const TOPIC_THEME_APPLY = "pcb.ctrl.config.theme.apply";
const TOPIC_LANGUAGE_APPLY = "pcb.ctrl.config.language.apply";
const CHECKED_BLACK_ICON = "icons/black/checked.png";
const UNCHECKED_BLACK_ICON = "icons/black/unchecked.png";
const CHECKED_LIGHT_ICON = "icons/light/checked.png";
const UNCHECKED_LIGHT_ICON = "icons/light/unchecked.png";

var gRuntime = null;
var objectBrowserContainer = null;
let lastObjectBrowserTheme = "";
let lastObjectBrowserLanguage = "";
let themeSubscriptionInstalled = false;
let themePollingStarted = false;
function objectBrowserAppLog(runtime, message) {
  // 默认静默；调试时设 globalThis.__PCB_OB_VERBOSE__ = true。
  try {
    if (typeof globalThis === "undefined" || !globalThis.__PCB_OB_VERBOSE__) {
      return;
    }
  } catch (_v) {
    return;
  }
  const text = "[ObjectBrowser:UI] " + String(message || "");
  try {
    if (runtime && typeof runtime.logInfo === "function") {
      runtime.logInfo(text);
    }
  } catch (error) {
    console.log("[ObjectBrowser:UI] runtime.logInfo failed", String(error || "unknown"));
  }
  console.log(text);
}

function registerOpenCommand(runtime) {
  if (!runtime || typeof runtime.registerCommandCallback !== "function") {
    return;
  }
  runtime.registerCommandCallback(
    CMD_OPEN_OBJECT_BROWSER,
    function () {
      return openObjectBrowser(gRuntime || runtime);
    },
    "Object Browser",
    "Open the built-in Object Browser mini program"
  );
}

App({
  // initialize() 内就会跑 onLoad，比 onAppInit 更早，避免左侧条抢跑时报未知命令。
  onLoad() {
    gRuntime = this.runtime;
    registerOpenCommand(gRuntime);
  },
  onAppInit() {
    gRuntime = this.runtime;
    objectBrowserAppLog(gRuntime, "main onAppInit");
    registerOpenCommand(gRuntime);
    installComponentRefresh(gRuntime);
  },
  onWndInit() {
    gRuntime = this.runtime;
    registerOpenCommand(gRuntime);
  },
});

function hqmlBundleApi() {
  if (typeof HqmlBundle !== "undefined" && HqmlBundle) {
    return HqmlBundle;
  }
  if (typeof globalThis !== "undefined" && globalThis.HqmlBundle) {
    return globalThis.HqmlBundle;
  }
  return null;
}

function currentHostTheme(runtime) {
  try {
    return String(runtime.hostTheme() || "light");
  } catch (_error) {
    return "light";
  }
}

function applyThemeIcons(data, theme) {
  const dark = String(theme || "").toLowerCase().indexOf("dark") >= 0;
  data.host_theme = dark ? "dark" : "light";
  const checkedIcon = dark ? CHECKED_BLACK_ICON : CHECKED_LIGHT_ICON;
  const uncheckedIcon = dark ? UNCHECKED_BLACK_ICON : UNCHECKED_LIGHT_ICON;
  data.checkboxCheckedIcon = checkedIcon;
  data.checkboxUncheckedIcon = uncheckedIcon;
  data.dimIcon = data.dimEnabled ? checkedIcon : uncheckedIcon;
  data.selectIcon = data.selectEnabled ? checkedIcon : uncheckedIcon;
  data.zoomIcon = data.zoomEnabled ? checkedIcon : uncheckedIcon;
  data.clearSelectionIcon = data.clearSelectionEnabled ? checkedIcon : uncheckedIcon;
}

function normalizedTheme(theme) {
  return String(theme || "").toLowerCase().indexOf("dark") >= 0 ? "dark" : "light";
}

function normalizedLanguage(language) {
  return String(language || "").toLowerCase().indexOf("zh") >= 0 ? "zh-CN" : "en-US";
}

function currentHostLanguage(runtime) {
  try {
    return normalizedLanguage(runtime && typeof runtime.hostLang === "function" ? runtime.hostLang() : "en-US");
  } catch (_error) {
    return "en-US";
  }
}

function languageFromPayload(payloadJson) {
  try {
    const payload = typeof payloadJson === "string" ? JSON.parse(payloadJson || "{}") : (payloadJson || {});
    const value = payload.language || payload.lang || payload.value || "";
    return value ? normalizedLanguage(value) : "";
  } catch (_error) {
    return "";
  }
}

function localizedRows(rows, names) {
  return (Array.isArray(rows) ? rows : []).map(function (row) {
    const copy = Object.assign({}, row);
    if (Object.prototype.hasOwnProperty.call(names, copy.id)) {
      copy.name = String(names[copy.id] || copy.name || "");
    }
    return copy;
  });
}

function applyLocalizedRows(data) {
  const componentNames = {
    all_components: data.allComponentsText,
  };
  const footprintNames = {
    all_footprints: data.allFootprintsText,
  };
  const groupNames = {};
  const netNames = {
    all_nets: data.allNetsText,
    net_type_power: data.powerNetsText,
    net_type_signal: data.signalNetsText,
  };
  const padstackNames = {
    padstack_type_all: data.allText,
    padstack_type_through_pin: data.throughPinText,
    padstack_type_smd_pin: data.smdPinText,
    padstack_type_testpoint: data.testpointText,
    padstack_type_via: data.viaText,
    padstack_type_mechanical: data.mechanicalText,
    padstack_type_tooling: data.toolingText,
    padstack_type_mounting: data.mountingText,
    padstack_type_fiducial: data.fiducialText,
    padstack_type_bond_finger: data.bondFingerText,
    padstack_type_die_pad: data.diePadText,
  };
  data.componentTypeSource = localizedRows(data.componentTypeSource, componentNames);
  data.componentTypeRows = localizedRows(data.componentTypeRows, componentNames);
  data.footprintTypeSource = localizedRows(data.footprintTypeSource, footprintNames);
  data.footprintTypeRows = localizedRows(data.footprintTypeRows, footprintNames);
  data.groupTypeSource = localizedRows(data.groupTypeSource, groupNames);
  data.groupTypeRows = localizedRows(data.groupTypeRows, groupNames);
  data.netTypeSource = localizedRows(data.netTypeSource, netNames);
  data.netTypeRows = localizedRows(data.netTypeRows, netNames);
  data.padstackTypeSource = localizedRows(data.padstackTypeSource, padstackNames);
  data.padstackTypeRows = localizedRows(data.padstackTypeRows, padstackNames);
}

function visibleTypeCount(rows) {
  return (Array.isArray(rows) ? rows : []).filter(function (row) {
    return row && row.isAll !== true;
  }).length;
}

function visibleLeafCount(rows) {
  return (Array.isArray(rows) ? rows : []).reduce(function (total, row) {
    return total + (Array.isArray(row && row.children) ? row.children.length : 0);
  }, 0);
}

function countedTitle(count, label) {
  return "(" + String(Math.max(0, Number(count) || 0)) + ") " + String(label || "");
}

function applyObjectBrowserI18n(data, language) {
  const ns = typeof globalThis !== "undefined" && globalThis.PcbHqmlBundleNs
    ? globalThis.PcbHqmlBundleNs
    : null;
  if (ns && typeof ns.applyI18nToData === "function") {
    ns.applyI18nToData(data, language);
  }
  applyLocalizedRows(data);
  data.componentTypesTitle = countedTitle(visibleTypeCount(data.componentTypeRows), data.componentTypesLabel);
  data.componentsTitle = countedTitle(visibleLeafCount(data.componentTree), data.componentsLabel);
  data.footprintTypesTitle = countedTitle(visibleTypeCount(data.footprintTypeRows), data.footprintTypesLabel);
  data.footprintsTitle = countedTitle(Array.isArray(data.footprintTree) ? data.footprintTree.length : 0, data.footprintsLabel);
  data.groupTypesTitle = countedTitle(visibleTypeCount(data.groupTypeRows), data.groupTypesLabel);
  data.netTypesTitle = countedTitle(visibleTypeCount(data.netTypeRows), data.netTypesLabel);
  data.netsTitle = countedTitle(Array.isArray(data.netTree) ? data.netTree.length : 0, data.netsLabel);
  data.padstackTypesTitle = countedTitle(visibleTypeCount(data.padstackTypeRows), data.padstackTypesLabel);
  data.padstacksTitle = countedTitle(Array.isArray(data.padstackRows) ? data.padstackRows.length : 0, data.padstacksLabel);
  data.padstackInstancesTitle = countedTitle(Array.isArray(data.padstackInstanceRows) ? data.padstackInstanceRows.length : 0, data.instancesLabel);
}

function refreshObjectBrowserLanguage(runtime, languageHint) {
  const container = objectBrowserContainer;
  if (!container || container.closed || !container.data) {
    return;
  }
  const language = normalizedLanguage(languageHint || currentHostLanguage(runtime));
  lastObjectBrowserLanguage = language;
  container.data.host_lang = language;
  container.data.hostLang = language;
  container.data.lang = language;
  applyObjectBrowserI18n(container.data, language);
  if (container.stash) {
    container.stash.lastLang = language;
  }
  if (typeof container.setTitle === "function") {
    container.setTitle(String(container.data.title || "Object Browser"));
  }
  if (typeof container.pushStateToQml === "function") {
    container.pushStateToQml();
  }
}

function refreshObjectBrowserTheme(runtime, themeHint) {
  const container = objectBrowserContainer;
  if (!container || container.closed || !container.data || !container.stash) {
    return;
  }
  const theme = normalizedTheme(themeHint || currentHostTheme(runtime));
  if (theme === lastObjectBrowserTheme) {
    return;
  }
  lastObjectBrowserTheme = theme;
  applyThemeIcons(container.data, theme);
  container.stash.lastTheme = theme;
  try {
    if (typeof HqHtmlToQml !== "undefined" && typeof HqHtmlToQml.processHqss === "function") {
      const viewport = container.stash.vp || {};
      const result = HqHtmlToQml.processHqss(
        container.stash.hqssText || "",
        container.stash.bundleDir || "",
        container.stash.pluginRoot || "",
        {
          window_width: Number(viewport.window_width || viewport.width || 1024),
          window_height: Number(viewport.window_height || viewport.height || 768),
          color_scheme: theme,
          locale: String(container.data.host_lang || "zh-CN"),
        },
        container.stash.globalHqss || ""
      );
      if (result && result.ok) {
        container._activeSheet = String(result.active_sheet || "");
        if (result.vars && typeof result.vars === "object") {
          container.data.hqss = container.data.hqss || {};
          container.data.hqss.vars = result.vars;
        }
      }
    }
    if (typeof container.recompileAndSwapInnerQmlForLayoutBinding === "function" &&
        container.recompileAndSwapInnerQmlForLayoutBinding()) {
      return;
    }
    if (typeof container.pushStateToQml === "function") {
      container.pushStateToQml();
    }
  } catch (error) {
    console.log("[ObjectBrowser] live theme refresh failed", String(error && error.message ? error.message : error));
  }
}

function installThemeLiveRefresh(runtime) {
  if (themeSubscriptionInstalled || !runtime || typeof runtime.subscribeControlEvent !== "function") {
    return;
  }
  setTimeout(function () {
    if (themeSubscriptionInstalled) {
      return;
    }
    try {
      runtime.subscribeControlEvent(TOPIC_THEME_APPLY, function () {
        refreshObjectBrowserTheme(gRuntime || runtime, currentHostTheme(gRuntime || runtime));
      });
      runtime.subscribeControlEvent(TOPIC_LANGUAGE_APPLY, function (_topic, payloadJson) {
        refreshObjectBrowserLanguage(gRuntime || runtime, languageFromPayload(payloadJson));
      });
      themeSubscriptionInstalled = true;
    } catch (error) {
      console.log("[ObjectBrowser] theme refresh subscribe failed", String(error && error.message ? error.message : error));
    }
  }, 0);
}

function startThemePolling(runtime) {
  if (themePollingStarted || !runtime) {
    return;
  }
  themePollingStarted = true;
  function poll() {
    try {
      if (objectBrowserContainer && !objectBrowserContainer.closed) {
        refreshObjectBrowserTheme(gRuntime || runtime, currentHostTheme(gRuntime || runtime));
        const language = currentHostLanguage(gRuntime || runtime);
        if (language !== lastObjectBrowserLanguage) {
          refreshObjectBrowserLanguage(gRuntime || runtime, language);
        }
      }
    } catch (error) {
      console.log("[ObjectBrowser] theme poll failed", String(error && error.message ? error.message : error));
    }
    setTimeout(poll, 250);
  }
  setTimeout(poll, 250);
}

function openObjectBrowser(runtime) {
  objectBrowserAppLog(runtime, "openObjectBrowser invoked");
  if (objectBrowserContainer &&
      objectBrowserContainer.dlg &&
      !objectBrowserContainer.closed) {
    var stillAlive = false;
    try {
      stillAlive =
        typeof objectBrowserContainer.dlg.dialogId === "function" &&
        Number(objectBrowserContainer.dlg.dialogId() || 0) > 0;
    } catch (e) {
      stillAlive = false;
    }
    if (stillAlive) {
      // 已打开时仍须按当前工程重查；切 PCB Tab 不会关面板。
      // 回调返回值是 CommandResult（0=Success），不能把 dialogId 当结果码（曾把 id=3 误判为 InvalidArgs）。
      scheduleComponentReload(runtime, "panel-reopen");
      return 0;
    }
    objectBrowserContainer.closed = true;
    objectBrowserContainer = null;
  }

  objectBrowserContainer = null;
  installThemeLiveRefresh(runtime);
  const language = currentHostLanguage(runtime);
  const theme = normalizedTheme(currentHostTheme(runtime));
  const bundle = hqmlBundleApi();
  if (!bundle || typeof bundle.createContainer !== "function") {
    if (typeof runtime.showMessage === "function") {
      runtime.showMessage(
        "Object Browser",
        "HqmlBundle is unavailable in the current host.",
        3,
        3000
      );
    }
    return 0;
  }

  const container = bundle.createContainer(
    runtime,
    OBJECT_BROWSER_BUNDLE,
    {
      host_lang: language,
      host_theme: theme,
    },
    {
      hostMethods: objectBrowserHostMethods(runtime),
    }
  );
  applyThemeIcons(container.data, theme);
  applyObjectBrowserI18n(container.data, language);
  const dialogId = container.openWithHost(function (qml, context) {
    context.__pcb_command_panel_slot = "project";
    return runtime.showCommandPanel(qml, context);
  });
  if (container.dlg) {
    objectBrowserContainer = container;
    objectBrowserAppLog(runtime, "container opened dialogId=" + String(dialogId || 0));
    lastObjectBrowserTheme = normalizedTheme(container.data && container.data.host_theme);
    lastObjectBrowserLanguage = language;
    startThemePolling(runtime);
    scheduleComponentReload(runtime, "panel-open");
    if (typeof container.setTitle === "function") {
      container.setTitle(String(container.data.title || "Object Browser"));
    }
  }
  // 与 Property/LeftPanel 一致：成功=0、失败=1；勿返回 dialogId（会落入 CommandResult 枚举）。
  return dialogId ? 0 : 1;
}
