/**
 * 独立 `.kicad_sym` → HQSch cache package（对齐 yuanlitu kicad_sym_2_vxpackage / PlaceKicad）。
 */
import path from "node:path";
import { localPt } from "./geom";
import { loadKicadSymbolLib } from "./parse";
import type { HqGeom, HqLibCell, HqLibPin, HqPackage, HqViewAttr, KiGeom, KiPin, KiSymbol } from "./types";
import { hqPackageToCacheBlock } from "./writeHqsch";

/**
 * KiCad 管脚名里的高电平 `~{Q0a}` 写成 HQ 的 `Q^0^a^`。
 * 单独的 `~` 是隐藏名，不改。
 */
export function kicadOverbarName(name: string): string {
  if (!name || !name.includes("~{")) return name;
  let out = "";
  let i = 0;
  while (i < name.length) {
    if (name.startsWith("~{", i)) {
      const end = name.indexOf("}", i + 2);
      if (end < 0) {
        out += name.slice(i);
        break;
      }
      for (const ch of name.slice(i + 2, end)) out += ch + "^";
      i = end + 1;
      continue;
    }
    out += name[i];
    i += 1;
  }
  return out;
}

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
        name: kicadOverbarName(p.name || "") || " ",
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

const PROP_COLOR = "0.0588235 0.152941 0.568627";

function flippedOri(ang: number): number {
  let ori = ((Math.round(ang) % 360) + 360) % 360;
  if (ori === 90) return 270;
  if (ori === 270) return 90;
  return ori;
}

function fontH(mm: number): number {
  const h = Math.round((mm || 1.27) * (100 / 25.4));
  return h > 0 ? h : 5;
}

function layoutLibPin(p: KiPin, pos: number): { pin: HqLibPin; ori: number } {
  const hot = localPt(p.hot.x, p.hot.y);
  const ori = flippedOri(p.ang);
  const len = Math.round((p.length || 0) * (100 / 25.4));
  const rad = (ori * Math.PI) / 180;
  const start = {
    x: Math.round(hot.x + len * Math.cos(rad)),
    y: Math.round(hot.y + len * Math.sin(rad)),
  };
  const hNum = fontH(p.numSize);
  const hName = fontH(p.nameSize);
  const number = p.number || String(pos);
  const numAt = { x: (hot.x + start.x) / 2, y: (hot.y + start.y) / 2 };
  if (ori === 0 || ori === 180) {
    const xScale = ori === 0 ? 0.5 : 0.7;
    numAt.y -= hNum * 1.3;
    numAt.x -= (number.length * (hNum * xScale)) / 2;
  } else if (ori === 90 || ori === 270) {
    numAt.x -= hName * 1.5;
    numAt.y -= (number.length * (hNum * (ori === 90 ? 0.7 : 0.8))) / 2;
  }
  const pin: HqLibPin = {
    name: kicadOverbarName(p.name || "") || " ",
    number,
    pos,
    type: pinType(p.type),
    hot,
    start,
    numAt,
    numFid: ori === 90 || ori === 270 ? 5 : 2,
  };
  if (!p.name || p.name === "~") {
    const shown = p.name || "";
    const carets = (shown.match(/\^/g) || []).length;
    const chars = shown.length - carets;
    if (ori === 0) pin.nameAt = { x: start.x + 2, y: start.y - hName };
    else if (ori === 180) pin.nameAt = { x: start.x - Math.max(chars, 1) * 4, y: start.y - hName };
    else if (ori === 90) pin.nameAt = { x: start.x - hName, y: start.y + (chars * (hNum * 0.5)) / 2 };
    else if (ori === 270) pin.nameAt = { x: start.x - hName, y: start.y - (chars * (hNum * 1.8)) / 2 };
    else pin.nameAt = { x: start.x, y: start.y };
  }
  return { pin, ori };
}

function cellBox(geoms: HqGeom[], starts: { x: number; y: number }[]): { a: { x: number; y: number }; b: { x: number; y: number } } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const add = (p: { x: number; y: number }) => {
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  };
  for (const g of geoms) {
    if (g.kind === "text") continue;
    if (g.kind === "line" || g.kind === "rect" || g.kind === "ellipse") {
      add(g.a);
      add(g.b);
    } else {
      for (const p of g.pts) add(p);
    }
  }
  for (const s of starts) add(s);
  if (!Number.isFinite(minX)) return { a: { x: -10, y: -10 }, b: { x: 10, y: 10 } };
  return { a: { x: minX, y: minY }, b: { x: maxX, y: maxY } };
}

