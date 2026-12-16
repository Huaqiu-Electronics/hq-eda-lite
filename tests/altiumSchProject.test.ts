import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import test from "node:test";
import http from "node:http";
import { LiteServer } from "../src/http/server";
import { SessionHub } from "../src/session/hub";
import { exportSchPagePngFromDoc } from "../src/export/schPng";
import { convertAltiumSchToHqsch, loadAltiumBoard } from "../src/altium";
import { loadHqschScene } from "../src/sch/fromHqsch";
import { exportHqpcbNetlist } from "../src/sch/exportHqpcbNetlist";

const dir = process.env.AD_SAMPLE;
test("Bluetooth Sentinel project and physical reference designators", {skip: !dir}, async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sch-audit-"));
  t.after(() => fs.rmSync(tmp, {recursive:true, force:true}));
  const hqsch = path.join(tmp, "audit.hqsch");
  const base = path.join(dir!, "Bluetooth_Sentinel");
  const stats = convertAltiumSchToHqsch({ schDoc: base + ".PrjPcb", hqsch });
  const scene = loadHqschScene(hqsch, {dark:false});
  const ann = Object.fromEntries(fs.readFileSync(base + ".Annotation","utf8").split(/\r?\n/).map(x=>x.split("=")));
  const physical = Object.keys(ann).filter(k => /^DocumentName\d+$/.test(k) && ann[k] === "Red_LED.SchDoc")
    .map(k => ann[k.replace("DocumentName","PhysicalDesignator")]).sort();
  assert.equal(physical.length, 12);
  await t.test("all 21 pages load", () => {
    assert.deepEqual(stats.missingSheets, []);
    assert.equal(stats.pages, 21);
    const {png} = exportSchPagePngFromDoc(scene, {pageIndex: 0, scale: 1});
    assert.equal(png.toString("hex", 0, 8), "89504e470d0a1a0a");
    assert.equal(stats.skippedImages, 0);
    assert.equal(scene.pages.length, 21);
    assert.equal(scene.pages.flatMap(p => p.prims.filter(x => x.kind === "image")).length, 49);
    assert.ok(scene.pages.every(p=>p.prims.length>0));
  });
  await t.test("six channel instances resolve to physical references", () => {
    const refs=scene.pages.filter(p=>p.baseKey==="Red_LED/PAGE1")
      .flatMap(p=>p.groups.flatMap(g=>(g.props||[]).filter(x=>x.key==="位号").map(x=>x.value))).sort();
    assert.deepEqual(refs,physical);
    for (let i = 1; i <= 6; i++) {
      const page = scene.pages.find(p => p.occPath === "/LEDs/Red_LED" + i);
      assert.ok(page);
      const channel = page.groups.flatMap(g => g.props ?? []).filter(x => x.key === "位号").map(x => x.value);
      assert.deepEqual(channel.sort(), ["LED" + i, "R" + (i + 2)]);
    }
  });
  const { netlist } = exportHqpcbNetlist(hqsch);
  await t.test("VNT contains all six physical LEDs",()=>{
    const led = netlist.components.map(c=>c.name).filter(x=>/^LED\d+$/.test(x)).sort();
    assert.deepEqual(led,physical.filter(x=>/^LED\d+$/.test(x)));
  });
  await t.test("VNT matches every pad group of the independent PcbDoc", () => {
    const pcb = loadAltiumBoard(base + ".PcbDoc");
    // The component record carries the logical reference. The designator text is physical.
    const ref = new Map(pcb.texts.filter(t => t.isDesignator).map(t => [t.compIndex, t.text]));
    const groups = new Map<string, Set<string>>();
    for (const pad of pcb.pads) {
      if (!pad.netName || !ref.has(pad.compIndex)) continue;
      const pins = groups.get(pad.netName) ?? new Set<string>();
      pins.add(ref.get(pad.compIndex) + "." + pad.name);
      groups.set(pad.netName, pins);
    }
    assert.equal(groups.size, 57);
    assert.equal(netlist.components.length, 72);
    const expected = [...groups.values()].map(nodes => [...nodes].sort().join(" ")).sort();
    const actual = netlist.nets.map(net => net.nodes.map(n => n.comp + "." + n.pinnum).sort().join(" ")).sort();
    assert.deepEqual(actual, expected);
    for (const [name, pins] of groups) {
      const net = netlist.nets.find(n => n.name === name.toUpperCase());
      assert.ok(net, name);
      assert.deepEqual(new Set(net.nodes.map(n => n.comp + "." + n.pinnum)), pins, name);
    }
  });
});

test("AD schematic HTTP import opens a project and a standalone SchDoc", {skip: !dir}, async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sch-http-"));
  const sessions = new SessionHub({mode: "multi", baseUrl: "http://127.0.0.1"});
  const lite = new LiteServer({
    sessions, assets: path.join(__dirname, "../pcbview"), plugins: path.join(__dirname, "../plugins"),
  });
  const server = http.createServer((req, res) => lite.dispatch(req, res).catch(e => {
    res.statusCode = 500;
    res.end(String(e));
  }));
  t.after(async () => {
    for (const rec of sessions.list()) sessions.close(rec.id);
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(tmp, {recursive: true, force: true});
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  for (const [file, pages] of [["Bluetooth_Sentinel.PrjPcb", 21], ["Microcontroller_STM32F101.SchDoc", 1]] as const) {
    const hqsch = path.join(tmp, file + ".hqsch");
    const res = await fetch("http://127.0.0.1:" + address.port + "/api/sch/import/altium", {
      method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({source: path.join(dir!, file), hqsch}),
    });
    const json = await res.json() as { session?: {id: string} };
    assert.equal(res.status, 201, JSON.stringify(json));
    assert.ok(json.session?.id);
    assert.equal(loadHqschScene(hqsch).pages.length, pages);
  }
});
