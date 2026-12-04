/**
 * 独立 `.kicad_sym` → HQSch cache package（对齐 yuanlitu kicad_sym_2_vxpackage / PlaceKicad）。
 */
import path from "node:path";
import { localPt } from "./geom";
import { loadKicadSymbolLib } from "./parse";
import type { HqGeom, HqPackage, KiGeom, KiPin, KiSymbol } from "./types";
import { hqPackageToCacheBlock } from "./writeHqsch";

function pinType(kicad: string): number {
  switch (kicad) {
    case "input":
      return 0;
    case "bidirectional":
      return 1;
    case "output":
      return 2;
    case "open_collector":
      return 3;
    case "tri_state":
      return 5;
    case "open_emitter":
      return 6;
    case "power_in":
    case "power_out":
      return 7;
    default:
      return 4;
  }
}

function placePin(p: KiPin): { hot: { x: number; y: number }; start: { x: number; y: number }; numAt: { x: number; y: number } } {
  const hot = localPt(p.hot.x, p.hot.y);
  let ori = ((Math.round(p.ang) % 360) + 360) % 360;
  if (ori === 90) ori = 270;
  else if (ori === 270) ori = 90;
  const rad = (ori * Math.PI) / 180;
  const len = Math.round((p.length || 0) * (100 / 25.4));
  const start = {
    x: Math.round(hot.x + len * Math.cos(rad)),
    y: Math.round(hot.y + len * Math.sin(rad)),
  };
  const mid = { x: (hot.x + start.x) / 2, y: (hot.y + start.y) / 2 };
  return { hot, start, numAt: mid };
}

function toLocalGeom(g: KiGeom): HqGeom | null {
  if (g.kind === "rect") {
    return {
      kind: "rect",
      a: localPt(g.a.x, g.a.y),
      b: localPt(g.b.x, g.b.y),
      filled: g.filled,
    };
  }
  if (g.kind === "poly") {
    const pts = g.pts.map((p) => localPt(p.x, p.y));
    if (pts.length === 2 && !g.filled) return { kind: "line", a: pts[0], b: pts[1] };
    return { kind: "poly", pts, filled: g.filled };
  }
  if (g.kind === "ellipse") {
    const c = localPt(g.c.x, g.c.y);
    const r = Math.round(g.r * (100 / 25.4));
    return {
      kind: "ellipse",
      a: { x: c.x - r, y: c.y - r },
      b: { x: c.x + r, y: c.y + r },
    };
  }
  if (g.kind === "text") {
    return {
      kind: "text",
      at: localPt(g.at.x, g.at.y),
      text: g.text,
      size: Math.max(5, Math.round(g.size * (100 / 25.4))),
    };
  }
  return null;
}

function acceptUnit(pin: { unit: number; style: number }, unit: number, style: number): boolean {
  const unitOk = pin.unit === 0 || pin.unit === unit || unit === 0;
  const styleOk = pin.style === 0 || pin.style === style;
  return unitOk && styleOk;
}

function pkgNameOf(libId: string, unit: number): string {
  const raw = libId.replace(/:/g, "_").replace(/[^A-Za-z0-9_+\-./]/g, "_") || "SYM";
  return unit > 1 ? raw + "_U" + unit : raw;
}

function libOf(libId: string): string {
  const i = libId.indexOf(":");
  return i >= 0 ? libId.slice(0, i) : libId;
}

function partLeaf(libId: string): string {
  const i = libId.indexOf(":");
  return i >= 0 ? libId.slice(i + 1) : libId;
}

/** KiCad 符号 → HQSch package（默认 unit=1 / style=1）。 */
export function kicadSymbolToHqPackage(sym: KiSymbol, unit = 1, style = 1): HqPackage {
  const pins = sym.pins.filter((p) => acceptUnit(p, unit, style));
  const geoms = sym.geoms
    .filter((g) => acceptUnit(g, unit, style))
    .map(toLocalGeom)
    .filter((g): g is HqGeom => !!g);
  if (!geoms.length) {
    geoms.push({ kind: "rect", a: { x: -10, y: -10 }, b: { x: 10, y: 10 }, filled: false });
  }
  return {
    name: pkgNameOf(sym.libId, unit),
    lib: libOf(sym.libId),
    refdes: (sym.refPrefix || "U").replace(/\d+$/, "") || "U",
    fp: sym.footprint || "",
    hidePinNames: sym.hidePinNames,
    hidePinNumbers: sym.hidePinNumbers,
    pins: pins.map((p, i) => {
      const placed = placePin(p);
      return {
        name: p.name || " ",
        number: p.number || String(i + 1),
        pos: i + 1,
        type: pinType(p.type),
        hot: placed.hot,
        start: placed.start,
        numAt: placed.numAt,
      };
    }),
    geoms,
  };
}

export type LoadedKicadPart = {
  source: "kicad_sym";
  libPath: string;
  partName: string;
  package: HqPackage;
  packageBlock: string;
};

/**
 * 从 `.kicad_sym` 按符号名加载（支持 `Device:R` / `R`；省略名则用库内第一个）。
 */
export function loadPartFromKicadSym(
  libPath: string,
  partName?: string
): LoadedKicadPart {
  const abs = path.resolve(String(libPath || "").trim());
  const symbols = loadKicadSymbolLib(abs);
  if (!symbols.length) throw new Error("no symbols in " + abs);
  const want = String(partName || "").trim();
  let sym: KiSymbol | undefined;
  if (!want) {
    sym = symbols[0];
  } else {
    sym = symbols.find((s) => s.libId === want || partLeaf(s.libId) === want);
    if (!sym) {
      const lower = want.toLowerCase();
      sym = symbols.find(
        (s) =>
          s.libId.toLowerCase() === lower ||
          partLeaf(s.libId).toLowerCase() === lower
      );
    }
  }
  if (!sym) throw new Error("symbol not found: " + want + " in " + abs);
  const pkg = kicadSymbolToHqPackage(sym, 1, 1);
  pkg.lib = abs.replace(/\\/g, "/");
  return {
    source: "kicad_sym",
    libPath: abs,
    partName: pkg.name,
    package: pkg,
    packageBlock: hqPackageToCacheBlock(pkg),
  };
}