function viewAttrs(
  sym: KiSymbol,
  box: { a: { x: number; y: number }; b: { x: number; y: number } },
  pinUp: boolean,
  pinDown: boolean,
  unitCount: number,
  refdes: string
): HqViewAttr[] {
  const value = sym.value || partLeaf(sym.libId);
  const delta = 6;
  let nameX = (box.a.x + box.b.x - value.length * delta) / 2;
  let nameY = box.b.y + 5;
  if (pinDown) nameY += 10;
  if (nameX < box.a.x) nameX = box.a.x;
  let refX = (box.a.x + box.b.x - refdes.length * delta) / 2;
  let refY = box.a.y - 20;
  if (pinUp) refY -= 10;

  const map = new Map<string, string>();
  for (const prop of sym.props || []) map.set(prop.name, prop.value);
  if (map.has("Footprint")) {
    if (!(map.get("pcbFootprint") || "")) map.set("pcbFootprint", map.get("Footprint") || "");
    map.delete("Footprint");
  }
  map.set("KiUnit", String(unitCount));

  const out: HqViewAttr[] = [
    { key: "Value", value, at: { x: nameX, y: nameY }, dt: 1, fid: 4, color: PROP_COLOR },
    { key: "Part Reference", value: refdes, at: { x: refX, y: refY }, dt: 1, fid: 4, color: PROP_COLOR },
    {
      key: "pcbFootprint",
      value: map.get("pcbFootprint") || sym.footprint || "",
      at: { x: box.a.x, y: box.a.y - 30 },
      dt: 0,
      fid: 4,
      color: PROP_COLOR,
    },
  ];
  let i = 1;
  for (const key of [...map.keys()].sort()) {
    if (key === "Value") continue;
    out.push({
      key: key === "Reference" ? "Part Reference" : key,
      value: map.get(key) || "",
      at: { x: box.a.x, y: nameY + i * 8 },
      dt: 0,
      fid: 4,
      color: PROP_COLOR,
    });
    i += 1;
  }
  return out;
}

/**
 * 整库符号 → 一个 package。多 unit 写成 name-1、name-2…，unit 0 的图形和电源脚复制进每个 cell。
 * 管脚号、Value、Part Reference 的位置对齐 jupiter2 / HQ 自己的转换。
 */
export function kicadSymbolToLibPackage(sym: KiSymbol, style = 1): HqPackage {
  const leaf = partLeaf(sym.libId).replace(/[^A-Za-z0-9_+\-./]/g, "_") || "SYM";
  const refdes = (sym.refPrefix || "U").replace(/\d+$/, "") || "U";
  const units = presentUnitList(sym);
  const unitCount = Math.max(1, ...units);
  let pos = 0;
  const cells: HqLibCell[] = units.map((unit) => {
    const unitPins = sym.pins.filter((p) => p.unit === unit && acceptUnit(p, unit, style));
    const commonPins = sym.pins.filter((p) => p.unit === 0 && acceptUnit(p, unit, style));
    const laid = [...unitPins, ...commonPins].map((p) => {
      pos += 1;
      return layoutLibPin(p, pos);
    });
    const geoms = sym.geoms
      .filter((g) => acceptUnit(g, unit, style))
      .map((g) => {
        const local = toLocalGeom(g);
        if (local && local.kind === "text") local.tj = 2;
        return local;
      })
      .filter((g): g is HqGeom => !!g);
    if (!geoms.length) {
      geoms.push({ kind: "rect", a: { x: -10, y: -10 }, b: { x: 10, y: 10 }, filled: false });
    }
    const bbox = cellBox(
      geoms,
      laid.map((item) => item.pin.start)
    );
    return {
      name: leaf + "-" + unit,
      pins: laid.map((item) => item.pin),
      geoms,
      attrs: viewAttrs(
        sym,
        bbox,
        laid.some((item) => item.ori === 90),
        laid.some((item) => item.ori === 270),
        unitCount,
        refdes
      ),
      bbox,
    };
  });
  const first = cells[0];
  return {
    name: leaf,
    lib: libOf(sym.libId),
    refdes,
    fp: sym.footprint || "",
    hidePinNames: sym.hidePinNames,
    hidePinNumbers: sym.hidePinNumbers,
    homo: cells.length > 1 ? 0 : 1,
    pins: first ? first.pins : [],
    geoms: first ? first.geoms : [],
    attrs: first ? first.attrs : [],
    bbox: first ? first.bbox : undefined,
    cells,
  };
}

function presentUnitList(sym: KiSymbol): number[] {
  const set = new Set<number>();
  for (const pin of sym.pins) if (pin.unit > 0) set.add(pin.unit);
  for (const geom of sym.geoms) if (geom.unit > 0) set.add(geom.unit);
  const units = [...set].sort((a, b) => a - b);
  return units.length ? units : [1];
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
