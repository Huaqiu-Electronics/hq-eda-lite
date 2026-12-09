import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { convertKicadSymToHqschLib } from "../src/kicad";
import {
  atomChild,
  children,
  isList,
  listName,
  parseSexpr,
  type SList,
} from "../src/sch/sexpr";

const SYM = path.join(__dirname, "../samples/libs/Device_R.kicad_sym");

function attrValue(nview: SList, key: string): string | null {
  const attrs = nview.kids.find((k) => isList(k) && k.tag === "attrs");
  if (!attrs || !isList(attrs)) return null;
  for (const a of attrs.kids) {
    if (!isList(a) || a.tag !== "attr") continue;
    if (listName(a) !== key) continue;
    const v = a.kids[1];
    return typeof v === "string" ? v : "";
  }
  return null;
}

test("convert Device_R.kicad_sym to HQSchLib", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqschlib-"));
  const out = path.join(dir, "Device_R.HQSchLib");
  const stats = convertKicadSymToHqschLib({ kicadSym: SYM, hqschlib: out });
  assert.equal(stats.packages, 1);
  assert.equal(stats.symbols, 0);
  assert.equal(stats.outputPath, path.resolve(out));

  const root = parseSexpr(fs.readFileSync(out, "utf8"));
  assert.ok(isList(root) && root.tag === "hqschlib");
  const pkg = children(root, "package").find((p) => listName(p) === "R");
  assert.ok(pkg, "package R");
  assert.equal(atomChild(pkg, "refdes"), "R");
  const cell = children(pkg, "cell")[0];
  assert.ok(cell);
  const nview = cell.kids.find((k) => isList(k) && k.tag === "nview");
  assert.ok(nview && isList(nview));
  assert.equal(children(nview, "pin").length, 2);
  assert.equal(attrValue(nview, "Part Reference"), "R");
  assert.equal(attrValue(nview, "Value"), "R");
  assert.equal(attrValue(nview, "Description"), "Resistor");
  assert.equal(attrValue(nview, "KiUnit"), "1");
  assert.equal(attrValue(nview, "pcbFootprint"), "");
  assert.equal(listName(children(pkg, "cell")[0]), "R-1");
  const value = nview.kids.find((k) => isList(k) && k.tag === "attrs");
  assert.ok(value && isList(value));
  const valueAttr = value.kids.find((k) => isList(k) && k.tag === "attr" && listName(k) === "Value");
  assert.ok(valueAttr && isList(valueAttr));
  const valueAt = valueAttr.kids.find((k) => isList(k) && k.tag === "at");
  assert.ok(valueAt && isList(valueAt));
  assert.notEqual(String(valueAt.kids[1]), "38");

  assert.throws(
    () => convertKicadSymToHqschLib({ kicadSym: SYM, hqschlib: out, overwrite: false }),
    /output exists/
  );
});

test("multi-unit symbol stays one package with cells", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hqschlib-"));
  const src = path.join(dir, "gate.kicad_sym");
  const out = path.join(dir, "gate.HQSchLib");
  fs.writeFileSync(
    src,
    `(kicad_symbol_lib (version 20211014) (generator test)
      (symbol "7400"
        (property "Reference" "U" (at 0 0 0))
        (property "Value" "7400" (at 0 0 0))
        (symbol "7400_0_1"
          (text "&" (at 0 0 0) (effects (font (size 2.54 2.54))))
          (rectangle (start -5.08 6.35) (end 5.08 -6.35) (stroke (width 0.254) (type default)) (fill (type background)))
          (pin power_in line (at 0 10.16 270) (length 3.81)
            (name "VCC" (effects (font (size 1.27 1.27))))
            (number "14" (effects (font (size 1.27 1.27)))))
        )
        (symbol "7400_1_1"
          (pin input line (at -12.7 2.54 0) (length 7.62)
            (name "~{Q0a}" (effects (font (size 1.27 1.27))))
            (number "1" (effects (font (size 1.27 1.27)))))
        )
        (symbol "7400_2_1"
          (pin input line (at -12.7 2.54 0) (length 7.62)
            (name "~" (effects (font (size 1.27 1.27))))
            (number "4" (effects (font (size 1.27 1.27)))))
        )
      )
    )`,
    "utf8"
  );
  const stats = convertKicadSymToHqschLib({ kicadSym: src, hqschlib: out });
  assert.equal(stats.packages, 1);
  const root = parseSexpr(fs.readFileSync(out, "utf8"));
  assert.ok(isList(root));
  const pkgs = children(root, "package");
  assert.equal(pkgs.length, 1);
  assert.equal(listName(pkgs[0]), "7400");
  const cells = children(pkgs[0], "cell");
  assert.deepEqual(cells.map(listName), ["7400-1", "7400-2"]);
  const nview = cells[0].kids.find((k) => isList(k) && k.tag === "nview");
  assert.ok(nview && isList(nview));
  const pin1 = children(nview, "pin")[0];
  const attrs = pin1.kids.find((k) => isList(k) && k.tag === "attrs");
  assert.ok(attrs && isList(attrs));
  const num = attrs.kids.find((k) => isList(k) && k.tag === "attr" && listName(k) === "PinNumber");
  assert.ok(num && isList(num));
  const at = num.kids.find((k) => isList(k) && k.tag === "at");
  assert.ok(at && isList(at));
  assert.equal(String(at.kids[0]), "-36.25");
  assert.equal(String(at.kids[1]), "-16.5");
  assert.equal(atomChild(pin1, "nm"), "Q^0^a^");
  const text = nview.kids.find((k) => isList(k) && k.tag === "text");
  assert.ok(text && isList(text));
  assert.equal(atomChild(text, "s"), "&");
  assert.equal(atomChild(text, "fid"), "0");
  const min = text.kids.find((k) => isList(k) && k.tag === "min");
  assert.ok(min && isList(min));
  assert.equal(String(min.kids[0]), "-4");
  assert.equal(String(min.kids[1]), "0");
});
