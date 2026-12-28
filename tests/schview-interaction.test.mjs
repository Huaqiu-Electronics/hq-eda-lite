import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registerHooks } from "node:module";

import {
  PIN_CONNECT_TOL,
  parseNonNegNumber,
  parseNonNegInt,
  normalizeGroupIds,
  clampPageIndex,
  groupBounds,
  pinBounds,
  groupTargetBounds,
  netBounds,
  focusBoundsInView,
  netIdentityForWire,
  buildPageNetIndex,
  resolveNetSelection,
  buildFileTreeOcc,
  buildFileTreeFlat,
  buildSchTrees,
  buildSelectionViewState,
} from "../schview/interaction.js";
import { saveSchView, readSchView } from "../schview/viewState.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

function makeSyntheticDoc() {
  return {
    fmt: "sch-dto-1",
    path: "/synthetic/Demo.HQSch",
    theme: "light",
    navTree: {
      kind: "sch",
      title: "ROOT",
      occPath: "/root",
      children: [
        { kind: "page", title: "PAGE1", pageIndex: 0 },
        {
          kind: "sch",
          title: "SUB",
          occPath: "/root/sub1",
          children: [{ kind: "page", title: "PAGE1", pageIndex: 1 }],
        },
        {
          kind: "sch",
          title: "SUB",
          occPath: "/root/sub2",
          children: [{ kind: "page", title: "PAGE1", pageIndex: 2 }],
        },
      ],
    },
    pages: [
      {
        title: "ROOT/PAGE1",
        navTitle: "ROOT/PAGE1",
        occPath: "/root/p1",
        box: { x: 0, y: 0, w: 1200, h: 800 },
        prims: [
          // R1 (group 1)
          { kind: "rect", groupId: 1, pts: [{ x: 100, y: 100 }, { x: 160, y: 140 }], color: "#111111", width: 1.5 },
          // R2 (group 2)
          { kind: "rect", groupId: 2, pts: [{ x: 900, y: 600 }, { x: 960, y: 640 }], color: "#111111", width: 1.5 },
          // U1 duplicate refdes (group 3 and 4)
          { kind: "rect", groupId: 3, pts: [{ x: 300, y: 200 }, { x: 360, y: 280 }], color: "#111111", width: 1.5 },
          { kind: "rect", groupId: 4, pts: [{ x: 600, y: 200 }, { x: 660, y: 280 }], color: "#111111", width: 1.5 },
          // Wire +3V3 segments (group 10 and 11)
          { kind: "line", role: "wire", groupId: 10, pts: [{ x: 160, y: 120 }, { x: 500, y: 120 }], color: "#008800", width: 1.5 },
          { kind: "line", role: "wire", groupId: 11, pts: [{ x: 500, y: 120 }, { x: 900, y: 620 }], color: "#008800", width: 1.5 },
          // Wire GND (group 12)
          { kind: "line", role: "wire", groupId: 12, pts: [{ x: 100, y: 120 }, { x: 100, y: 500 }], color: "#008800", width: 1.5 },
          // Junction marker (no group)
          { kind: "dot", role: "junction", pts: [{ x: 500, y: 120 }], color: "#008800" },
          // Unnamed wire (group 13) and literal net named "N13" (group 14)
          { kind: "line", role: "wire", groupId: 13, pts: [{ x: 200, y: 700 }, { x: 300, y: 700 }], color: "#008800", width: 1.5 },
          { kind: "line", role: "wire", groupId: 14, pts: [{ x: 400, y: 700 }, { x: 500, y: 700 }], color: "#008800", width: 1.5 },
          // Prototype-name net "constructor" (group 15)
          { kind: "line", role: "wire", groupId: 15, pts: [{ x: 600, y: 700 }, { x: 700, y: 700 }], color: "#008800", width: 1.5 },
          // Numeric-looking net "3V3" (group 16) — must NEVER select group 3!
          { kind: "line", role: "wire", groupId: 16, pts: [{ x: 800, y: 700 }, { x: 900, y: 700 }], color: "#008800", width: 1.5 },
        ],
        groups: [
          {
            id: 1,
            kind: "symbol",
            title: "R1",
            value: "10k",
            detail: "R0402",
            pins: [
              { number: 0, name: "A", type: "Passive", x: 100, y: 120, x0: 110, y0: 120 },
              { number: "2", name: "B", type: "Passive", x: 160, y: 120, x0: 150, y0: 120 },
            ],
          },
          {
            id: 2,
            kind: "symbol",
            title: "R2",
            value: "4.7k",
            detail: "R0402",
            pins: [
              { number: "1", name: "A", type: "Passive", x: 900, y: 620, x0: 910, y0: 620 },
              { number: "2", name: "B", type: "Passive", x: 960, y: 620, x0: 950, y0: 620 },
            ],
          },
          // Two same-name symbols U1 touching +3V3 along segment / endpoint
          {
            id: 3,
            kind: "symbol",
            title: "U1",
            value: "IC",
            pins: [{ number: "1", name: "VDD", type: "Power", x: 330, y: 120, x0: 330, y0: 200 }],
          },
          {
            id: 4,
            kind: "symbol",
            title: "U1",
            value: "IC",
            pins: [{ number: "1", name: "VDD", type: "Power", x: 500, y: 120, x0: 500, y0: 200 }],
          },
          { id: 10, kind: "wire", title: "+3V3", connPts: [{ x: 160, y: 120 }, { x: 500, y: 120 }] },
          { id: 11, kind: "wire", title: "+3V3", connPts: [{ x: 500, y: 120 }, { x: 900, y: 620 }] },
          { id: 12, kind: "wire", title: "GND", connPts: [{ x: 100, y: 120 }, { x: 100, y: 500 }] },
          { id: 13, kind: "wire", title: "", connPts: [{ x: 200, y: 700 }, { x: 300, y: 700 }] },
          { id: 14, kind: "wire", title: "N13", connPts: [{ x: 400, y: 700 }, { x: 500, y: 700 }] },
          { id: 15, kind: "wire", title: "constructor", connPts: [{ x: 600, y: 700 }, { x: 700, y: 700 }] },
          { id: 16, kind: "wire", title: "3V3", connPts: [{ x: 800, y: 700 }, { x: 900, y: 700 }] },
        ],
      },
      {
        title: "SUB/PAGE1",
        navTitle: "SUB1/PAGE1",
        occPath: "/root/sub1/p1",
        baseKey: "SUB/PAGE1",
        box: { x: 0, y: 0, w: 800, h: 600 },
        prims: [
          { kind: "rect", groupId: 101, pts: [{ x: 50, y: 50 }, { x: 120, y: 100 }], color: "#111111", width: 1.5 },
          { kind: "line", role: "wire", groupId: 201, pts: [{ x: 120, y: 75 }, { x: 400, y: 75 }], color: "#008800", width: 1.5 },
        ],
        groups: [
          {
            id: 101,
            kind: "symbol",
            title: "C1",
            value: "1uF",
            pins: [{ number: "1", name: "P", type: "Passive", x: 120, y: 75 }],
          },
          // Cross-page same-name net GND with different wire groupId
          { id: 201, kind: "wire", title: "GND", connPts: [{ x: 120, y: 75 }, { x: 400, y: 75 }] },
        ],
      },
      {
        title: "SUB/PAGE1",
        navTitle: "SUB2/PAGE1",
        occPath: "/root/sub2/p1",
        baseKey: "SUB/PAGE1",
        box: { x: 0, y: 0, w: 800, h: 600 },
        prims: [
          { kind: "rect", groupId: 301, pts: [{ x: 100, y: 100 }, { x: 160, y: 160 }], color: "#111111", width: 1.5 },
        ],
        groups: [
          {
            id: 301,
            kind: "symbol",
            title: "C2",
            value: "10uF",
            pins: [],
          },
        ],
      },
    ],
  };
}

