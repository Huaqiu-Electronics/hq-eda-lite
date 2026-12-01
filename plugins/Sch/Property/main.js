/**
 * @file main.js
 * @brief 原理图右侧属性面板 HQML dock。
 */
const CMD_PROPERTY = "sch_property";
const PROPERTY_BUNDLE = "property";

let gRuntime = null;
let gPropertyContainer = null;

function panelTitleForLang(runtime) {
  var lang = "";
  try {
    lang = String((runtime && runtime.getLanguage && runtime.getLanguage()) || "").toLowerCase();
  } catch (e) {
    lang = "";
  }
  if (lang.indexOf("zh") === 0) {
    return "属性";
  }
  return "Properties";
}

function openPropertyPanel(runtime) {
  if (!runtime || typeof runtime.showCommandPanel !== "function") {
    return;
  }
  if (gPropertyContainer && !gPropertyContainer.closed) {
    return;
  }
  var opts = {
    slot: "right",
    title: panelTitleForLang(runtime),
    page: PROPERTY_BUNDLE
  };
  gPropertyContainer = runtime.showCommandPanel(CMD_PROPERTY, opts);
}

App({
  onAppInit() {
    gRuntime = this.runtime;
    gRuntime.registerCommandCallback(
      CMD_PROPERTY,
      function () {
        openPropertyPanel(gRuntime);
      },
      panelTitleForLang(gRuntime),
      panelTitleForLang(gRuntime)
    );
  },
  onWndInit() {
    gRuntime = this.runtime;
  }
});
