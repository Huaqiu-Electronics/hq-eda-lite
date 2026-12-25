import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { loadHqschScene } from "../src/sch/fromHqsch";

const MUSIC = path.join(__dirname, "../samples/music.HQSch");

const SPECIAL = new Set(["power", "offpage", "port", "title", "block"]);

test("music.HQSch scene has project-wide parts and nets for workspace trees", () => {
  const scene = loadHqschScene(MUSIC, { dark: false });
  assert.equal(scene.rootSchematic, "SCHEMATIC1");
  const pages = scene.pages || [];
  assert.equal(pages.length, 8);

  const byOcc = new Map<string, string[]>();
  const namedNets = new Set<string>();
  const page0Nets = new Set<string>();

  pages.forEach((page, pageIndex) => {
    const occ = page.occPath || "/";
    if (!byOcc.has(occ)) byOcc.set(occ, []);
    for (const g of page.groups || []) {
      if (g.kind === "symbol" && !SPECIAL.has(String(g.symbolKind || "part"))) {
        byOcc.get(occ)!.push(String(g.title || g.id));
      }
      if (g.kind === "wire") {
        const name = String(g.title || "").trim().toUpperCase();
        if (!name || name.startsWith("$")) continue;
        namedNets.add(name);
        if (pageIndex === 0) page0Nets.add(name);
      }
    }
  });

  const totalParts = [...byOcc.values()].reduce((n, refs) => n + refs.length, 0);
  assert.equal(totalParts, 128);
  assert.equal(byOcc.get("/")?.length, 6);
  assert.ok(byOcc.get("/")?.includes("S1"));
  assert.ok(byOcc.has("/ES8311"));
  assert.ok(byOcc.has("/ESP32-C3FH4"));
  assert.ok(byOcc.has("/ES8312"));
  assert.ok(byOcc.has("/LDO"));
  assert.ok(byOcc.has("/TYPE-C"));
  assert.ok((byOcc.get("/ES8311")?.length || 0) > 1);

  for (const page of pages) {
    for (const g of page.groups || []) {
      if (g.kind !== "symbol") continue;
      if (!SPECIAL.has(String(g.symbolKind || ""))) continue;
      assert.notEqual(g.symbolKind, undefined);
    }
  }

  assert.ok(namedNets.size > page0Nets.size, "nets merge across pages");
  assert.ok(namedNets.has("GND"));
  assert.ok(namedNets.has("+3V3"));
  assert.equal(namedNets.size, 85);
});
