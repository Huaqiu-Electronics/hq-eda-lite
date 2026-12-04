// Constraints Demo: same HQML mini-program bundle mechanism as LeftPanelDemo.
// It opens as a modal dialog instead of being injected into the left dock.

const CMD_CONSTRAINTS = "constraints_demo";
const CONSTRAINTS_BUNDLE = "constraints";
const CLEARANCE_PRIORITY_BUNDLE = "clearance_priority";
const TOPIC_THEME_APPLY = "pcb.ctrl.config.theme.apply";
const LAYER_TREE_DARK_EXPAND_ICON = "icons/black/LayerDisPlayDownArrow.png";
const LAYER_TREE_DARK_COLLAPSE_ICON = "icons/black/LayerDisPlayRightArrow.png";
const LAYER_TREE_LIGHT_EXPAND_ICON = "icons/light/LayerDisPlayDownArrowLight.png";
const LAYER_TREE_LIGHT_COLLAPSE_ICON = "icons/light/LayerDisPlayRightArrowLight.png";

/**
 * @brief 建立插件实例的会话路由；工程数据只保存在各自 session 中。
 * @param runtime 插件宿主，事件订阅在本实例生命周期内复用。
 * @returns 含会话登记和请求编号的实例，不写入文件顶层状态。
 */
function createConstraintsApp(runtime) {
  var app = { runtime: runtime, sessions: [], sequence: 0, closed: false };
  runtime.subscribeDataEvent("pcb.data.workspace.response", function (_topic, payload) {
    var value;
    try { value = typeof payload === "string" ? JSON.parse(payload) : payload; } catch (_error) { return; }
    app.sessions.slice().forEach(function (session) {
      var pending = value && session.pending[value.requestId];
      if (!pending || pending.resource !== value.resource || session.closed) return;
      delete session.pending[value.requestId];
      if (pending.timer) clearTimeout(pending.timer);
      if (value.error) pending.reject(new Error(value.error));
      else if (session.binding && (value.workspaceId !== session.binding.workspaceId
          || value.documentKey !== session.binding.documentKey)) {
        pending.reject(new Error("原工程已关闭或更换，请重新打开约束窗口"));
      } else pending.resolve(value);
    });
  });
  if (typeof runtime.subscribeControlEvent === "function") {
    runtime.subscribeControlEvent(TOPIC_THEME_APPLY, function () {
      app.sessions.slice().forEach(function (session) { refreshConstraintsTheme(session); });
    });
  }
  return app;
}

/**
 * @brief 结束单个对话框会话；拒绝其等待请求，迟到响应不能再更新页面。
 * @param session 要释放的对话框会话；重复调用无副作用。
 */
function disposeConstraints(session) {
  if (!session || session.closed) return;
  session.closed = true;
  if (session.timer) clearTimeout(session.timer);
  Object.keys(session.pending).forEach(function (id) {
    var pending = session.pending[id];
    if (pending.timer) clearTimeout(pending.timer);
    pending.reject(new Error("约束窗口已关闭"));
  });
  session.pending = {};
  session.app.sessions = session.app.sessions.filter(function (item) { return item !== session; });
  session.container = null;
}

/**
 * @brief 向会话固定工作区发起请求；仅首次 scope 请求继承菜单调用上下文。
 * @param session 当前对话框的运行时、身份与独立等待队列。
 * @param channel 页面使用的 width、via 或 rules 接口，由插件映射为宿主资源。
 * @param values 页面 read/apply 操作及草稿；section 仅用于 rules 接口。
 * @returns 宿主权威结果；关闭、超时、身份不符或命令失败时拒绝。
 */
