import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { test } from "node:test";

test("repour page preserves existing options unless explicitly changed", async () => {
  let actions: any;
  const requests: unknown[] = [];
  vm.runInNewContext(fs.readFileSync("plugins/PCB/AreaFigure/pages/repour_options/repour_options.hqs", "utf8"),
    { Page(page: any) { actions = page.methods; } });
  const panel = { ...actions, data: { zones: [{ id: "21", checked: true }], scope: "selected",
    smoothMode: "keep", doneLabel: "{count}", invalidSmoothLabel: "invalid" },
    setData(update: object) { Object.assign(this.data, update); },
    hqa: { repour(body: unknown) { requests.push(JSON.parse(JSON.stringify(body))); return { completed: 1 }; } } };
  await panel.onApplyTap();
  panel.data.smoothMode = "fillet";
  panel.onSmoothRadiusChange({ detail: { value: "0.25" } });
  panel.onSharpRadiusChange({ detail: { value: "0" } });
  await panel.onApplyTap();
  panel.data.smoothRadiusText = "-1";
  await panel.onApplyTap();
  assert.equal(panel.data.statusHint, "invalid");
  assert.deepEqual(requests, [{ pourIds: ["21"] },
    { pourIds: ["21"], smooth_mode: "fillet", smooth_radius_mm: 0.25, sharp_radius_mm: 0 }]);
});

test("repour page validates minimum copper side and reports related zones", async () => {
  let actions: any;
  const requests: unknown[] = [];
  vm.runInNewContext(fs.readFileSync("plugins/PCB/AreaFigure/pages/repour_options/repour_options.hqs", "utf8"),
    { Page(page: any) { actions = page.methods; } });
  const panel = { ...actions, data: { zones: [{ id: "21", checked: true }], scope: "selected",
    smoothMode: "keep", doneLabel: "total {count}", relatedLabel: "related {count}", invalidSideLabel: "invalid" },
    setData(update: object) { Object.assign(this.data, update); },
    hqa: { repour(body: unknown) { requests.push(JSON.parse(JSON.stringify(body))); return { completed: 2, related: ["22"] }; } } };
  for (const value of [" ", "0", "0.75", "-1", "95", "abc"]) {
    panel.onMinCopperSideChange({ detail: { value } });
    await panel.onApplyTap();
    assert.equal(panel.data.statusHint, [" ", "0", "0.75"].includes(value) ? "total 2 related 1" : "invalid");
  }
  assert.deepEqual(requests, [{ pourIds: ["21"] }, { pourIds: ["21"], minCopperSideMm: 0 },
    { pourIds: ["21"], minCopperSideMm: 0.75 }]);
});

test("repour displays an indeterminate dialog until success or failure", async () => {
  const elements: any[] = [];
  let app: any, callback: any, methods: any, finish: (response: unknown) => void;
  const pending = new Promise(resolve => { finish = resolve; });
  const document = {
    createElement() {
      const children = new Map<string, any>();
      return { dataset: {}, setAttribute() {}, addEventListener() {}, focus() {}, innerHTML: "", className: "", removed: false,
        querySelector(selector: string) {
          if (!children.has(selector)) children.set(selector, { textContent: "", setAttribute() {} });
          return children.get(selector);
        },
        remove() { this.removed = true; },
      };
    },
    body: { appendChild(element: any) { elements.push(element); } },
  };
  const runtime = {
    hostLang: () => "zh-CN", hostTheme: () => "dark", selectedCopperIds: () => [],
    registerCommandCallback(_name: string, fn: unknown) { callback = fn; },
    openCommandPage(_id: string, hostMethods: unknown) { methods = hostMethods; },
  };
  const context = vm.createContext({ document, window: { __PCBVIEW__: { session: "session" } },
    URLSearchParams, App(value: unknown) { app = value; },
    requestAnimationFrame(fn: () => void) { setImmediate(fn); }, setTimeout, fetch: () => pending });
  vm.runInContext(fs.readFileSync("plugins/PCB/AreaFigure/main.js", "utf8"), context);
  app.onAppInit.call({ runtime }); await callback();
  const running = methods.repour({ scope: "all" });
  assert.equal(elements.length, 1);
  assert.equal(elements[0].removed, false);
  assert.match(elements[0].innerHTML, /role="progressbar"/);
  finish!({ ok: true, json: async () => ({ ok: true, completed: 1 }) });
  assert.equal((await running).completed, 1);
  assert.equal(elements[0].removed, true);

  context.fetch = async () => ({ ok: false, json: async () => ({ ok: false, error: "failed" }) });
  await assert.rejects(methods.repour({ scope: "all" }), /failed/);
  assert.equal(elements[1].removed, true);
});
