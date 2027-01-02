import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveAltiumBoldBase, resolveAltiumRegular, resolveProjectFontFile } from "../src/export/cjkFont";

test("AD font catalogs keep a family together and reject partial matches", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ad-fonts-"));
  const before = process.env.HQPCB_FONT_DIR;
  process.env.HQPCB_FONT_DIR = dir;
  t.after(() => {
    if (before === undefined) delete process.env.HQPCB_FONT_DIR;
    else process.env.HQPCB_FONT_DIR = before;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // No embedded font, as in ASCII. A different family or italic style
  // cannot stand in for the requested upright weight.
  const fonts: Record<string,string>[] = [];
  const project = { path: "", kind: "hqpcbx", rows: () => fonts,
    tableNames: () => [], stepBlob: () => null };
  const family = "Catalog Test";
  for (const face of ["Catalog Test Narrow", "Catalog Test Bold Italic"]) {
    fs.writeFileSync(path.join(dir, face + ".ttf"), "test");
  }
  // A longer script-specific family must not hide a missing regular face.
  fs.writeFileSync(path.join(dir, "CatalogTestAdlam-Regular.ttf"), "test");
  assert.equal(resolveAltiumRegular(family), null);
  assert.equal(resolveAltiumRegular("Catalog"), null);
  assert.equal(resolveAltiumBoldBase(project, family), null);
  const regular = path.join(dir, family + " Regular.ttf");
  fs.writeFileSync(regular, "test");
  assert.equal(resolveAltiumRegular(family), regular);
  assert.equal(resolveAltiumRegular(regular), regular);
  assert.equal(resolveAltiumBoldBase(project, family), regular);

  // A real project Regular wins over an external Regular. A configured
  // native Bold can still satisfy the request without synthesis.
  const data = fs.readFileSync(path.join(__dirname, "../assets/fonts/altium/OpenSans-Regular.ttf"));
  fonts.push({ family_name: family, weight: "400", data_blob: data.toString("base64") });
  assert.equal(resolveProjectFontFile(project, { family, bold: true }), null);
  const selected = resolveAltiumBoldBase(project, family)!;
  assert.deepEqual(fs.readFileSync(selected), data);
  const bold = path.join(dir, family + " Bold.ttf");
  fs.writeFileSync(bold, "test");
  assert.equal(resolveAltiumBoldBase(project, family), bold);
  assert.equal(resolveAltiumBoldBase(project, "Catalog"), null);
});
