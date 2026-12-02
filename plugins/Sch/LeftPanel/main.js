/**
 * @file main.js
 * @brief 原理图左侧导航：文件 / 元件树 / 网络树 HQML dock。
 */
const CMD_LEFT_PANEL = "sch_left_panel";
const LEFT_PANEL_BUNDLE = "left_panel";

let gRuntime = null;
let gLeftPanelContainer = null;

function panelTitleForLang(runtime) {
  var lang = "";
  try {
    lang = String((runtime && runtime.getLanguage && runtime.getLanguage()) || "").toLowerCase();
  } catch (e) {
    lang = "";
  }
  if (lang.indexOf("zh") === 0) {
    return "原理图导航";
  }
  return "Sch Navigator";
}

function openLeftPanel(runtime) {
  if (!runtime || typeof runtime.showCommandPanel !== "function") {
    return;
  }
  if (gLeftPanelContainer && !gLeftPanelContainer.closed) {
    return;
  }
  var opts = {
    slot: "left",
    title: panelTitleForLang(runtime),
    page: LEFT_PANEL_BUNDLE
  };
  gLeftPanelContainer = runtime.showCommandPanel(CMD_LEFT_PANEL, opts);
}

App({
  onAppInit() {
    gRuntime = this.runtime;
    gRuntime.registerCommandCallback(
      CMD_LEFT_PANEL,
      function () {
        openLeftPanel(gRuntime);
      },
      panelTitleForLang(gRuntime),
      panelTitleForLang(gRuntime)
    );
  },
  onWndInit() {
    gRuntime = this.runtime;
  }
});
