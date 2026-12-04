/* Lite 的单区实心重铺面板，通过工程会话调用 TypeScript 重铺服务。 */
async function openCopperRepourPanel(runtime) {
  const existing = document.getElementById("lite-copper-repour");
  if (existing) {
    existing.querySelector("select")?.focus();
    return;
  }
  const session = window.__PCBVIEW__?.session;
  const english = runtime.hostLang() === "en-US";
  const label = (zh, en) => english ? en : zh;
  if (!session) throw new Error(label("请先打开可编辑的 PCB 工程", "Open an editable PCB project first."));
  const endpoint = "/api/pcb/copper/repour?" + new URLSearchParams({ session });
  const request = async (options) => {
    const response = await fetch(endpoint, options);
    const result = await response.json();
    if (!response.ok || !result.ok)
      throw new Error(result.error || label("重铺请求失败", "Repour request failed."));
    return result;
  };

  const dialog = document.createElement("dialog");
  dialog.id = "lite-copper-repour";
  dialog.style.cssText = "width:min(420px,90vw);color:var(--hq-text);background:var(--hq-panel-bg);border:1px solid var(--hq-border);border-radius:8px;padding:20px";
  const form = document.createElement("form");
  form.style.cssText = "display:grid;gap:12px";
  const title = document.createElement("h2");
  title.textContent = label("重新铺铜", "Repour copper");
  title.style.margin = "0";
  dialog.setAttribute("aria-labelledby", "lite-copper-repour-title");
  title.id = "lite-copper-repour-title";
  const field = document.createElement("label");
  field.textContent = label("铜区（单区实心）", "Copper zone (single solid zone)");
  field.htmlFor = "lite-copper-repour-zone";
  const zonesSelect = document.createElement("select");
  zonesSelect.id = field.htmlFor;
  zonesSelect.disabled = true;
  const status = document.createElement("div");
  status.setAttribute("role", "status");
  status.textContent = label("正在读取铜区…", "Loading copper zones…");
  const buttons = document.createElement("div");
  buttons.style.cssText = "display:flex;justify-content:flex-end;gap:8px";
  const close = document.createElement("button");
  close.type = "button";
  close.textContent = label("关闭", "Close");
  close.onclick = () => dialog.close();
  const submit = document.createElement("button");
  submit.type = "submit";
  submit.textContent = label("重新铺铜", "Repour");
  submit.disabled = true;
  buttons.append(close, submit);
  form.append(title, field, zonesSelect, status, buttons);
  dialog.append(form);
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submit.disabled || !zonesSelect.value) return;
    if (window.__PCBVIEW__?.session !== session) {
      status.textContent = label("工程已切换，请重新打开面板。", "The project changed. Reopen this panel.");
      return;
    }
    submit.disabled = true;
    zonesSelect.disabled = true;
    status.textContent = label("正在铺铜…", "Repouring…");
    try {
      const result = await request({
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pourId: zonesSelect.value }),
      });
      status.textContent = label(
        `完成：${result.islands} 个铜岛，${result.holes} 个孔。保存工程可写入板文件。`,
        `Done: ${result.islands} islands and ${result.holes} holes. Save the project to keep the result.`);
    } catch (error) {
      status.textContent = String(error?.message || error);
    } finally {
      zonesSelect.disabled = false;
      submit.disabled = false;
    }
  });
  document.body.append(dialog);
  dialog.showModal();
  try {
    // 未生成 ACTUAL 的铜区仍可从工程铜区列表选择。
    const { zones } = await request();
    if (!dialog.open) return;
    if (window.__PCBVIEW__?.session !== session) {
      status.textContent = label("工程已切换，请重新打开面板。", "The project changed. Reopen this panel.");
      return;
    }
    for (const zone of zones) {
      const option = document.createElement("option");
      option.value = zone.id;
      option.textContent = `${zone.name || zone.id} · ${label("层", "Layer")} ${zone.layer}`;
      zonesSelect.append(option);
    }
    const available = zones.length > 0;
    zonesSelect.disabled = !available;
    submit.disabled = !available;
    status.textContent = available ? "" :
      label("当前工程没有可重铺的单铜区。", "No eligible single copper zone in this project.");
  } catch (error) {
    status.textContent = String(error?.message || error);
  }
}

App({
  onAppInit() {
    const runtime = this.runtime;
    runtime.registerCommandCallback("builtin.area_figure.repour", () => openCopperRepourPanel(runtime),
      "Copper Repour", "Repour a solid copper zone in the current Lite project");
  },
});
