/**
 * `.kicad_sym` → `.HQSchLib`。
 * 对照 jupiter2 ConvertKicadSymToVxLib：非 power 进 package，power 进 global。
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { loadKicadSymbolLib } from "../sch/parse";
import { kicadSymbolToHqPackage, kicadSymbolToLibPackage } from "../sch/symLib";
import type { HqSymbolDef, KiSymbol } from "../sch/types";
import { hqPackageToCacheBlock, hqSymbolDefToBlock } from "../sch/writeHqsch";

export type ConvertSymLibOpts = {
  kicadSym: string;
  hqschlib: string;
  overwrite?: boolean;
};

export type ConvertSymLibStats = {
  outputPath: string;
  packages: number;
  symbols: number;
  notes: string[];
};

function qAtom(s: string): string {
  if (s === "") return '""';
  if (/^[A-Za-z0-9_+\-./]+$/.test(s)) return s;
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

function partLeaf(libId: string): string {
  const i = libId.indexOf(":");
  return i >= 0 ? libId.slice(i + 1) : libId;
}

function hasGeom(sym: KiSymbol, unit: number): boolean {
  return sym.geoms.some((g) => g.unit === 0 || g.unit === unit);
}

function powerSymbol(sym: KiSymbol): HqSymbolDef | null {
  const name = (sym.value || partLeaf(sym.libId) || "").trim();
  const drawn = hasGeom(sym, 1);
  if (!name && !drawn) return null;
  if (!name) return null;
  const pkg = kicadSymbolToHqPackage(sym, 1, 1);
  return {
    kind: "global",
    name,
    lib: "power",
    pins: pkg.pins.map((pin) => ({
      name: pin.name && pin.name !== " " ? pin.name : name,
      hot: pin.hot,
      start: pin.start,
      type: 7,
    })),
    geoms: drawn ? pkg.geoms : [],
  };
}

function libHeader(libPath: string): string[] {
  const p = libPath.replace(/\\/g, "/");
  return [
    "(hqschlib (version 4) (encoding utf-8) (path " + qAtom(p) + ")",
    "  (ftable",
    "    (f 0 (cs 0) (esc 0) (h 10) (it 0) (nm SourceHanSansSC-Normal.otf) (ori 0) (wt 400) (w 4))",
    "    (f 1 (cs 0) (esc 0) (h 4) (it 0) (nm SourceHanSansSC-Normal.otf) (ori 0) (wt 400) (w 4))",
    "    (f 2 (cs 0) (esc 0) (h 5) (it 0) (nm SourceHanSansSC-Normal.otf) (ori 0) (wt 400) (w 4))",
    "    (f 3 (cs 0) (esc 0) (h 6) (it 0) (nm SourceHanSansSC-Normal.otf) (ori 0) (wt 400) (w 4))",
    "    (f 4 (cs 0) (esc 0) (h 8) (it 0) (nm SourceHanSansSC-Normal.otf) (ori 0) (wt 400) (w 4))",
    "    (f 5 (cs 0) (esc 900) (h 5) (it 0) (nm SourceHanSansSC-Normal.otf) (ori 0) (wt 400) (w 4))",
    "    (f 6 (cs 0) (esc 900) (h 6) (it 0) (nm SourceHanSansSC-Normal.otf) (ori 0) (wt 400) (w 4))",
    "  )",
  ];
}

export function convertKicadSymToHqschLib(options: ConvertSymLibOpts): ConvertSymLibStats {
  const kicadSym = path.resolve(options.kicadSym);
  const hqschlib = path.resolve(options.hqschlib);
  if (path.extname(kicadSym).toLowerCase() !== ".kicad_sym") {
    throw new Error("kicad path must end with .kicad_sym: " + kicadSym);
  }
  if (path.extname(hqschlib).toLowerCase() !== ".hqschlib") {
    throw new Error("output must be .HQSchLib: " + hqschlib);
  }
  if (!options.overwrite && fs.existsSync(hqschlib)) {
    throw new Error("output exists (pass overwrite: true): " + hqschlib);
  }
  if (!fs.existsSync(kicadSym)) {
    throw new Error("kicad symbol library not found: " + kicadSym);
  }

  const symbols = loadKicadSymbolLib(kicadSym);
  const notes: string[] = [];
  const blocks: string[] = [];
  const used = new Set<string>();
  let packages = 0;
  let globals = 0;

  for (const sym of symbols) {
    if (sym.power) {
      const def = powerSymbol(sym);
      if (!def) {
        notes.push("skipped power symbol: " + sym.libId);
        continue;
      }
      const key = "global:" + def.name;
      if (used.has(key)) {
        notes.push("duplicate symbol skipped: " + def.name);
        continue;
      }
      used.add(key);
      blocks.push(hqSymbolDefToBlock(def));
      globals += 1;
      continue;
    }

    const pkg = kicadSymbolToLibPackage(sym);
    if (used.has("pkg:" + pkg.name)) {
      notes.push("duplicate package skipped: " + pkg.name);
      continue;
    }
    used.add("pkg:" + pkg.name);
    blocks.push(hqPackageToCacheBlock(pkg));
    packages += 1;
    if (pkg.cells && pkg.cells.length > 1) notes.push(pkg.name + " cells: " + pkg.cells.length);
  }

  const text = [...libHeader(hqschlib), ...blocks, ")", ""].join("\n");
  fs.mkdirSync(path.dirname(hqschlib), { recursive: true });
  const tmp = hqschlib + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(tmp, text, { encoding: "utf8" });
    fs.renameSync(tmp, hqschlib);
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* tmp already renamed */
    }
  }
  notes.unshift("wrote " + hqschlib);
  return { outputPath: hqschlib, packages, symbols: globals, notes };
}
