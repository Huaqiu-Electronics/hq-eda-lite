/* AreaFigure 的重铺页使用 Lite 右侧 HQML 命令宿主。 */
async function openCopperRepourPanel(runtime) {
  const session = window.__PCBVIEW__?.session;
  const english = runtime.hostLang() === "en-US";
  const label = (zh, en) => english ? en : zh;
  if (!session) throw new Error(label("请先打开可编辑的 PCB 工程", "Open an editable PCB project first."));
  const endpoint = "/api/pcb/copper/repour?" + new URLSearchParams({ session });
  async function request(options) {
    if (window.__PCBVIEW__?.session !== session) {
      throw new Error(label("工程已切换，请重新打开面板。", "The project changed. Reopen this panel."));
    }
    const response = await fetch(endpoint, options);
    const result = await response.json();
    if (!response.ok || !result.ok)
      throw new Error(result.error || label("重铺请求失败", "Repour request failed."));
    return result;
  }
  return runtime.openCommandPage("repour_options", {
    listZones: async () => (await request()).zones,
    selectedCopperIds: () => runtime.selectedCopperIds(),
    repour: (body) => request({
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  }, {
    title: label("重新铺铜", "Repour copper"),
    closeLabel: label("关闭", "Close"),
    targetLabel: label("重铺目标", "Target"),
    scopeSelected: label("已选", "Selected"),
    scopeAll: label("全部", "All"),
    selectCanvasLabel: label("使用画布选择", "Use canvas selection"),
    applyLabel: label("重新铺铜", "Repour"),
    copperTitle: label("铜皮选项", "Copper options"),
    minWidthLabel: label("最小宽度 (mm)", "Min. aperture (mm)"),
    minWidthPlaceholder: label("留空保留原值", "Keep existing"),
    invalidWidthLabel: label("请输入有效的最小宽度。", "Enter a valid minimum width."),
    loadingLabel: label("正在读取铜区…", "Loading copper zones…"),
    emptyLabel: label("当前工程没有可重铺铜区。", "No eligible copper zones in this project."),
    layerLabel: label("层", "Layer"),
    runningLabel: label("正在铺铜…", "Repouring…"),
    doneLabel: label("已重铺 {count} 个铜区。保存工程可写入板文件。",
      "Repoured {count} copper zones. Save the project to keep the result."),
  });
}

App({
  onAppInit() {
    const runtime = this.runtime;
    runtime.registerCommandCallback("builtin.area_figure.repour", () => openCopperRepourPanel(runtime),
      "Copper Repour", "Repour selected or all copper zones in the current Lite project");
  },
});
