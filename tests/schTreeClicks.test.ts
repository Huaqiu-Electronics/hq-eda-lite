import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

function panel() {
  const calls: string[] = [];
  const page = {
    data: { currentFileId: "page_0" },
    setData(patch: object) { Object.assign(this.data, patch); },
  } as any;
  const source = fs.readFileSync(path.join(__dirname, "../plugins/Sch/LeftPanel/pages/left_panel/left_panel.hqs"), "utf8");
  vm.runInNewContext(source, {
    Page({ methods }) { Object.assign(page, methods); },
    hqc: {
      selectPage({ index }) { calls.push("page:" + index); },
      selectObj({ index }) { calls.push("obj:" + index); },
      selectPin({ groupId, pinIndex }) { calls.push("pin:" + groupId + ":" + pinIndex); },
    },
  });
  return { page, calls };
}

test("sheet folder names never change the active page", () => {
  const { page, calls } = panel();
  page.onFileNodeClick({ detail: { key: "sch_page_2" } });
  page.onFileSelect({ detail: { key: "page_2_folder" } });
  assert.equal(page.data.currentFileId, "page_0");
  assert.deepEqual(calls, []);
  page.onFileSelect({ detail: { key: "page_2" } });
  assert.deepEqual(calls, ["page:2"]);
  assert.equal(page.data.currentFileId, "page_2");
});

test("numeric network names are not object ids, but pin and component leaves still select", () => {
  const { page, calls } = panel();
  for (const key of ["net_3V3", "net_123", "net_obj_3", "net_pin_1_2"]) {
    page.onNetNodeClick({ detail: { key } });
    page.onNetSelect({ detail: { key } });
  }
  assert.deepEqual(calls, []);
  page.onNetNodeClick({ detail: { key: "netpin_7_0" } });
  page.onComponentSelect({ detail: { key: "obj_3" } });
  assert.deepEqual(calls, ["pin:7:0", "obj:3"]);
});
