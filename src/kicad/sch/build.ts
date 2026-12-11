import path from "node:path";
import {
  addPinToPinWires,
  assignNetNames,
  countNamedNets,
  nearestPin,
  propagateSheetNets,
  splitWires,
  type NamePin,
} from "./assignNets";
import {
  addPt,
  bakeLocal,
  cleanLabel,
  IdGen,
  instancePose,
  localPt,
  mmToVx,
  onSegment,
  pageOffset,
  pagePt,
  pointKey,
  type Pt,
} from "./geom";
import { kicadOverbarName } from "./symLib";
import type {
  HqDesign,
  HqDrawnPin,
  HqGeom,
  HqPackage,
  HqPage,
  HqPin,
  HqSymbolDef,
  HqWire,
  KiGeom,
  KiPin,
  KiSheetFile,
  KiSymbol,
} from "./types";

/** Landscape sheet, millimetres × 1000. KiCad `(paper "A4")` is landscape unless `portrait`. */
const PAPER_MM: Record<string, [number, number]> = {
  A0: [1189000, 841000],
  A1: [841000, 594000],
  A2: [594000, 420000],
  A3: [420000, 297000],
  A4: [297000, 210000],
  A5: [210000, 148000],
};

const PAPER_IN: Record<string, [number, number]> = {
  A: [11000, 8500],
  B: [17000, 11000],
  C: [22000, 17000],
  D: [34000, 22000],
  E: [44000, 34000],
};

