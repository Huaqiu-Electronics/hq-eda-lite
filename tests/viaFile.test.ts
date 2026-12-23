import test from "node:test";
import assert from "node:assert/strict";
import { bindViaFiles } from "../pcbview/webview/webWorkspaceRequest.js";

function setup(viaRules: (payload: any) => any) {
  let action: (input: any) => void = () => {};
  const page: any = { hqa: { viaRules } };
  bindViaFiles(page, () => {
    const input: any = { type: "", accept: "", files: [], oncancel: null, onchange: null, click() { action(input); } };
    return input;
  });
  const choose = (run: (input: any) => void) =>
    new Promise<any>((resolve, reject) => {
      action = run;
      page.hq.chooseFile({ accept: ".psk", success: resolve, fail: (err: any) => reject(new Error(err?.error ?? String(err))) });
    });
  return { page, choose };
}

test("取消选择返回空列表", async () => {
  const { choose } = setup(async () => ({}));
  const canceled = await choose((input) => {
    assert.equal(input.type, "file");
    assert.equal(input.accept, ".psk");
    input.oncancel();
  });
  assert.deepEqual(canceled, { files: [] });
  assert.deepEqual(await choose((input) => input.onchange()), { files: [] });
});

test("超限文件被拒绝", async () => {
  const { choose } = setup(async () => ({}));
  await assert.rejects(choose(input => {
    input.files = [new File(["a".repeat(256001)], "oversize.psk")];
    input.onchange();
  }), /过大/);
  await assert.rejects(
    choose((input) => { input.files = [{ size: 1024001, text: async () => "big" }]; input.onchange(); }),
    /过大/,
  );
});

test("伪路径在解析和 Apply 时被拒绝", async () => {
  let calls = 0;
  const { page } = setup(async () => { calls++; return {}; });
  await assert.rejects(page.hqa.viaRules({ operation: "psk", path: "fake-psk" }), /重新选择/);
  await assert.rejects(page.hqa.viaRules({ operation: "apply", newPsk: [{ name: "VIA1", path: "fake-psk" }] }), /重新选择/);
  assert.equal(calls, 0);
});

test("Apply 失败可重试且成功后清理缓存", async () => {
  const seen: any[] = [];
  let failOnce = true;
  const { page, choose } = setup(async (payload) => {
    seen.push(payload);
    if (payload.operation === "psk") return { name: "VIA1" };
    if (failOnce) { failOnce = false; throw new Error("save failed"); }
    return { padstackNames: ["VIA1"] };
  });
  const { files } = await choose((input) => {
    input.files = [{ size: 4, text: async () => "PSK1" }];
    input.onchange();
  });
  const path = files[0].path;
  assert.deepEqual(await page.hqa.viaRules({ operation: "psk", path }), { name: "VIA1" });
  await assert.rejects(page.hqa.viaRules({ operation: "apply", newPsk: [{ name: "VIA1", path }] }), /save failed/);
  assert.deepEqual(await page.hqa.viaRules({ operation: "apply", newPsk: [{ name: "VIA1", path }] }), { padstackNames: ["VIA1"] });
  assert.equal(seen[0].text, "PSK1");
  assert.deepEqual(seen[1].newPsk, [{ name: "VIA1", text: "PSK1" }]);
  assert.deepEqual(seen[2].newPsk, [{ name: "VIA1", text: "PSK1" }]);
  await assert.rejects(page.hqa.viaRules({ operation: "psk", path }), /重新选择/);
  await assert.rejects(page.hqa.viaRules({ operation: "apply", newPsk: [{ name: "VIA1", path }] }), /重新选择/);
});


test("PSK 适配不会接管其他文件选择器", () => {
  let accept = "";
  const page = {
    hq: { chooseFile(options: { accept: string }) { accept = options.accept; } },
    hqa: { viaRules: async () => ({}) },
  };
  bindViaFiles(page, () => { throw new Error("unexpected PSK picker"); });
  page.hq.chooseFile({ accept: ".csv" });
  assert.equal(accept, ".csv");
});