function loadHqsPage(relPath, hqc) {
  const src = fs.readFileSync(path.join(ROOT, relPath), "utf8");
  let pageDef = null;
  const sandbox = {
    hqc,
    Page(def) {
      pageDef = def;
    },
    console,
    Object,
    Array,
    Number,
    String,
    Boolean,
    Math,
    isFinite,
  };
  vm.runInNewContext(src, sandbox, { filename: relPath });
  assert.ok(pageDef && pageDef.methods, `Page definition loaded from ${relPath}`);
  const instance = {
    data: {},
    setData(patch) {
      Object.assign(this.data, patch);
    },
  };
  for (const [k, fn] of Object.entries(pageDef.methods)) {
    instance[k] = fn.bind(instance);
  }
  return instance;
}

// ---------- 1. Pure helpers & boundaries ----------

test("strict parsing rejects null, empty, whitespace, boolean, negative, non-finite", () => {
  for (const bad of [null, undefined, "", "   ", false, true, NaN, Infinity, -1, "abc"]) {
    assert.equal(parseNonNegNumber(bad), null, `parseNonNegNumber(${String(bad)})`);
    assert.equal(parseNonNegInt(bad), null, `parseNonNegInt(${String(bad)})`);
  }
  assert.equal(parseNonNegNumber(0), 0);
  assert.equal(parseNonNegNumber("0"), 0);
  assert.equal(parseNonNegNumber("12.5"), 12.5);
  assert.equal(parseNonNegInt("12"), 12);
  assert.equal(parseNonNegInt(12.5), null);
  assert.deepEqual(normalizeGroupIds([null, "", 2, "2", false, 5, -3, 2, 0]), [2, 5, 0]);
  assert.equal(clampPageIndex([], 3), 0);
  assert.equal(clampPageIndex([{}, {}], 99), 1);
  assert.equal(clampPageIndex([{}, {}], -5), 0);
  assert.equal(clampPageIndex([{}, {}], ""), 0);
});

test("bounds handle NaN points, missing prims fallback, pin connPts fallback, and net union", () => {
  const page = {
    prims: [
      { kind: "rect", groupId: 1, pts: [{ x: NaN, y: 10 }, { x: 20, y: 30 }, { x: 50, y: 70 }] },
      { kind: "dot", role: "junction", groupId: 1, pts: [{ x: 999, y: 999 }] },
    ],
    groups: [
      { id: 1, kind: "symbol", pins: [] },
      { id: 2, kind: "symbol", pins: [{ number: "1" }, { number: "2", x: 100, y: 200, x0: 80, y0: 200 }], connPts: [{ x: 10, y: 20 }] },
      { id: 3, kind: "wire", title: "SIG", connPts: [{ x: 300, y: 400 }, { x: 500, y: 400 }] },
    ],
  };
  assert.deepEqual(groupBounds(page, 1), { x: 20, y: 30, w: 30, h: 40 });
  assert.equal(groupBounds(page, null), null);
  assert.equal(groupBounds(page, 999), null);

  assert.deepEqual(pinBounds(page.groups[1], 0), { x: 10, y: 20, w: 0, h: 0 });
  assert.deepEqual(pinBounds(page.groups[1], 1), { x: 80, y: 200, w: 20, h: 0 });
  assert.equal(pinBounds(page.groups[1], 5), null);
  assert.equal(pinBounds(page.groups[1], ""), null);

  assert.deepEqual(groupTargetBounds(page, page.groups[1]), { x: 10, y: 20, w: 90, h: 180 });
  assert.deepEqual(netBounds(page, [3], [{ groupId: 2, pinIndex: 1 }]), { x: 80, y: 200, w: 420, h: 200 });
  assert.equal(netBounds(null, [3], []), null);
});