function paperOf(file: KiSheetFile): Pick<HqPage, "paper" | "metric" | "p2p" | "w" | "h"> {
  const name = (file.paper || "A4").replace(/^"/, "");
  const mm = PAPER_MM[name];
  if (mm) {
    const w = file.portrait ? mm[1] : mm[0];
    const h = file.portrait ? mm[0] : mm[1];
    return { paper: name, metric: 1, p2p: 2540, w, h };
  }
  const inch = PAPER_IN[name];
  if (inch) return { paper: name, metric: 0, p2p: 100, w: inch[0], h: inch[1] };
  if (name === "User" && file.userWidth > 0 && file.userHeight > 0) {
    return {
      paper: "Custom",
      metric: 0,
      p2p: 100,
      w: Math.round(file.userWidth * 1000),
      h: Math.round(file.userHeight * 1000),
    };
  }
  return { paper: "A4", metric: 1, p2p: 2540, w: 297000, h: 210000 };
}

/** KiCad pin `at` is the hot point. The stub runs along the angle; 90 and 270 swap because local Y is negated. */
function placePin(p: KiPin): { hot: Pt; start: Pt; numAt: Pt } {
  const hot = localPt(p.hot.x, p.hot.y);
  let ori = ((Math.round(p.ang) % 360) + 360) % 360;
  if (ori === 90) ori = 270;
  else if (ori === 270) ori = 90;
  const rad = (ori * Math.PI) / 180;
  const len = mmToVx(p.length || 0);
  const start = {
    x: Math.round(hot.x + len * Math.cos(rad)),
    y: Math.round(hot.y + len * Math.sin(rad)),
  };
  const numHt = Math.max(1, mmToVx(p.numSize || 1.27));
  const nameHt = Math.max(1, mmToVx(p.nameSize || 1.27));
  const mid = { x: (hot.x + start.x) / 2, y: (hot.y + start.y) / 2 };
  const n = p.number || "";
  if (ori === 0) {
    mid.y -= numHt * 1.3;
    mid.x -= (n.length * (numHt * 0.5)) / 2;
  } else if (ori === 90) {
    mid.x -= nameHt * 1.5;
    mid.y -= (n.length * (numHt * 0.7)) / 2;
  } else if (ori === 180) {
    mid.y -= numHt * 1.3;
    mid.x -= (n.length * (numHt * 0.7)) / 2;
  } else if (ori === 270) {
    mid.x -= nameHt * 1.5;
    mid.y -= (n.length * (numHt * 0.8)) / 2;
  }
  return {
    hot,
    start,
    numAt: { x: Math.round(mid.x * 100) / 100, y: Math.round(mid.y * 100) / 100 },
  };
}

/**
 * Instance field position. KiCad `at` is absolute; Jupiter stores a symbol-local
 * offset after centering the text on a 4-mil character width.
 */
function fieldOffset(
  partAt: Pt,
  field: { x: number; y: number; ang: number; size: number } | null,
  instAng: number,
  text: string
): Pt | null {
  if (!field) return null;
  const page = pagePt(field.x, field.y);
  const fontH = Math.max(1, mmToVx(field.size || 1.27));
  const dx = Math.max(text.length, 1) * 4;
  const dy = fontH * 1.4;
  let total = Math.round(instAng + field.ang);
  total = ((total % 360) + 360) % 360;
  page.x -= dx * 0.5;
  if (total === 90 || total === 270) {
    page.x -= 2;
    page.y += dy * 0.5;
  } else if (total === 180) {
    page.y += dy * 0.25;
    page.x += 1;
  } else {
    page.y += dy * 0.5;
    page.x += 1;
  }
  return {
    x: Math.round((page.x - partAt.x) * 100) / 100,
    y: Math.round((partAt.y - page.y) * 100) / 100,
  };
}

function textSpan(text: string, fontH: number, quarter: number): { dx: number; dy: number } {
  const w = Math.max(text.length, 1) * 4;
  const h = Math.max(fontH, 1) * 1.4;
  if (quarter === 1 || quarter === 3) return { dx: h, dy: w };
  return { dx: w, dy: h };
}

/** Font table index. Heights follow Jupiter: 5, 6, 7, 8, 12, plus 90° and 270° copies of 5 and 6. */
function fontFid(height: number, esc: number): number {
  const h = Math.max(1, Math.round(height));
  if (esc === 900) return h <= 5 ? 8 : 9;
  if (esc === 2700) return h <= 5 ? 6 : 7;
  if (h <= 5) return 2;
  if (h <= 6) return 3;
  if (h <= 7) return 4;
  if (h <= 8) return 5;
  return 1;
}

function shapeIndex(shape: string): number {
  switch (shape) {
    case "input":
      return 0;
    case "output":
      return 1;
    case "bidirectional":
      return 2;
    case "tri_state":
      return 3;
    default:
      return 4;
  }
}

function portShapeName(shape: string): string {
  if (shape === "input" || shape === "output" || shape === "bidirectional" || shape === "tri_state") {
    return shape;
  }
  return "passive";
}

/** Global-label outline. Width is the text length times a 4-mil character. */
function labelGeoms(shape: string, name: string): HqGeom[] {
  const w = Math.max(name.length, 1) * 4;
  const half = 4;
  const scale = 8;
  if (shape === "input") {
    return [
      {
        kind: "poly",
        pts: [
          { x: 0, y: 0 },
          { x: half, y: half },
          { x: scale + w, y: half },
          { x: scale + w, y: -half },
          { x: half, y: -half },
          { x: 0, y: 0 },
        ],
        filled: false,
      },
    ];
  }
  if (shape === "output") {
    return [
      {
        kind: "poly",
        pts: [
          { x: 0, y: half },
          { x: half + w, y: half },
          { x: scale + w, y: 0 },
          { x: half + w, y: -half },
          { x: 0, y: -half },
          { x: 0, y: half },
        ],
        filled: false,
      },
    ];
  }
  if (shape === "bidirectional" || shape === "tri_state") {
    return [
      {
        kind: "poly",
        pts: [
          { x: 0, y: 0 },
          { x: half, y: half },
          { x: half + w, y: half },
          { x: scale + w, y: 0 },
          { x: half + w, y: -half },
          { x: half, y: -half },
          { x: 0, y: 0 },
        ],
        filled: false,
      },
    ];
  }
  return [{ kind: "rect", a: { x: 0, y: -half }, b: { x: w + 10, y: half }, filled: false }];
}

/** Hierarchical port outline. The body is a fixed 8-mil shape, not scaled to the name. */
function hierPortGeoms(shape: string): HqGeom[] {
  if (shape === "input") {
    return [
      {
        kind: "poly",
        pts: [
          { x: 0, y: 0 },
          { x: 4, y: 4 },
          { x: 8, y: 4 },
          { x: 8, y: -4 },
          { x: 4, y: -4 },
          { x: 0, y: 0 },
        ],
        filled: false,
      },
    ];
  }
  if (shape === "output") {
    return [
      {
        kind: "poly",
        pts: [
          { x: 0, y: 4 },
          { x: 4, y: 4 },
          { x: 8, y: 0 },
          { x: 4, y: -4 },
          { x: 0, y: -4 },
          { x: 0, y: 4 },
        ],
        filled: false,
      },
    ];
  }
  if (shape === "bidirectional" || shape === "tri_state") {
    return [
      {
        kind: "poly",
        pts: [
          { x: 0, y: 0 },
          { x: 4, y: 4 },
          { x: 8, y: 0 },
          { x: 4, y: -4 },
          { x: 0, y: 0 },
        ],
        filled: false,
      },
    ];
  }
  return [{ kind: "rect", a: { x: 0, y: -4 }, b: { x: 8, y: 4 }, filled: false }];
}

function labelNameAt(at: Pt, rot: number, name: string, fontH: number): { at: Pt; fid: number } {
  const w = Math.max(name.length, 1) * 4;
  let x = at.x + 5;
  let y = at.y - 5;
  let esc = 0;
  if (rot === 2) {
    x -= (w + 28) * 0.5 + 5;
    y += 10;
  } else if (rot === 1) {
    x -= 10;
    y += w + 5;
    esc = 900;
  } else if (rot === 3) {
    x -= 3;
    esc = 2700;
  } else {
    y += 10;
  }
  return {
    at: { x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100 },
    fid: fontFid(fontH, esc),
  };
}

function hierNameAt(at: Pt, rot: number, name: string, fontH: number): { at: Pt; fid: number } {
  const span = textSpan(name, fontH, ((rot % 4) + 4) % 4);
  let x = at.x + 10;
  let y = at.y + 5;
  let esc = rot === 1 || rot === 3 ? 900 : 0;
  if (rot === 2) {
    esc = 0;
    x -= span.dx * 1.5 + 8;
  } else if (rot === 1) {
    x -= span.dx * 2;
    y += span.dy;
  } else if (rot === 3) {
    x -= span.dx * 2;
    y -= span.dy * 1.3;
  }
  return {
    at: { x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100 },
    fid: fontFid(fontH, esc),
  };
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

function isBusName(name: string): boolean {
  return name.includes("..") || name.includes("{") || name.includes("[");
}

function schIdent(stem: string, used: Set<string>): string {
  let s = stem.replace(/[^A-Za-z0-9_]/g, "_").replace(/^_+/, "");
  if (!s || /^[0-9]/.test(s)) s = "S_" + s;
  let name = s;
  let i = 2;
  while (used.has(name)) {
    name = s + "_" + i;
    i += 1;
  }
  used.add(name);
  return name;
}

function pkgNameOf(libId: string, unit: number): string {
  const raw = libId.replace(/:/g, "_").replace(/[^A-Za-z0-9_+\-./]/g, "_") || "SYM";
  return unit > 1 ? raw + "_U" + unit : raw;
}

function libOf(libId: string): string {
  const i = libId.indexOf(":");
  return i >= 0 ? libId.slice(0, i) : libId;
}

function partOf(libId: string): string {
  const i = libId.indexOf(":");
  return i >= 0 ? libId.slice(i + 1) : libId;
}

function acceptUnit(pin: { unit: number; style: number }, unit: number, style: number): boolean {
  const unitOk = pin.unit === 0 || pin.unit === unit || unit === 0;
  const styleOk = pin.style === 0 || pin.style === style;
  return unitOk && styleOk;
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

function selectedPins(sym: KiSymbol, unit: number, style: number): KiPin[] {
  const pins = sym.pins.filter((p) => acceptUnit(p, unit, style));
  if (pins.length) return pins;
  return sym.pins.filter((p) => p.unit === 0 || p.unit === 1);
}

function selectedGeoms(sym: KiSymbol, unit: number, style: number): HqGeom[] {
  const src = sym.geoms.filter((g) => acceptUnit(g, unit, style));
  const use = src.length ? src : sym.geoms;
  const out: HqGeom[] = [];
  for (const g of use) {
    const local = toLocalGeom(g);
    if (local) out.push(local);
  }
  return out;
}

function isPowerInst(sym: KiSymbol | undefined, ref: string, libId: string): boolean {
  if (sym) return sym.power;
  if (ref.startsWith("#PWR") || ref.startsWith("#FLG")) return true;
  return libId.toLowerCase().startsWith("power:");
}

function noConnectAt(hots: Pt[], pt: Pt): boolean {
  const k = pointKey(pt);
  return hots.some((p) => pointKey(p) === k);
}

function makeWire(a: Pt, b: Pt, bus: boolean, ids: IdGen): HqWire {
  const id = ids.identity();
  return { id: id.id, tlast: id.tlast, nm: id.nm, a, b, bus, aliases: [] };
}

function arrowGeom(): HqGeom[] {
  return [
    {
      kind: "poly",
      pts: [
        { x: 0, y: 0 },
        { x: -10, y: 4 },
        { x: -10, y: -4 },
      ],
      filled: true,
    },
  ];
}

export function buildHqDesign(files: KiSheetFile[], rootFile: string): HqDesign {
  const ids = new IdGen();
  const usedNames = new Set<string>();
  const nameByPath = new Map<string, string>();
  for (const file of files) {
    const stem = path.basename(file.absPath, path.extname(file.absPath));
    nameByPath.set(file.absPath, schIdent(stem, usedNames));
  }

  const lib = new Map<string, KiSymbol>();
  let skippedImages = 0;
  let skippedTables = 0;
  for (const file of files) {
    skippedImages += file.images;
    skippedTables += file.tables;
    for (const sym of file.symbols) {
      if (!lib.has(sym.libId)) lib.set(sym.libId, sym);
    }
  }

  const packages = new Map<string, HqPackage>();
  const symbolDefs = new Map<string, HqSymbolDef>();

  const ensurePackage = (sym: KiSymbol, unit: number, style: number): string => {
    const name = pkgNameOf(sym.libId, unit);
    if (packages.has(name)) return name;
    const pins = selectedPins(sym, unit, style);
    const geoms = selectedGeoms(sym, unit, style);
    if (!geoms.length) {
      geoms.push({
        kind: "rect",
        a: { x: -10, y: -10 },
        b: { x: 10, y: 10 },
        filled: false,
      });
    }
    packages.set(name, {
      name,
      lib: libOf(sym.libId),
      refdes: (sym.refPrefix || "U").replace(/\d+$/, "") || "U",
      fp: sym.footprint,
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
    });
    return name;
  };

  const ensureSymbol = (def: HqSymbolDef) => {
    const key = def.kind + ":" + def.lib + ":" + def.name;
    if (!symbolDefs.has(key)) symbolDefs.set(key, def);
  };

  const schematics: HqDesign["schematics"] = [];

  for (const file of files) {
    const schName = nameByPath.get(file.absPath) || "SCH";
    const paper = paperOf(file);
    const nc = file.noConnects.map((p) => pagePt(p.x, p.y));
    const page: HqPage = {
      name: "PAGE1",
      ...paper,
      wires: [],
      buses: [],
      parts: [],
      syms: [],
      drawn: [],
      graphics: [],
    };

    for (const g of file.graphics) {
      if (g.kind === "poly") {
        const pts = g.pts.map((p) => pagePt(p.x, p.y));
        if (pts.length === 2) page.graphics.push({ kind: "line", a: pts[0], b: pts[1] });
        else page.graphics.push({ kind: "poly", pts });
      } else if (g.kind === "rect") {
        page.graphics.push({
          kind: "rect",
          a: pagePt(g.a.x, g.a.y),
          b: pagePt(g.b.x, g.b.y),
          filled: g.filled,
        });
      } else if (g.kind === "circle") {
        const c = pagePt(g.c.x, g.c.y);
        const r = Math.round(g.r * (100 / 25.4));
        const pts: Pt[] = [];
        const steps = 24;
        for (let i = 0; i <= steps; i++) {
          const t = (Math.PI * 2 * i) / steps;
          pts.push({ x: c.x + r * Math.cos(t), y: c.y + r * Math.sin(t) });
        }
        page.graphics.push({ kind: "poly", pts });
      } else if (g.kind === "arc") {
        const poly = arcPage(g.start, g.mid, g.end);
        page.graphics.push({ kind: "poly", pts: poly });
      } else if (g.kind === "text") {
        page.graphics.push({
          kind: "text",
          at: pagePt(g.at.x, g.at.y),
          text: g.text,
          rot: g.ang,
          size: Math.max(6, Math.round(g.size * (100 / 25.4))),
        });
      }
    }

    for (const inst of file.instances) {
      const sym = lib.get(inst.libId);
      const pose = instancePose(inst.ang, inst.mirror);
      const at = pagePt(inst.at.x, inst.at.y);
      if (isPowerInst(sym, inst.ref, inst.libId)) {
        const partName = partOf(inst.libId);
        if (partName === "PWR_FLAG" || inst.value === "PWR_FLAG") continue;
        const netName = cleanLabel(inst.value || partName);
        if (!netName) continue;
        const pins = sym ? selectedPins(sym, inst.unit, inst.convert) : [];
        const pin0 = pins[0];
        const placedPin = pin0 ? placePin(pin0) : null;
        const localHot = placedPin ? placedPin.hot : { x: 0, y: 0 };
        const hot = placedPin ? addPt(at, pageOffset(localHot, pose.rot, pose.mir)) : at;
        ensureSymbol({
          kind: "global",
          name: netName,
          lib: "power",
          pins: placedPin
            ? [{ name: netName, hot: placedPin.hot, start: placedPin.start, type: 7 }]
            : [],
          geoms: sym ? selectedGeoms(sym, inst.unit, inst.convert) : arrowGeom(),
        });
        const gid = ids.identity();
        const named = fieldOffset(at, inst.valAt, inst.ang, netName);
        const fontH = Math.max(1, mmToVx(inst.valAt?.size || 1.27));
        page.syms.push({
          kind: "global",
          name: netName,
          sym: netName,
          lib: "power",
          at,
          rot: pose.rot,
          mir: pose.mir,
          id: gid.id,
          guid: gid.id,
          pinType: 7,
          hot,
          net: netName,
          text: netName,
          nameAt: named
            ? { x: at.x + named.x, y: at.y - named.y }
            : { x: at.x, y: at.y + 12 },
          nameFid: fontFid(fontH, 0),
          nameTj: 2,
          hideName: inst.hideValue,
        });
        continue;
      }
      const src: KiSymbol = sym || {
        libId: inst.libId,
        power: false,
        refPrefix: "U",
        value: inst.value,
        footprint: inst.footprint,
        hidePinNames: false,
        hidePinNumbers: false,
        props: [],
        pins: [],
        geoms: [],
        props: [],
      };
      const pkg = ensurePackage(src, inst.unit, inst.convert);
      const pack = packages.get(pkg)!;
      const id = ids.identity();
      const pins: HqPin[] = pack.pins.map((p) => {
        const hot = addPt(at, pageOffset(p.hot, pose.rot, pose.mir));
        return {
          name: p.name,
          number: p.number,
          pos: p.pos,
          type: p.type,
          localHot: p.hot,
          localStart: p.start,
          hot,
          bakedHot: bakeLocal(p.hot, pose.rot, pose.mir),
          bakedStart: bakeLocal(p.start, pose.rot, pose.mir),
          nc: noConnectAt(nc, hot),
          aliases: [],
        };
      });
      page.parts.push({
        ref: inst.ref || pack.refdes,
        value: inst.value || src.value,
        pkg,
        lib: pack.lib,
        fp: inst.footprint || pack.fp,
        at,
        rot: pose.rot,
        mir: pose.mir,
        id: id.id,
        guid: id.id,
        tlast: id.tlast,
        instName: "INST" + id.id,
        hideRef: inst.hideRef,
        hideValue: inst.hideValue,
        refOff: fieldOffset(at, inst.refAt, inst.ang, inst.ref || pack.refdes),
        valOff: fieldOffset(at, inst.valAt, inst.ang, inst.value || src.value),
        pins,
      });
    }

    const placeLabelSymbol = (
      kind: "global" | "port",
      labelText: string,
      atMm: Pt,
      ang: number,
      shape: string,
      sizeMm: number
    ) => {
      const name = cleanLabel(labelText);
      if (!name) return;
      const pose = instancePose(ang, "");
      const at = pagePt(atMm.x, atMm.y);
      const fontH = Math.max(1, mmToVx(sizeMm || 1.27));
      const id = ids.identity();
      if (kind === "global") {
        const lib = "kicad_label_" + name + shapeIndex(shape);
        ensureSymbol({
          kind,
          name,
          lib,
          pins: [{ name: "$PIN0", hot: { x: 0, y: 0 }, start: { x: 0, y: 0 }, type: 4, shape: 8 }],
          geoms: labelGeoms(shape, name),
        });
        const named = labelNameAt(at, pose.rot, name, fontH);
        page.syms.push({
          kind,
          name,
          sym: name,
          lib,
          at,
          rot: pose.rot,
          mir: pose.mir,
          id: id.id,
          guid: id.id,
          pinType: pinType(shape),
          hot: at,
          net: name,
          text: name,
          nameAt: named.at,
          nameFid: named.fid,
          nameTj: null,
          hideName: false,
        });
        return;
      }
      const shapeName = portShapeName(shape);
      ensureSymbol({
        kind: "port",
        name: shapeName,
        lib: "kicad_hier_ports",
        pins: [{ name: "$PIN0", hot: { x: 0, y: 0 }, start: { x: 0, y: 0 }, type: 4, shape: 8 }],
        geoms: hierPortGeoms(shape),
      });
      const named = hierNameAt(at, pose.rot, name, fontH);
      page.syms.push({
        kind: "port",
        name,
        sym: shapeName,
        lib: "kicad_hier_ports",
        at,
        rot: pose.rot,
        mir: pose.mir,
        id: id.id,
        guid: id.id,
        pinType: pinType(shape),
        hot: at,
        net: name,
        text: name,
        nameAt: named.at,
        nameFid: named.fid,
        nameTj: null,
        hideName: false,
      });
    };

    for (const gl of file.globalLabels) {
      if (gl.hidden) continue;
      placeLabelSymbol("global", gl.text, gl.at, gl.ang, gl.shape, gl.size);
    }
    for (const hl of file.hierLabels) {
      if (hl.hidden) continue;
      placeLabelSymbol("port", hl.text, hl.at, hl.ang, hl.shape, hl.size);
    }

    for (const sheet of file.sheets) {
      if (!sheet.file) continue;
      const childAbs = path.resolve(path.dirname(file.absPath), sheet.file);
      const cview = nameByPath.get(childAbs);
      if (!cview) continue;
      const origin = pagePt(sheet.at.x, sheet.at.y);
      const width = Math.round(sheet.size.x * (100 / 25.4));
      const height = Math.round(sheet.size.y * (100 / 25.4));
      const id = ids.identity();
      const pins: HqDrawnPin[] = sheet.pins.map((pin, i) => {
        const hot = pagePt(pin.at.x, pin.at.y);
        const name = cleanLabel(pin.name);
        return {
          name,
          hot,
          type: pinType(pin.shape),
          bus: isBusName(name),
          pos: i + 1,
          nc: noConnectAt(nc, hot),
          aliases: [],
        };
      });
      const refPage = sheet.nameAt ? pagePt(sheet.nameAt.x, sheet.nameAt.y) : origin;
      const filePage = sheet.fileAt
        ? pagePt(sheet.fileAt.x, sheet.fileAt.y)
        : { x: origin.x, y: origin.y - height };
      page.drawn.push({
        ref: sheet.name || cview,
        value: sheet.file,
        cview,
        min: origin,
        max: { x: origin.x + width, y: origin.y - height },
        refAt: { x: refPage.x, y: refPage.y + 10 },
        valAt: filePage,
        id: id.id,
        guid: id.id,
        pins,
      });
    }

    const cuts: Pt[] = file.junctions.map((p) => pagePt(p.x, p.y));
    for (const part of page.parts) for (const pin of part.pins) cuts.push(pin.hot);
    for (const sym of page.syms) cuts.push(sym.hot);
    for (const drawn of page.drawn) for (const pin of drawn.pins) cuts.push(pin.hot);

    const scalar: HqWire[] = [];
    for (const w of file.wires) scalar.push(makeWire(pagePt(w.a.x, w.a.y), pagePt(w.b.x, w.b.y), false, ids));
    for (const e of file.busEntries) {
      const a = pagePt(e.at.x, e.at.y);
      const b = pagePt(e.at.x + e.size.x, e.at.y + e.size.y);
      scalar.push(makeWire(a, b, false, ids));
    }
    const buses: HqWire[] = [];
    for (const w of file.buses) buses.push(makeWire(pagePt(w.a.x, w.a.y), pagePt(w.b.x, w.b.y), true, ids));

    page.wires = splitWires(scalar, cuts, () => ids.identity());
    page.buses = splitWires(buses, cuts, () => ids.identity());

    const pending: { name: string; at: Pt }[] = [];
    const attach = (wires: HqWire[], name: string, at: Pt): boolean => {
      for (const w of wires) {
        if (!onSegment(at, w.a, w.b)) continue;
        w.aliases.push({ name, at });
        return true;
      }
      return false;
    };
    for (const lb of file.labels) {
      if (lb.hidden) continue;
      const name = cleanLabel(lb.text);
      if (!name) continue;
      const at = pagePt(lb.at.x, lb.at.y);
      if (attach(page.buses, name, at) || attach(page.wires, name, at)) continue;
      pending.push({ name, at });
    }

    const scalarPins: Pt[] = [];
    for (const part of page.parts) {
      for (const pin of part.pins) if (!isBusName(pin.name)) scalarPins.push(pin.hot);
    }
    for (const drawn of page.drawn) {
      for (const pin of drawn.pins) if (!pin.bus) scalarPins.push(pin.hot);
    }
    for (const sym of page.syms) {
      if (!isBusName(sym.name)) scalarPins.push(sym.hot);
    }
    const pinHots = scalarPins.concat(
      page.drawn.flatMap((d) => d.pins.filter((p) => p.bus).map((p) => p.hot))
    );

    for (const item of pending) {
      const hit = nearestPin(item.at, pinHots, 2);
      if (!hit) continue;
      const k = pointKey(hit);
      for (const part of page.parts) {
        for (const pin of part.pins) if (pointKey(pin.hot) === k) pin.aliases.push(item.name);
      }
      for (const drawn of page.drawn) {
        for (const pin of drawn.pins) if (pointKey(pin.hot) === k) pin.aliases.push(item.name);
      }
    }

    addPinToPinWires(page.wires, scalarPins, false, () => ids.identity());
    const busPins: Pt[] = [];
    for (const drawn of page.drawn) for (const pin of drawn.pins) if (pin.bus) busPins.push(pin.hot);
    addPinToPinWires(page.buses, busPins, true, () => ids.identity());

    const namePins: NamePin[] = [];
    for (const sym of page.syms) namePins.push({ hot: sym.hot, role: sym.kind, name: sym.name });
    for (const part of page.parts) {
      for (const pin of part.pins) {
        for (const al of pin.aliases) namePins.push({ hot: pin.hot, role: "alias", name: al });
      }
    }
    for (const drawn of page.drawn) {
      for (const pin of drawn.pins) {
        if (pin.bus) continue;
        for (const al of pin.aliases) namePins.push({ hot: pin.hot, role: "alias", name: al });
      }
    }
    assignNetNames(page.wires, namePins);
    const busNamePins: NamePin[] = [];
    for (const drawn of page.drawn) {
      for (const pin of drawn.pins) {
        if (!pin.bus) continue;
        for (const al of pin.aliases) busNamePins.push({ hot: pin.hot, role: "alias", name: al });
      }
    }
    assignNetNames(page.buses, busNamePins);

    schematics.push({ name: schName, page });
  }

  const design: HqDesign = {
    root: nameByPath.get(path.resolve(rootFile)) || schematics[0]?.name || "SCH",
    schematics,
    packages: [...packages.values()],
    symbols: [...symbolDefs.values()],
    maxId: ids.max,
    skippedImages,
    skippedTables,
    namedNets: 0,
  };
  propagateSheetNets(design);
  design.namedNets = countNamedNets(design);
  return design;
}

function arcPage(start: Pt, mid: Pt, end: Pt): Pt[] {
  const a = pagePt(start.x, start.y);
  const b = pagePt(mid.x, mid.y);
  const c = pagePt(end.x, end.y);
  const d = 2 * (a.x * (b.y - c.y) + b.x * (c.y - a.y) + c.x * (a.y - b.y));
  if (Math.abs(d) < 1e-6) return [a, b, c];
  const a2 = a.x * a.x + a.y * a.y;
  const b2 = b.x * b.x + b.y * b.y;
  const c2 = c.x * c.x + c.y * c.y;
  const ux = (a2 * (b.y - c.y) + b2 * (c.y - a.y) + c2 * (a.y - b.y)) / d;
  const uy = (a2 * (c.x - b.x) + b2 * (a.x - c.x) + c2 * (b.x - a.x)) / d;
  const r = Math.hypot(ux - a.x, uy - a.y);
  const ang = (p: Pt) => Math.atan2(p.y - uy, p.x - ux);
  const norm = (v: number) => {
    let x = v;
    while (x <= -Math.PI) x += Math.PI * 2;
    while (x > Math.PI) x -= Math.PI * 2;
    return x;
  };
  const a0 = ang(a);
  const sweep = norm(ang(b) - a0) + norm(ang(c) - ang(b));
  const steps = Math.max(4, Math.round((Math.abs(sweep) / (Math.PI * 2)) * 24));
  const pts: Pt[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = a0 + (sweep * i) / steps;
    pts.push({ x: Math.round(ux + r * Math.cos(t)), y: Math.round(uy + r * Math.sin(t)) });
  }
  return pts;
}