function requestSessionRules(session, channel, values) {
  if (session.closed) return Promise.reject(new Error("约束窗口已关闭"));
  if (!session.binding && !(channel === "rules" && values.section === "scope"))
    return Promise.reject(new Error("约束窗口尚未绑定工程"));
  var runtime = session.app.runtime;
  var id = "constraints-" + Date.now() + "-" + (++session.app.sequence);
  // 页面协议只在插件内解释；宿主接收通用资源信封，不认识页面回调名。
  var section = channel === "rules" || channel === "constraints" ? values.section : channel;
  var resource = section === "scope" ? "workspace" : section === "query" ? "query" :
    (channel === "constraints" ? "constraints." : "rules.") + section;
  var request = { resource: resource, operation: section === "scope" ? "scope" : values.operation === "apply" ? "apply" : "read" };
  if (channel === "via" && values.operation === "psk") request.operation = "psk";
  if (session.binding) {
    request.workspaceId = session.binding.workspaceId;
    request.documentKey = session.binding.documentKey;
    request.windowId = session.binding.context.targetWindowId;
  }
  if (resource === "query") {
    request.sql = values.sql;
    if (values.constraintSection) request.constraintSection = values.constraintSection;
  }
  if (resource === "rules.object") request.query = values.query;
  if (request.operation === "apply" || request.operation === "psk") request.payload = values;
  var command = "workspace.request " + id + " " + encodeURIComponent(JSON.stringify(request));
  return new Promise(function (resolve, reject) {
    var entry = { resolve: resolve, reject: reject, resource: resource, timer: 0 };
    session.pending[id] = entry;
    function fail(error) {
      if (!session.pending[id]) return;
      delete session.pending[id];
      if (entry.timer) clearTimeout(entry.timer);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
    entry.timer = setTimeout(function () { fail("规则请求超时，请重试"); }, 30000);
    try {
      var result = session.binding ? runtime.executeCmdlet(command, session.binding.context) : runtime.executeCmdlet(command);
      Promise.resolve(result).then(function (rc) { if (Number(rc) !== 0) fail("规则命令失败：" + rc); }, fail);
    } catch (error) { fail(error); }
  });
}

/**
 * @brief 仅允许一个约束窗口；首次打开捕获原工程，重复点击保留现有草稿。
 * @param app 插件实例，登记的活动或正在创建的会话最多一个。
 * @returns 已打开或正在创建返回 0；插件退出返回 1；绑定失败通过宿主消息说明。
 */
function beginConstraints(app) {
  if (app.closed) return 1;
  var existing = app.sessions[0];
  if (existing) {
    // 创建阶段也占用唯一窗口名额，避免异步绑定时连续点击产生多个窗口。
    if (existing.container && existing.container.closed) disposeConstraints(existing);
    else return 0;
  }
  var session = { app: app, binding: null, pending: {}, container: null, lastTheme: "", timer: 0, closed: false };
  app.sessions.push(session);
  requestSessionRules(session, "rules", { section: "scope", operation: "read" }).then(function (binding) {
    if (session.closed) return;
    if (!binding.context || !binding.context.targetWorkspaceId || !binding.context.targetWindowId || !binding.documentKey)
      throw new Error("宿主未返回完整工程上下文");
    session.binding = binding;
    if (openConstraintsDialog(session) !== 0) disposeConstraints(session);
  }).catch(function (error) {
    if (!session.closed) notifyConstraintsError(app.runtime, String(error.message || error));
    disposeConstraints(session);
  });
  return 0;
}

function constraintsNowMs() {
  return Date.now();
}

function logConstraintsTiming(stage, startMs, extra) {
  var dt = Math.max(0, constraintsNowMs() - Number(startMs || 0));
  var suffix = extra ? " " + String(extra) : "";
  console.log("[ConstraintsDemo][timing] " + String(stage || "unknown") + " " + String(dt) + "ms" + suffix);
  console.error(
    "--------- [ConstraintsDemo][timing] "
      + String(stage || "unknown")
      + " = " + String(dt) + "ms"
      + suffix
      + " ---------"
  );
}

App({
  onAppInit() {
    var app = createConstraintsApp(this.runtime);
    this.constraints = app;
    this.runtime.registerCommandCallback(CMD_CONSTRAINTS, function () { return beginConstraints(app); },
      "Constraints", "Open the constraints editor dialog");
  },
  onUnload() {
    var app = this.constraints;
    if (!app) return;
    app.closed = true;
    app.sessions.slice().forEach(disposeConstraints);
  },
  lifecycles: {
    /** @brief 宿主退出时结束该插件实例的全部会话，不影响其他插件。 */
    onAppExit() {
      var app = this.constraints;
      if (!app) return;
      app.closed = true;
      app.sessions.slice().forEach(disposeConstraints);
    },
  },
});

function openConstraintsDialog(session) {
  var runtime = session.app.runtime;
  console.error("[ConstraintsDemo] NEW SCRIPT LOADED 2026-07-06");
  if (!runtime || typeof runtime.showMPModal !== "function") {
    notifyConstraintsError(runtime, "showMPModal unavailable");
    return 1;
  }

  var __t0 = Date.now();
  var hostMethods = {
    constraintQuery: function (sql, constraintSection) {
      return requestSessionRules(session, "rules", { section: "query", operation: "read", sql: sql,
        constraintSection: constraintSection, documentKey: session.binding.documentKey });
    },
    constraintRules: function (values) { return requestSessionRules(session, "constraints", values); },
    closeSession: function () { disposeConstraints(session); },
    designRules: function (values) { return requestSessionRules(session, "rules", values); },
    widthRules: function (values) { return requestSessionRules(session, "width", values); },
    viaRules: function (values) { return requestSessionRules(session, "via", values); },
    confirmConstraints: function (values) {
      applyConstraints(values);
    },
    pickColor: function (currentColor) {
      return openColorPickDialog(runtime, currentColor);
    },
    openClearancePriorityDialog: function () {
      return openClearancePriorityDialog(runtime);
    },
  };
  var r = null;
  var HB =
    typeof HqmlBundle !== "undefined" && HqmlBundle
      ? HqmlBundle
      : typeof globalThis !== "undefined"
        ? globalThis.HqmlBundle
        : null;
  if (HB && typeof HB.createContainer === "function") {
    var createT0 = constraintsNowMs();
    var container = HB.createContainer(runtime, CONSTRAINTS_BUNDLE, {}, { hostMethods: hostMethods });
    logConstraintsTiming("createContainer", createT0);
    session.container = container;
    applyConstraintsTreeThemeIcons(container.data, currentHostTheme(runtime));
    installConstraintsTiming(container);
    installConstraintsCompileCache(container);
    var dialogOpenT0 = constraintsNowMs();
    var dialogId = container.openDialog();
    logConstraintsTiming("openDialog", dialogOpenT0, "dialogId=" + String(dialogId || 0));
    r = { ok: !!dialogId, dialogId: dialogId, error: dialogId ? "" : "HqmlBundle.openDialog failed" };
    if (dialogId && container.dlg) {
      session.lastTheme = normTheme(container.data && container.data.host_theme);
      startThemePolling(session);
    }
  } else {
    r = runtime.showMPModal(CONSTRAINTS_BUNDLE, hostMethods);
  }
  var __dtMs = Date.now() - __t0;
  console.error("[ConstraintsDemo] constraints UI load: " + __dtMs + " ms (click -> shown)");
  console.error("--------- [ConstraintsDemo] click -> shown = " + String(__dtMs) + "ms ---------");
  if (!r || !r.ok) {
    notifyConstraintsError(runtime, "constraints modal failed: " + (r && r.error ? String(r.error) : "unknown"));
    return 1;
  }
  return 0;
}

function openClearancePriorityDialog(runtime) {
  if (!runtime || typeof runtime.showMPModal !== "function") {
    notifyConstraintsError(runtime, "showMPModal unavailable for clearance priority");
    return 0;
  }
  var r = runtime.showMPModal(CLEARANCE_PRIORITY_BUNDLE);
  if (!r || !r.ok) {
    notifyConstraintsError(runtime, "clearance priority modal failed: " + (r && r.error ? String(r.error) : "unknown"));
    return 0;
  }
  return Number(r.dialogId) || 0;
}

/**
 * @brief 仅在当前容器中缓存编译产物；不跨工程保存页面状态。
 * @param container 当前对话框容器，缓存随容器释放。
 */
function installConstraintsCompileCache(container) {
  if (!container || typeof container.compile !== "function" || container.__constraintsCompileCacheInstalled) return;
  container.__constraintsCompileCacheInstalled = true;
  var compile = container.compile, cached = null;
  container.compile = function () {
    var pack = container.pack || {};
    var key = JSON.stringify([container.bundleId, pack.hqml, container._activeSheet, pack.config, container.data]);
    if (cached && cached.key === key) {
      container.compiledQml = cached.qml;
      container._hqLayoutSubtreeRebuildDeps = JSON.parse(cached.deps);
      container._compEventRouteTable = JSON.parse(cached.routes);
      return true;
    }
    var ok = compile.call(container);
    if (ok) cached = { key: key, qml: container.compiledQml,
      deps: JSON.stringify(container._hqLayoutSubtreeRebuildDeps || []),
      routes: JSON.stringify(container._compEventRouteTable || {}) };
    return ok;
  };
}

function installConstraintsTiming(container) {
  if (!container || container.__constraintsTimingInstalled) {
    return;
  }
  container.__constraintsTimingInstalled = true;

  if (typeof container.pushStateToQml === "function") {
    var originalPushStateToQml = container.pushStateToQml;
    container.pushStateToQml = function (skipAppDataSnapshot) {
      applyConstraintsPalette(this.data);
      var t0 = constraintsNowMs();
      var result = originalPushStateToQml.call(this, skipAppDataSnapshot);
      logConstraintsTiming(
        "pushStateToQml",
        t0,
        "skipAppDataSnapshot=" + String(!!skipAppDataSnapshot)
      );
      return result;
    };
  }

  if (typeof container.recompileAndSwapInnerQmlForLayoutBinding === "function") {
    var originalRecompileAndSwap = container.recompileAndSwapInnerQmlForLayoutBinding;
    container.recompileAndSwapInnerQmlForLayoutBinding = function () {
      var t0 = constraintsNowMs();
      var ok = originalRecompileAndSwap.call(this);
      logConstraintsTiming(
        "recompileAndSwapInnerQmlForLayoutBinding",
        t0,
        "ok=" + String(!!ok) + " source=" + String(this.__constraintsLastCompileSource || "")
      );
      return ok;
    };
  }
}

function currentHostTheme(runtime) {
  try {
    return String(runtime.hostTheme() || "light");
  } catch (_e) {
    return "light";
  }
}

function normTheme(theme) {
  return String(theme || "").toLowerCase().indexOf("dark") >= 0 ? "dark" : "light";
}

/** @brief 向控件默认读取的宿主主题键同步本对话框配色，兼容预编译和实时切换。 */
function applyConstraintsPalette(data) {
  if (!data) return;
  var dark = normTheme(data.host_theme) === "dark";
  data.hqss = data.hqss || {};
  var vars = data.hqss.vars = data.hqss.vars || {};
  vars.hq_bg = dark ? "#2c2c2c" : "#ffffff";
  vars.hq_table_border = dark ? "#303030" : "#c5c5c5";
  vars.hq_accent = dark ? "#45505e" : "#b6d7f2";
}

function applyConstraintsTreeThemeIcons(data, theme) {
  if (!data || typeof data !== "object") {
    return;
  }
  var normalized = normTheme(theme);
  data.host_theme = normalized;
  // 已加载的复选框随主题切换更新图标，不改变规则草稿。
  ["smdBlindIcon", "smdFullyIcon", "smdCenteredIcon"].forEach(function (key) {
    if (data[key]) data[key] = String(data[key]).replace(/icons\/(black|light)\//, "icons/" + (normalized === "dark" ? "black" : "light") + "/");
  });
  data.layerTreeExpandIcon =
    normalized === "dark" ? LAYER_TREE_DARK_EXPAND_ICON : LAYER_TREE_LIGHT_EXPAND_ICON;
  data.layerTreeCollapseIcon =
    normalized === "dark" ? LAYER_TREE_DARK_COLLAPSE_ICON : LAYER_TREE_LIGHT_COLLAPSE_ICON;
}

function refreshConstraintsTheme(session, themeHint) {
  var runtime = session.app.runtime, container = session.container;
  if (!container || container.closed || !container.data) {
    return;
  }
  var theme = normTheme(themeHint || currentHostTheme(runtime));
  if (theme === session.lastTheme) {
    return;
  }
  session.lastTheme = theme;
  applyConstraintsTreeThemeIcons(container.data, theme);
  if (container.stash) {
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
            locale: String(container.data.host_lang || "zh-CN"),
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
      console.log("[ConstraintsDemo] live theme process failed", String(eTheme && eTheme.message ? eTheme.message : eTheme));
    }
  }
  try {
    if (typeof container.recompileAndSwapInnerQmlForLayoutBinding === "function"
      && container.recompileAndSwapInnerQmlForLayoutBinding()) {
      return;
    }
  } catch (eSwap) {
    console.log("[ConstraintsDemo] live theme recompile failed", String(eSwap && eSwap.message ? eSwap.message : eSwap));
  }
  if (typeof container.pushStateToQml === "function") {
    container.pushStateToQml();
  }
}

/** @brief 对当前会话轮询主题；关窗时停止，不保留全局当前容器。
 * @param session 原工作区对话框会话，主题只更新其容器。
 */
function startThemePolling(session) {
  function poll() {
    if (session.closed) return;
    if (!session.container || session.container.closed) { disposeConstraints(session); return; }
    try { refreshConstraintsTheme(session); }
    catch (error) { console.log("[ConstraintsDemo] theme poll failed", String(error)); }
    session.timer = setTimeout(poll, 250);
  }
  session.timer = setTimeout(poll, 250);
}

function openColorPickDialog(runtime, currentColor) {
  var result = runtime && typeof runtime.chooseColor === "function"
    ? runtime.chooseColor({
        title: "Select Color",
        color: String(currentColor || "#ffffff"),
        showAlphaChannel: false,
      })
    : { ok: false, cancel: true, color: "" };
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

function notifyConstraintsError(runtime, message) {
  var text = "[ConstraintsDemo] " + String(message || "unknown error");
  console.log(text);
  if (runtime && typeof runtime.showMessage === "function") {
    runtime.showMessage("Constraints Demo", text, 3, 8000);
  }
}

function applyConstraints(values) {
  var v = values && typeof values === "object" ? values : {};
  console.log("[ConstraintsDemo] constraints confirmed: " + JSON.stringify(v));
}
