/* 铺铜后端同步计算，使用无百分比的忙碌条表示正在执行。 */
function showCopperRepourProgress(label, theme) {
  const previousFocus = document.activeElement;
  const overlay = document.createElement("div");
  overlay.className = "copper-repour-progress";
  overlay.dataset.theme = theme;
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-label", label);
  overlay.setAttribute("tabindex", "-1");
  overlay.innerHTML = `<style>
    .copper-repour-progress { position:fixed; inset:0; z-index:2147483000; display:grid; place-items:center; background:rgba(0,0,0,.42); }
    .copper-repour-progress .repour-progress-card { width:min(340px,calc(100vw - 48px)); box-sizing:border-box; padding:24px; border:1px solid #48505f; border-radius:8px; background:#252b34; color:#f1f4f8; box-shadow:0 12px 38px #0007; font:14px system-ui,sans-serif; }
    .copper-repour-progress[data-theme="light"] .repour-progress-card { background:#fff; border-color:#d5dce5; color:#202a38; box-shadow:0 12px 38px #0003; }
    .copper-repour-progress .repour-progress-label { margin-bottom:16px; }
    .copper-repour-progress .repour-progress-track { height:5px; overflow:hidden; border-radius:4px; background:#4b5563; }
    .copper-repour-progress[data-theme="light"] .repour-progress-track { background:#dce4ed; }
    .copper-repour-progress .repour-progress-fill { width:38%; height:100%; border-radius:4px; background:#3b9cf5; animation:copper-repour-move 1.3s ease-in-out infinite; }
    @keyframes copper-repour-move { from { transform:translateX(-105%); } to { transform:translateX(270%); } }
    @media (prefers-reduced-motion:reduce) { .copper-repour-progress .repour-progress-fill { animation:none; width:100%; } }
  </style><div class="repour-progress-card"><div class="repour-progress-label"></div><div class="repour-progress-track" role="progressbar" aria-label=""></div></div>`;
  overlay.querySelector(".repour-progress-label").textContent = label;
  overlay.querySelector(".repour-progress-track").setAttribute("aria-label", label);
  overlay.addEventListener("keydown", event => {
    event.stopPropagation();
    if (event.key === "Tab" || event.key === "Escape") event.preventDefault();
  });
  document.body.appendChild(overlay);
  overlay.focus();
  return () => { overlay.remove(); if (previousFocus?.isConnected) previousFocus.focus(); };
}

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
    repour: async (body) => {
      const closeProgress = showCopperRepourProgress(label("正在重新铺铜…", "Repouring copper…"), runtime.hostTheme());
      try {
        // 让弹窗先绘制，再发送会长时间占用服务端的请求。
        await Promise.race([
          new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))),
          new Promise(resolve => setTimeout(resolve, 100)),
        ]);
        return await request({
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      } finally {
        closeProgress();
      }
    },
  }, {
    title: label("重新铺铜", "Repour copper"),
    closeLabel: label("关闭", "Close"),
    targetLabel: label("重铺目标", "Target"),
    scopeSelected: label("已选及关联区", "Selected + related"),
    scopeAll: label("全部", "All"),
    selectCanvasLabel: label("使用画布选择", "Use canvas selection"),
    applyLabel: label("重新铺铜", "Repour"),
    copperTitle: label("铜皮选项", "Copper options"),
    removeSmallLabel: label("删除过小铜皮 (mm)", "Suppress min. copper (mm)"),
    invalidSideLabel: label("请输入有效的最小铜皮边长（0–94.906265 mm）。", "Enter a minimum copper side from 0 to 94.906265 mm."),
    relatedLabel: label("其中 {count} 个关联铜区沿用原参数。", "{count} related zones kept their settings."),
    removeIslandLabel: label("删除孤铜", "Delete isolated copper"),
    fillTitle: label("填充", "Fill"),
    fillSolid: label("实心", "Solid"),
    fillCross: label("交叉", "Cross"),
    fillLine: label("线条", "Line"),
    line1WidthLabel: label("线 1 宽度 (mm)", "Line 1 width (mm)"),
    line2WidthLabel: label("线 2 宽度 (mm)", "Line 2 width (mm)"),
    spacingLabel: label("间距 (mm)", "Spacing (mm)"),
    angleLabel: label("角度 (°)", "Angle (°)"),
    borderWidthLabel: label("边框线 (mm)", "Outline (mm)"),
    thermalTitle: label("热焊盘设定", "Thermal settings"),
    thermalObject: label("对象", "Object"),
    thermalPattern: label("样式", "Pattern"),
    thermalConnects: label("分支数", "Connects"),
    thermalMin: label("最小", "Min"),
    thermalMax: label("最大", "Max"),
    thermalThrough: label("通孔引脚", "Through pin"),
    thermalSmd: label("表贴引脚", "SMD pin"),
    thermalVia: label("过孔", "Via"),
    diagonalLabel: label("对角", "Diagonal"),
    orthogonalLabel: label("正交", "Orthogonal"),
    thermalFixedWidth: label("固定分支宽度 (mm)", "Fixed thermal width (mm)"),
    thermalOversizeWidth: label("分支宽度增量 (mm)", "Thermal width oversize (mm)"),
    minWidthLabel: label("最小宽度 (mm)", "Min. aperture (mm)"),
    minWidthPlaceholder: label("留空保留原值", "Keep existing"),
    smoothLabel: label("边界预平滑", "Base smoothing"),
    keepLabel: label("沿用原值", "Keep existing"),
    noneLabel: label("关闭", "Off"),
    filletLabel: label("圆角", "Fillet"),
    chamferLabel: label("直线倒角", "Chamfer"),
    smoothRadiusLabel: label("半径或切距 (mm)", "Radius / cut (mm)"),
    sharpRadiusLabel: label("锐角半径 (mm)", "Sharp radius (mm)"),
    sharpPlaceholder: label("留空沿用，0 关闭", "Keep blank, 0 off"),
    invalidSmoothLabel: label("请输入正的平滑半径或切距。", "Enter a positive radius or cut distance."),
    invalidSharpLabel: label("锐角半径必须是有效的非负数。", "Enter a valid nonnegative sharp radius."),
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