test("focusBoundsInView brings panned-off, zoomed-in, zoomed-out, and point targets into view", () => {
  const box = { x: 100, y: 100, w: 40, h: 20 };

  // Panned completely off-screen -> re-centers keeping scale
  const panned = focusBoundsInView({ x: -500, y: -400, scale: 1 }, box, 800, 600);
  assert.equal(panned.changed, true);
  assert.equal(panned.camera.scale, 1);
  assert.equal(panned.camera.x + 120 * panned.camera.scale, 400);
  assert.equal(panned.camera.y + 110 * panned.camera.scale, 300);

  // Zoomed way in so box exceeds viewport -> zooms out to fit with margin & centers
  const zoomedIn = focusBoundsInView({ x: 0, y: 0, scale: 25 }, box, 800, 600);
  assert.equal(zoomedIn.changed, true);
  assert.ok(zoomedIn.camera.scale < 25);
  const sw = box.w * zoomedIn.camera.scale;
  const sh = box.h * zoomedIn.camera.scale;
  assert.ok(sw <= 800 && sh <= 600);
  assert.equal(Math.round(zoomedIn.camera.x + 120 * zoomedIn.camera.scale), 400);

  // Zoomed way out so box is tiny (2px wide) -> zooms in & centers
  const zoomedOut = focusBoundsInView({ x: 300, y: 200, scale: 0.05 }, box, 800, 600);
  assert.equal(zoomedOut.changed, true);
  assert.ok(zoomedOut.camera.scale > 0.5);
  assert.equal(Math.round(zoomedOut.camera.x + 120 * zoomedOut.camera.scale), 400);

  // Already comfortably in view -> unchanged
  const steady = focusBoundsInView({ x: 280, y: 190, scale: 1 }, box, 800, 600);
  assert.equal(steady.changed, false);

  // Point target zoomed way out respects minScale
  const pt = { x: 500, y: 300, w: 0, h: 0 };
  const focusedPt = focusBoundsInView({ x: 0, y: 0, scale: 0.05 }, pt, 800, 600, { minScale: 0.8 });
  assert.equal(focusedPt.changed, true);
  assert.equal(focusedPt.camera.scale, 0.8);
  assert.equal(Math.round(focusedPt.camera.x + 500 * 0.8), 400);

  // Invalid bounds / zero viewport -> safe no-op
  assert.equal(focusBoundsInView({ x: 0, y: 0, scale: 1 }, null, 800, 600).changed, false);
  assert.equal(focusBoundsInView({ x: 0, y: 0, scale: 1 }, box, 0, 600).changed, false);
  assert.equal(focusBoundsInView({ x: NaN, y: 0, scale: -1 }, { x: 1000, y: 1000, w: 10, h: 10 }, 800, 600).changed, true);
});

test("buildSchTrees handles empty doc, occurrence duplicates, same-name symbols, pin 0, special net names, T-junctions", () => {
  // Empty / null doc
  const empty = buildSchTrees(null, 5);
  assert.deepEqual(empty.componentTree, []);
  assert.deepEqual(empty.netTree, []);
  assert.equal(empty.pageNo, "0");
  assert.equal(empty.pageCount, "0");
  assert.equal(empty.currentFileId, "");

  // Flat doc produces complete pageIndexById
  const flat = buildFileTreeFlat("Flat.HQSch", [{ title: "S1/P1" }, { title: "P2" }]);
  assert.equal(flat.pageIndexById.page_0, 0);
  assert.equal(flat.pageIndexById.page_1, 1);

  // Occ doc with repeated SUB occurrence keeps unique container & leaf IDs
  const doc = makeSyntheticDoc();
  const occ = buildFileTreeOcc("Demo.HQSch", doc);
  const subIds = occ.fileTree[0].children[0].children[0].children.slice(1).map((n) => n.id);
  assert.equal(new Set(subIds).size, subIds.length);
  assert.equal(occ.pageIndexById.page_0, 0);
  assert.equal(occ.pageIndexById.page_1, 1);
  assert.equal(occ.pageIndexById.page_2, 2);

  // Full tree build on page 0
  const trees = buildSchTrees(doc, 0);
  assert.equal(trees.pageNo, "1");
  assert.equal(trees.pageCount, "3");
  assert.equal(trees.currentFileId, "page_0");
  // Pin number 0 is preserved as "0"
  const r1Node = trees.componentTree[0].children.find((n) => n.id === "obj_1");
  assert.equal(r1Node.children[0].title, "R1.0");

  // Multi-wire net +3V3 merges groups 10 and 11 and attaches R1.2, R2.1, and BOTH same-name U1.1 pins (T-junction + endpoint)!
  const v33Ident = netIdentityForWire(doc.pages[0].groups.find((g) => g.id === 10));
  const v33Row = trees.netIndexById[v33Ident.nodeId];
  assert.ok(v33Row);
  assert.deepEqual(v33Row.groupIds, [10, 11]);
  assert.equal(v33Row.pinRefs.filter((p) => p.title === "U1.1").length, 2);
  assert.ok(v33Row.pinRefs.some((p) => p.title === "R1.2"));
  assert.ok(v33Row.pinRefs.some((p) => p.title === "R2.1"));
  // Unique node IDs across netpin children
  const netPinIds = trees.netTree[0].children
    .find((n) => n.id === v33Ident.nodeId)
    .children.map((c) => c.id);
  assert.equal(new Set(netPinIds).size, netPinIds.length);

  // Unnamed wire id=13 and literal net "N13" do NOT collide
  assert.ok(trees.netIndexById.net_u_13);
  assert.ok(trees.netIndexById.net_n_N13);
  assert.notEqual(trees.netIndexById.net_u_13.id, trees.netIndexById.net_n_N13.id);
  // Resolving by name "N13" prefers the literal named net
  const resolvedN13 = resolveNetSelection(doc.pages[0], { netName: "N13" });
  assert.equal(resolvedN13.id, "net_n_N13");

  // Prototype-key net "constructor" works safely
  assert.ok(trees.netIndexById.net_n_constructor);
  assert.deepEqual(trees.netIndexById.net_n_constructor.groupIds, [15]);

  // Cross-page GND isolation: page 0 has group 12, page 1 has group 201
  const p0Gnd = resolveNetSelection(doc.pages[0], { netName: "GND" });
  const p1Gnd = resolveNetSelection(doc.pages[1], { netName: "GND" });
  assert.deepEqual(p0Gnd.groupIds, [12]);
  assert.deepEqual(p1Gnd.groupIds, [201]);
  assert.equal(resolveNetSelection(doc.pages[1], { groupIds: [12] }), null);
  assert.equal(resolveNetSelection(doc.pages[2], { netName: "GND" }), null);

  // Selection view state for net vs symbol vs pin vs wire vs clear
  const netIdx = buildPageNetIndex(doc.pages[0], PIN_CONNECT_TOL);
  const v33Net = netIdx.byId.get(v33Ident.nodeId);
  const stNetEn = buildSelectionViewState(doc.pages[0], { net: v33Net }, "en", netIdx);
  assert.equal(stNetEn.leftPatch.currentComponentId, "");
  assert.equal(stNetEn.leftPatch.currentNetId, v33Ident.nodeId);
  assert.equal(stNetEn.rightPatch.hasSelection, true);
  assert.equal(stNetEn.rightPatch.compPropRows[0].key, "Name");
  assert.equal(stNetEn.rightPatch.compPinRows.length, v33Net.pinRefs.length);

  const stWire = buildSelectionViewState(doc.pages[0], { group: doc.pages[0].groups[4] }, "zh", netIdx);
  assert.equal(stWire.leftPatch.currentComponentId, "");
  assert.equal(stWire.leftPatch.currentNetId, v33Ident.nodeId);
  assert.equal(stWire.rightPatch.showCompPins, false);

  const stClear = buildSelectionViewState(doc.pages[0], null, "zh", netIdx);
  assert.equal(stClear.rightPatch.hasSelection, false);
  assert.equal(stClear.rightPatch.noSelection, true);
  assert.deepEqual(stClear.rightPatch.compPropRows, []);
  assert.deepEqual(stClear.rightPatch.compPinRows, []);
  assert.equal(stClear.leftPatch.currentComponentId, "");
  assert.equal(stClear.leftPatch.currentNetId, "");
});

test("dirty markers follow the document and page, never the property name", () => {
  const doc = { path: "Demo.HQSch", dirty: true, pages: [
    { title: "S/A", groups: [] }, { title: "S/B", groups: [], dirty: true },
  ] };
  for (const navTree of [null, { kind: "sch", title: "S", children: [
    { kind: "page", title: "A", pageIndex: 0 }, { kind: "page", title: "B", pageIndex: 1 },
  ] }]) {
    const trees = buildSchTrees({ ...doc, navTree }, 1);
    const file = trees.fileTree[0].children[0];
    assert.equal(file.title, "Demo.HQSch*");
    assert.deepEqual(file.children[0].children.map(p => p.title), ["A", "B*"]);
    assert.equal(trees.pageName, "B");
  }
});

test("viewState persists camera per occurrence even when titles match", () => {
  const store = new Map();
  const storage = {
    setItem(k, v) { store.set(k, v); },
    getItem(k) { return store.has(k) ? store.get(k) : null; },
  };
  const doc = makeSyntheticDoc();
  saveSchView(storage, "k1", doc.pages, 2, { x: 250, y: 180, scale: 2.5 }, 800, 600);
  const restored = readSchView(storage, "k1", doc.pages, 1000, 800);
  assert.equal(restored.index, 2);
  assert.equal(restored.camera.scale, 2.5);
  assert.equal(restored.camera.x, 350);
  assert.equal(restored.camera.y, 280);
});

// ---------- 2. Direct tests of real .hqs scripts ----------

test("left_panel.hqs routes file/component/pin/net clicks safely without net regex mis-selection", () => {
  const calls = [];
  const hqc = {
    selectPage: (a) => calls.push(["page", a]),
    selectObj: (a) => calls.push(["obj", a]),
    selectPin: (a) => calls.push(["pin", a]),
    selectNet: (a) => calls.push(["net", a]),
    refreshTrees: () => calls.push(["refresh"]),
  };
  const page = loadHqsPage("plugins/Sch/LeftPanel/pages/left_panel/left_panel.hqs", hqc);
  const doc = makeSyntheticDoc();
  page.setData(buildSchTrees(doc, 0));

  // Folder nodes containing "page_2" or root nodes must NOT trigger page switch or clobber currentFileId
  page.onFileNodeClick({ detail: { key: "sch_page_2" } });
  page.onFileNodeClick({ detail: { key: "design_resources" } });
  assert.equal(calls.length, 0);
  assert.equal(page.data.currentFileId, "page_0");

  // Valid page switch (including node.id event format)
  page.onFileNodeClick({ detail: { node: { id: "page_1" } } });
  assert.deepEqual(JSON.parse(JSON.stringify(calls.pop())), ["page", { index: 1 }]);
  assert.equal(page.data.currentFileId, "page_1");

  // Prototype property key "toString" in pageIndexById must NOT trigger page switch
  page.onFileSelect({ detail: { key: "toString" } });
  assert.equal(calls.length, 0);

  // Component root node ignored
  page.onComponentNodeClick({ detail: { key: "comp_root" } });
  assert.equal(calls.length, 0);

  // Component & repeat-click re-locate
  page.onComponentSelect({ detail: { key: "obj_1" } });
  page.onComponentNodeClick({ detail: { key: "obj_1" } });
  assert.equal(calls.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), ["obj", { index: 1 }]);
  assert.deepEqual(JSON.parse(JSON.stringify(calls[1])), ["obj", { index: 1 }]);
  assert.equal(page.data.currentComponentId, "obj_1");
  assert.equal(page.data.currentNetId, "");
  calls.length = 0;

  // Component pin
  page.onComponentNodeClick({ detail: { key: "pin_1_0" } });
  assert.deepEqual(JSON.parse(JSON.stringify(calls.pop())), ["pin", { groupId: 1, pinIndex: 0 }]);

  // Net "3V3" routes to selectNet, NEVER selectObj(3)!
  page.onNetNodeClick({ detail: { key: "net_n_3V3" } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "net");
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0][1].groupIds)), [16]);
  assert.equal(page.data.currentNetId, "net_n_3V3");
  assert.equal(page.data.currentComponentId, "");
  calls.length = 0;

  // Unindexed legacy/special net keys like net_3V3 or net_N032881 or net_root must NOT fall back to selectObj
  for (const k of ["net_3V3", "net_N032881", "net_123", "net_root", "", "constructor"]) {
    page.onNetNodeClick({ detail: { key: k } });
    page.onComponentNodeClick({ detail: { key: k } });
  }
  assert.equal(calls.length, 0);

  // Net pin routes to selectPin with exact netNodeId
  const v33Net = page.data.netIndexById["net_n_%2B3V3"];
  const r2Pin = v33Net.pinRefs.find((p) => p.title === "R2.1");
  page.onNetNodeClick({ detail: { key: r2Pin.id } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "pin");
  assert.equal(calls[0][1].groupId, 2);
  assert.equal(calls[0][1].pinIndex, 0);
  assert.equal(calls[0][1].netNodeId, r2Pin.id);
});

test("property.hqs onSelectPin guards empty/invalid values and supports net pin rows with per-row groupId", () => {
  const calls = [];
  const hqc = {
    selectPin: (a) => calls.push(a),
  };
  const page = loadHqsPage("plugins/Sch/Property/pages/property/property.hqs", hqc);
  page.setData({
    selectedGroupId: -1,
    compPinRows: [
      { index: 0, groupId: 1, pinIndex: 1, number: "R1.2", name: "B", type: "Passive", selected: false },
      { index: 1, groupId: 2, pinIndex: 0, number: "R2.1", name: "A", type: "Passive", selected: false },
    ],
  });

  // Invalid indices ignored
  for (const bad of [undefined, null, "", "   ", -1, 1.5, 99]) {
    page.onSelectPin({ currentTarget: { dataset: { index: bad } } });
  }
  assert.equal(calls.length, 0);

  // Valid click on net pin row resolves row.groupId=2, row.pinIndex=0 despite selectedGroupId=-1
  page.onSelectPin({ currentTarget: { dataset: { index: "1" } } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].groupId, 2);
  assert.equal(calls[0].pinIndex, 0);
  assert.equal(page.data.compPinRows[0].selected, false);
  assert.equal(page.data.compPinRows[1].selected, true);

  // Row without groupId and invalid selectedGroupId=-1 is ignored
  calls.length = 0;
  page.setData({
    selectedGroupId: -1,
    compPinRows: [{ index: 0, number: "1", selected: false }],
  });
  page.onSelectPin({ currentTarget: { dataset: { index: 0 } } });
  assert.equal(calls.length, 0);
});

// ---------- 3. End-to-end synthetic app.js + panels.js + drawingContext.js ----------

test("end-to-end schview locate, net highlight, canvas pick/box, page switch DSH clear, theme & lang", async () => {
  const doc = makeSyntheticDoc();
  const mountedPanels = {};
  const dshSnapshots = [];
  const storageMap = new Map();
  const localPref = new Map();
  const listeners = new Map();

  // Register lightweight hook strictly to stub host-only /webview/webHqml.js in memory
  const stubUrl = "data:text/javascript," + encodeURIComponent(
    `export async function openPluginPanel(base, bundle, mount, hqc, _unused, _loader, opts) {
      return globalThis.__SCH_TEST_OPEN_PANEL__(bundle, hqc, opts);
    }`
  );
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith("/webview/webHqml.js")) {
        return { url: stubUrl, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });

  function makeEl(id, tag = "div") {
    const elListeners = new Map();
    const attrs = new Map();
    return {
      id,
      tagName: tag.toUpperCase(),
      value: "",
      textContent: "",
      innerHTML: "",
      title: "",
      clientWidth: 800,
      clientHeight: 600,
      style: { setProperty() {} },
      dataset: {},
      classList: { add() {}, remove() {} },
      setAttribute(k, v) { attrs.set(k, v); },
      getAttribute(k) { return attrs.get(k) || null; },
      appendChild() {},
      addEventListener(type, fn) {
        if (!elListeners.has(type)) elListeners.set(type, []);
        elListeners.get(type).push(fn);
      },
      dispatch(type, ev = {}) {
        for (const fn of elListeners.get(type) || []) fn(ev);
      },
      getBoundingClientRect() { return { left: 0, top: 0, width: 800, height: 600 }; },
      setPointerCapture() {},
      releasePointerCapture() {},
    };
  }

  const canvasOps = [];
  const ctx2d = {
    setTransform() {},
    clearRect() { canvasOps.length = 0; },
    fillRect(...args) { canvasOps.push(["fillRect", ctx2d.fillStyle, ...args]); },
    strokeRect(...args) { canvasOps.push(["strokeRect", ctx2d.strokeStyle, ...args]); },
    beginPath() { canvasOps.push(["beginPath"]); },
    moveTo(...args) { canvasOps.push(["moveTo", ...args]); },
    lineTo(...args) { canvasOps.push(["lineTo", ...args]); },
    closePath() {},
    stroke() { canvasOps.push(["stroke", ctx2d.strokeStyle, ctx2d.lineWidth]); },
    fill() { canvasOps.push(["fill", ctx2d.fillStyle]); },
    arc(...args) { canvasOps.push(["arc", ...args]); },
    ellipse() {},
    fillText() {},
    rect() {},
    clip() {},
    save() {},
    restore() {},
    translate() {},
    rotate() {},
    setLineDash() {},
    strokeStyle: "#000",
    fillStyle: "#000",
    lineWidth: 1,
    lineCap: "butt",
    lineJoin: "miter",
    font: "",
    textAlign: "left",
    textBaseline: "alphabetic",
  };

  const els = {
    board: makeEl("board", "canvas"),
    title: makeEl("title"),
    hud: makeEl("hud"),
    status: makeEl("status"),
    pageSel: makeEl("pageSel", "select"),
    btnTheme: makeEl("btnTheme", "button"),
    btnLang: makeEl("btnLang", "button"),
    btnFit: makeEl("btnFit", "button"),
    btnReload: makeEl("btnReload", "button"),
    "sch-left-panel": makeEl("sch-left-panel"),
    "sch-right-panel": makeEl("sch-right-panel"),
  };
  els.board.getContext = () => ctx2d;

  const docRoot = {
    lang: "zh-CN",
    style: { setProperty() {} },
    setAttribute() {},
  };
  const stageEl = makeEl("stage");

  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    location: globalThis.location,
    history: globalThis.history,
    localStorage: globalThis.localStorage,
    __SCH_TEST_OPEN_PANEL__: globalThis.__SCH_TEST_OPEN_PANEL__,
  };

  const win = {
    parent: {}, // pretend embedded in DSH iframe
    devicePixelRatio: 1,
    __SCHVIEW__: { sceneDoc: doc, offlineEmbedded: false, theme: "light", lang: "zh" },
    sessionStorage: {
      setItem(k, v) { storageMap.set(k, v); },
      getItem(k) { return storageMap.has(k) ? storageMap.get(k) : null; },
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
  };
  win.document = {
    referrer: "http://127.0.0.1:12345/",
    documentElement: docRoot,
    body: { style: {} },
    head: { appendChild() {} },
    getElementById: (id) => els[id] || null,
    querySelector: (sel) => (sel === ".stage" ? stageEl : null),
    querySelectorAll: () => [],
    createElement: (tag) => makeEl("", tag),
  };

  globalThis.__SCH_TEST_OPEN_PANEL__ = (bundle, hqc, opts) => {
    const hqsRel =
      bundle === "left_panel"
        ? "plugins/Sch/LeftPanel/pages/left_panel/left_panel.hqs"
        : "plugins/Sch/Property/pages/property/property.hqs";
    const inst = loadHqsPage(hqsRel, hqc);
    inst.setData(opts.initialData || {});
    mountedPanels[bundle] = inst;
    return {
      setData(patch) {
        inst.setData(patch);
      },
    };
  };

  globalThis.window = win;
  globalThis.document = win.document;
  globalThis.location = { search: "?session=test-sess&viewKey=test-key&theme=light&lang=zh", href: "http://127.0.0.1/schview/?session=test-sess&viewKey=test-key&theme=light&lang=zh" };
  globalThis.history = { replaceState() {} };
  globalThis.localStorage = {
    getItem: (k) => (localPref.has(k) ? localPref.get(k) : null),
    setItem: (k, v) => localPref.set(k, v),
  };

  try {
    // Load real pcbview/drawingContext.js
    const dcSrc = fs.readFileSync(path.join(ROOT, "pcbview/drawingContext.js"), "utf8");
    vm.runInThisContext(dcSrc, { filename: "pcbview/drawingContext.js" });

    // Import real schview/app.js
    const appUrl = pathToFileURL(path.join(ROOT, "schview/app.js")).href;
    await import(appUrl);
    await new Promise((r) => setTimeout(r, 30));

    // Attach DSH MessageChannel port
    const mc = new MessageChannel();
    mc.port1.onmessage = (ev) => dshSnapshots.push(ev.data);
    for (const fn of listeners.get("message") || []) {
      fn({ source: win.parent, origin: "http://127.0.0.1:12345", data: "hqpcb:drawing-v1", ports: [mc.port2] });
    }
    await new Promise((r) => setTimeout(r, 15));

    const left = mountedPanels.left_panel;
    const right = mountedPanels.property;
    assert.ok(left && right, "both left and property panels mounted");

    // 1. Pan & zoom way in on top-left corner so R2 (900..960, 600..640) is completely off-screen
    els.board.dispatch("pointerdown", { button: 1, clientX: 400, clientY: 300, pointerId: 1, preventDefault() {} });
    els.board.dispatch("pointermove", { clientX: 1200, clientY: 900, pointerId: 1 });
    els.board.dispatch("pointerup", { button: 1, clientX: 1200, clientY: 900, pointerId: 1 });
    for (let i = 0; i < 12; i++) {
      els.board.dispatch("wheel", { clientX: 400, clientY: 300, deltaY: -100, preventDefault() {} });
    }
    const camBeforeLocate = readSchView(win.sessionStorage, "test-key", doc.pages, 800, 600).camera;

    // Click R2 in left component tree -> must select AND move camera back into view!
    left.onComponentNodeClick({ detail: { key: "obj_2" } });
    const camAfterR2 = readSchView(win.sessionStorage, "test-key", doc.pages, 800, 600).camera;
    assert.ok(
      camAfterR2.x !== camBeforeLocate.x || camAfterR2.y !== camBeforeLocate.y,
      "camera moved to locate R2"
    );
    const r2ScreenX = camAfterR2.x + 930 * camAfterR2.scale;
    const r2ScreenY = camAfterR2.y + 620 * camAfterR2.scale;
    assert.ok(r2ScreenX > 40 && r2ScreenX < 760 && r2ScreenY > 40 && r2ScreenY < 560, "R2 is back inside viewport");
    assert.equal(right.data.hasSelection, true);
    assert.equal(right.data.selectedGroupId, 2);

    // Repeat-click R2 after panning away again -> still re-locates!
    els.board.dispatch("pointerdown", { button: 1, clientX: 400, clientY: 300, pointerId: 2, preventDefault() {} });
    els.board.dispatch("pointermove", { clientX: 1800, clientY: 1400, pointerId: 2 });
    els.board.dispatch("pointerup", { button: 1, clientX: 1800, clientY: 1400, pointerId: 2 });
    left.onComponentNodeClick({ detail: { key: "obj_2" } });
    const camAfterRepeat = readSchView(win.sessionStorage, "test-key", doc.pages, 800, 600).camera;
    const r2AgainX = camAfterRepeat.x + 930 * camAfterRepeat.scale;
    const r2AgainY = camAfterRepeat.y + 620 * camAfterRepeat.scale;
    assert.ok(r2AgainX > 40 && r2AgainX < 760 && r2AgainY > 40 && r2AgainY < 560, "R2 re-located on repeat click");

    // 2. Click multi-wire net +3V3 in left net tree -> highlights both wires, frames net, updates property & DSH!
    dshSnapshots.length = 0;
    left.onNetNodeClick({ detail: { key: "net_n_%2B3V3" } });
    await new Promise((r) => setTimeout(r, 15));
    const camAfterNet = readSchView(win.sessionStorage, "test-key", doc.pages, 800, 600).camera;
    // Net spans x:160..900, y:120..620; both endpoints must be inside viewport
    const p1x = camAfterNet.x + 160 * camAfterNet.scale;
    const p2x = camAfterNet.x + 900 * camAfterNet.scale;
    assert.ok(p1x >= 0 && p2x <= 800, "entire +3V3 net framed in view");
    assert.equal(left.data.currentNetId, "net_n_%2B3V3");
    assert.equal(left.data.currentComponentId, "");
    assert.equal(right.data.hasSelection, true);
    assert.equal(right.data.compPropRows[0].value, "+3V3");
    assert.ok(canvasOps.some((op) => op[0] === "stroke" && op[1] === "#ff7a00"), "net wire highlighted on canvas");
    const lastNetSnap = dshSnapshots[dshSnapshots.length - 1];
    assert.equal(lastNetSnap.otherCount, 2, "DSH received both wire groups for +3V3");

    // 3. Clicking a pin row in the net's Property panel locates & selects that component's pin!
    const r1PinRowIdx = right.data.compPinRows.findIndex((r) => r.number === "R1.2");
    assert.ok(r1PinRowIdx >= 0);
    right.onSelectPin({ currentTarget: { dataset: { index: r1PinRowIdx } } });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(right.data.selectedGroupId, 1);
    assert.equal(right.data.selectedPinIndex, 1);
    assert.equal(dshSnapshots[dshSnapshots.length - 1].summary.selectedPin, "2");

    // 4. Switch language to English while pin is selected -> preserves selection and updates labels
    els.btnLang.dispatch("click");
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(win.__SCHVIEW_APP__.getLang(), "en");
    assert.equal(mountedPanels.property.data.selectedGroupId, 1);
    assert.equal(mountedPanels.property.data.selectedPinIndex, 1);

    // 5. Switch theme to dark -> preserves selection & uses dark net highlight color when re-selecting net
    els.btnTheme.dispatch("click");
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(win.__SCHVIEW_APP__.getTheme(), "dark");
    assert.equal(mountedPanels.property.data.selectedGroupId, 1);
    mountedPanels.left_panel.onNetNodeClick({ detail: { key: "net_n_%2B3V3" } });
    assert.ok(canvasOps.some((op) => op[0] === "stroke" && op[1] === "#ffd84d"), "dark theme net highlight");

    // 6. Canvas box-select (left->right intersect) still works
    dshSnapshots.length = 0;
    const c = readSchView(win.sessionStorage, "test-key", doc.pages, 800, 600).camera;
    const rx1 = c.x + 80 * c.scale;
    const ry1 = c.y + 80 * c.scale;
    const rx2 = c.x + 180 * c.scale;
    const ry2 = c.y + 160 * c.scale;
    els.board.dispatch("pointerdown", { button: 0, clientX: rx1, clientY: ry1, pointerId: 3 });
    els.board.dispatch("pointermove", { clientX: rx2, clientY: ry2, pointerId: 3 });
    els.board.dispatch("pointerup", { button: 0, clientX: rx2, clientY: ry2, pointerId: 3 });
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(dshSnapshots[dshSnapshots.length - 1].items.some((it) => it.reference === "R1"), "box-select picked R1");

    // 7. Canvas click on empty space clears selection
    els.board.dispatch("pointerdown", { button: 0, clientX: 5, clientY: 5, pointerId: 4 });
    els.board.dispatch("pointerup", { button: 0, clientX: 5, clientY: 5, pointerId: 4 });
    assert.equal(mountedPanels.property.data.noSelection, true);
    assert.equal(mountedPanels.left_panel.data.currentComponentId, "");
    assert.equal(mountedPanels.left_panel.data.currentNetId, "");

    // 8. Select GND on page 0, then switch to page 1 -> clears old selection, updates properties & DSH!
    mountedPanels.left_panel.onNetNodeClick({ detail: { key: "net_n_GND" } });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(dshSnapshots[dshSnapshots.length - 1].otherCount, 1);
    dshSnapshots.length = 0;

    mountedPanels.left_panel.onFileNodeClick({ detail: { key: "page_1" } });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(mountedPanels.property.data.hasSelection, false);
    assert.equal(mountedPanels.property.data.noSelection, true);
    assert.deepEqual(mountedPanels.property.data.compPropRows, []);
    assert.deepEqual(mountedPanels.property.data.compPinRows, []);
    assert.equal(mountedPanels.property.data.pageNo, "2");
    assert.equal(mountedPanels.left_panel.data.currentFileId, "page_1");
    assert.equal(mountedPanels.left_panel.data.currentComponentId, "");
    assert.equal(mountedPanels.left_panel.data.currentNetId, "");
    const page1ClearedSnap = dshSnapshots[dshSnapshots.length - 1];
    assert.equal(page1ClearedSnap.sheetPath, "/root/sub1/p1");
    assert.deepEqual(page1ClearedSnap.items, []);
    assert.deepEqual(page1ClearedSnap.other, []);
    assert.equal(page1ClearedSnap.summary.selectedPin, undefined);

    // Selecting GND on page 1 picks page 1's wire (201), NOT page 0's wire (12)
    mountedPanels.left_panel.onNetNodeClick({ detail: { key: "net_n_GND" } });
    await new Promise((r) => setTimeout(r, 15));
    const page1GndSnap = dshSnapshots[dshSnapshots.length - 1];
    assert.equal(page1GndSnap.other.length, 1);
    assert.equal(page1GndSnap.other[0].id, "201");

    // Exercise the same MessageChannel used by the DSH AI tool.
    async function runCommand(args) {
      const id = String(dshSnapshots.length);
      const reply = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("No preview reply")), 1000);
        const listen = msg => {
          if (msg.reply?.id !== id) return;
          clearTimeout(timer);
          mc.port1.off("message", listen);
          resolve(msg.reply);
        };
        mc.port1.on("message", listen);
      });
      mc.port1.postMessage({command: {id, expires: Date.now()+2000, ...args}});
      return reply;
    }
    try {
      assert.equal((await runCommand({action:"locate", net:"GND"})).status, "ambiguous");
      assert.equal((await runCommand({action:"locate", reference:"missing"})).status, "not_found");
      assert.equal((await runCommand({action:"locate", reference:"R2", pinNumber:"1",page:1})).status, "ok");
      assert.equal(dshSnapshots.at(-2).summary.selectedPin,"1");
      assert.equal(dshSnapshots.at(-2).items[0].reference,"R2");
      assert.equal((await runCommand({action:"locate", net:"+3V3",page:1})).count, 2);
      assert.equal((await runCommand({action:"clear"})).count, 0);
      assert.equal((await runCommand({action:"fit"})).status, "ok");
      assert.equal((await runCommand({action:"showPage",page:3})).page, 3);
      assert.equal((await runCommand({action:"showPage",page:4})).status, "not_found");
    } finally { mc.port1.close(); mc.port2.close(); }

  } finally {
    globalThis.window = prevGlobals.window;
    globalThis.document = prevGlobals.document;
    globalThis.location = prevGlobals.location;
    globalThis.history = prevGlobals.history;
    globalThis.localStorage = prevGlobals.localStorage;
    globalThis.__SCH_TEST_OPEN_PANEL__ = prevGlobals.__SCH_TEST_OPEN_PANEL__;
  }
});
