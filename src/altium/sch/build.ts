import { compileOccurrences, type HarnessMember } from "./occurrences.js";
/**
 * Convert parsed Altium `.SchDoc` project ASTs (`AltiumSchProject`) into an `HqDesign`
 * compatible with `designToHqsch` (`src/kicad/sch/writeHqsch.ts`), `loadHqschScene`
 * (`src/sch/fromHqsch.ts`), and `buildHqpcbNetlist` (`src/sch/exportHqpcbNetlist.ts`).
 */
import crypto from "node:crypto";
import path from "node:path";
import {
  addPinToPinWires,
  assignNetNames,
  countNamedNets,
  nearestPin,
  propagateSheetNets,
  splitWires,
  type NamePin,
} from "../../kicad/sch/assignNets.js";
import {
  hypot,
  IdGen,
  onSegment,
  pointKey,
  type Pt,
} from "../../kicad/sch/geom.js";
import type {
  HqDesign,
  HqDrawnPin,
  HqGeom,
  HqLibPin,
  HqPackage,
  HqPage,
  HqPart,
  HqPin,
  HqSymbolDef,
  HqViewAttr,
  HqWire,
} from "../../kicad/sch/types.js";
import type { AltiumSchProject } from "./parse.js";
import type {
  AltiumSchComponent,
  AltiumSchDoc,
  AltiumSchGeom,
  AltiumSchPort,
  AltiumSchPower,
} from "./types.js";

/** Matches `PAGE_TOP` in `src/sch/fromHqsch.ts` (`readPageFrame`). */
const HQ_PAGE_TOP = 1400;

function round3(v: number): number {
  const r = Math.round(v);
  if (Math.abs(v - r) < 1e-4) return r;
  return Math.round(v * 1000) / 1000;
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

function sanitizeIdent(raw: string, fallback = "SYM"): string {
  const s = (raw || "")
    .replace(/[^A-Za-z0-9_+\-./]/g, "_")
    .replace(/^_+/, "")
    .replace(/_+$/g, "");
  return s || fallback;
}

function isBusName(name: string): boolean {
  return name.includes("..") || name.includes("{") || name.includes("[");
}

/** Map Altium `IOTYPE` (0=Unspecified, 1=Output, 2=Input, 3=Bidirectional) -> HQSch pin type. */
function altiumIoTypeToHq(ioType: number): number {
  switch (ioType) {
    case 1:
      return 2; // output
    case 2:
      return 0; // input
    case 3:
      return 1; // bidirectional
    default:
      return 4; // passive
  }
}

function fontFid(height: number, esc = 0): number {
  const h = Math.max(1, Math.round(height));
  if (esc === 900) return h <= 5 ? 8 : 9;
  if (esc === 2700) return h <= 5 ? 6 : 7;
  if (h <= 5) return 2;
  if (h <= 6) return 3;
  if (h <= 7) return 4;
  if (h <= 8) return 5;
  return 1;
}

/** Estimate required page bounds so all schematic content fits inside `sizeinfo` frame. */
function computePageBounds(doc: AltiumSchDoc): { width: number; height: number } {
  let maxX = doc.sheet.width;
  let maxY = doc.sheet.height;
  const expand = (p: Pt) => {
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  };
  for (const w of doc.wires) {
    expand(w.a);
    expand(w.b);
  }
  for (const b of doc.buses) {
    expand(b.a);
    expand(b.b);
  }
  for (const h of doc.harnessWires) {
    expand(h.a);
    expand(h.b);
  }
  for (const c of doc.components) {
    expand(c.at);
    for (const p of c.pins) {
      expand(p.start);
      expand(p.hot);
    }
  }
  for (const s of doc.sheetSymbols) {
    expand({ x: s.at.x + s.xSize, y: s.at.y });
  }
  return {
    width: Math.max(doc.sheet.width, Math.ceil(maxX / 10) * 10),
    height: Math.max(doc.sheet.height, Math.ceil(maxY / 10) * 10),
  };
}

/** Tessellate an Altium arc (CCW degrees in Y-up coordinates) into points. */
function tessellateAltiumArc(
  c: Pt,
  rx: number,
  ry: number,
  startAngle: number,
  endAngle: number
): Pt[] {
  let sweep = endAngle - startAngle;
  while (sweep < 0) sweep += 360;
  if (Math.abs(sweep) < 1e-4) sweep = 360;
  const steps = Math.max(6, Math.min(48, Math.round((sweep / 360) * 32)));
  const pts: Pt[] = [];
  for (let i = 0; i <= steps; i++) {
    const rad = ((startAngle + (sweep * i) / steps) * Math.PI) / 180;
    pts.push({
      x: round3(c.x + rx * Math.cos(rad)),
      y: round3(c.y + ry * Math.sin(rad)),
    });
  }
  return pts;
}

/** Convert an Altium graphic (in Altium Y-up sheet coordinates) into symbol-local Y-down `HqGeom`. */
function toLocalGeom(
  g: AltiumSchGeom,
  at: Pt,
  toPage: (p: Pt) => Pt
): HqGeom | null {
  const loc = (p: Pt): Pt => {
    const pp = toPage(p);
    return { x: round3(pp.x - at.x), y: round3(at.y - pp.y) };
  };

  if (g.kind === "line") {
    return { kind: "line", a: loc(g.a), b: loc(g.b) };
  }
  if (g.kind === "rect") {
    return { kind: "rect", a: loc(g.a), b: loc(g.b), filled: g.filled };
  }
  if (g.kind === "poly") {
    const pts = g.pts.map(loc);
    if (pts.length === 2 && !g.filled) return { kind: "line", a: pts[0]!, b: pts[1]! };
    if (g.closed && pts.length >= 3) {
      const first = pts[0]!;
      const last = pts[pts.length - 1]!;
      if (hypot(first, last) > 0.01) pts.push({ ...first });
    }
    return { kind: "poly", pts, filled: g.filled };
  }
  if (g.kind === "ellipse") {
    const c = loc(g.c);
    return {
      kind: "ellipse",
      a: { x: round3(c.x - g.rx), y: round3(c.y - g.ry) },
      b: { x: round3(c.x + g.rx), y: round3(c.y + g.ry) },
    };
  }
  if (g.kind === "arc") {
    const pts = tessellateAltiumArc(g.c, g.rx, g.ry, g.startAngle, g.endAngle).map(loc);
    if (pts.length < 2) return null;
    return { kind: "poly", pts, filled: false };
  }
  if (g.kind === "text") {
    return {
      kind: "text",
      at: loc(g.at),
      text: g.text,
      size: Math.max(5, Math.round(g.size * 0.7)),
    };
  }
  return null;
}

/** Convert an Altium graphic into page-level `HqPage["graphics"]` entries (Y-up page coords). */
function appendPageGeom(
  target: HqPage["graphics"],
  g: AltiumSchGeom,
  toPage: (p: Pt) => Pt
): void {
  if (g.kind === "line") {
    target.push({ kind: "line", a: toPage(g.a), b: toPage(g.b) });
    return;
  }
  if (g.kind === "rect") {
    target.push({ kind: "rect", a: toPage(g.a), b: toPage(g.b), filled: g.filled });
    return;
  }
  if (g.kind === "poly") {
    const pts = g.pts.map(toPage);
    if (pts.length < 2) return;
    if (pts.length === 2 && !g.closed) {
      target.push({ kind: "line", a: pts[0]!, b: pts[1]! });
      return;
    }
    if (g.closed && pts.length >= 3 && hypot(pts[0]!, pts[pts.length - 1]!) > 0.01) {
      pts.push({ ...pts[0]! });
    }
    target.push({ kind: "poly", pts });
    return;
  }
  if (g.kind === "ellipse") {
    const pts = tessellateAltiumArc(g.c, g.rx, g.ry, 0, 360).map(toPage);
    if (pts.length >= 2) target.push({ kind: "poly", pts });
    return;
  }
  if (g.kind === "arc") {
    const pts = tessellateAltiumArc(g.c, g.rx, g.ry, g.startAngle, g.endAngle).map(toPage);
    if (pts.length >= 2) target.push({ kind: "poly", pts });
    return;
  }
  if (g.kind === "text") {
    // Multi-line TextFrames emit one textinst per line, stepping down in Y-up space.
    const lines = g.text.split(/\r?\n/);
    const size = Math.max(5, Math.round(g.size * 0.7));
    const base = toPage(g.at);
    const step = Math.max(10, size + 4);
    lines.forEach((line, idx) => {
      const s = line.trimEnd();
      if (!s) return;
      target.push({
        kind: "text",
        at: { x: base.x, y: round3(base.y - idx * step) },
        text: s,
        rot: g.orientation,
        size,
      });
    });
  }
}

/** Rotate a point `(x, y)` in symbol-local Y-down space according to Altium orientation (0..3). */
function rotPowerLocal(p: Pt, ori: number): Pt {
  // Base power symbol extends along +X (ori=0, Right) in Y-down local space.
  // ori=0 (+X right), ori=1 (+Y up => -Y in Y-down), ori=2 (-X left), ori=3 (-Y down => +Y in Y-down)
  const o = ((ori % 4) + 4) % 4;
  if (o === 0) return { x: round3(p.x), y: round3(p.y) };
  if (o === 1) return { x: round3(p.y), y: round3(-p.x) };
  if (o === 2) return { x: round3(-p.x), y: round3(-p.y) };
  return { x: round3(-p.y), y: round3(p.x) };
}

/**
 * Vector geometry for Altium Power Objects (`RECORD=17`), rooted at hot `(0, 0)`
 * and extending outward along `orientation` (0:+X, 1:+Y, 2:-X, 3:-Y).
 */
function powerSymbolGeoms(style: number, orientation: number): HqGeom[] {
  const rp = (x: number, y: number) => rotPowerLocal({ x, y }, orientation);
  const seg = (x1: number, y1: number, x2: number, y2: number): HqGeom => ({
    kind: "line",
    a: rp(x1, y1),
    b: rp(x2, y2),
  });

  // Style 0 = Circle
  if (style === 0) {
    const c = rp(8, 0);
    const r = 3;
    return [
      seg(0, 0, 5, 0),
      { kind: "ellipse", a: { x: round3(c.x - r), y: round3(c.y - r) }, b: { x: round3(c.x + r), y: round3(c.y + r) } },
    ];
  }
  // Style 1 / 7 = Arrow
  if (style === 1 || style === 7) {
    return [
      seg(0, 0, 10, 0),
      { kind: "poly", pts: [rp(10, 0), rp(5, -4), rp(5, 4), rp(10, 0)], filled: false },
    ];
  }
  // Style 2 / 10 = Bar
  if (style === 2 || style === 10) {
    return [seg(0, 0, 10, 0), seg(10, -6, 10, 6)];
  }
  // Style 4 / 8 = Power Ground (3 parallel bars)
  if (style === 4 || style === 8) {
    return [
      seg(0, 0, 10, 0),
      seg(10, -8, 10, 8),
      seg(13, -5, 13, 5),
      seg(16, -2, 16, 2),
    ];
  }
  // Style 5 = Signal Ground (triangle)
  if (style === 5) {
    return [
      seg(0, 0, 10, 0),
      { kind: "poly", pts: [rp(10, -7), rp(10, 7), rp(17, 0), rp(10, -7)], filled: false },
    ];
  }
  // Style 6 / 9 = Earth (rake)
  if (style === 6 || style === 9) {
    return [
      seg(0, 0, 10, 0),
      seg(10, -7, 10, 7),
      seg(10, -7, 15, -4),
      seg(10, 0, 15, 3),
      seg(10, 7, 15, 10),
    ];
  }
  // Default / Style 3 (Wave) -> Bar
  return [seg(0, 0, 10, 0), seg(10, -5, 10, 5)];
}

function powerLabelAt(at: Pt, orientation: number, text: string): Pt {
  const o = ((orientation % 4) + 4) % 4;
  const halfW = Math.max(text.length, 1) * 2.5;
  if (o === 0) return { x: round3(at.x + 14 + halfW), y: round3(at.y + 4) };
  if (o === 1) return { x: at.x, y: round3(at.y + 18) };
  if (o === 2) return { x: round3(at.x - 14 - halfW), y: round3(at.y + 4) };
  return { x: at.x, y: round3(at.y - 16) };
}

function makeWire(a: Pt, b: Pt, bus: boolean, ids: IdGen): HqWire {
  const id = ids.identity();
  return { id: id.id, tlast: id.tlast, nm: id.nm, a, b, bus, aliases: [] };
}

function pointTouchesAnySegment(p: Pt, segs: { a: Pt; b: Pt }[], eps = 1): boolean {
  for (const s of segs) {
    if (onSegment(p, s.a, s.b, eps)) return true;
  }
  return false;
}

/**
 * Determine electrical connection endpoint and local Y-down outline for an Altium Port (`RECORD=18`).
 */
function buildAltiumPortGeometry(
  port: AltiumSchPort,
  toPage: (p: Pt) => Pt,
  allSegs: { a: Pt; b: Pt }[]
): { hot: Pt; geoms: HqGeom[]; nameAt: Pt; symKey: string } {
  const p0 = toPage(port.at);
  const w = Math.max(10, port.width || 40);
  const h = Math.max(6, port.height || 10);
  const halfH = h / 2;
  const vertical = port.style >= 4;

  let hot: Pt;
  let boxMinX: number;
  let boxMaxX: number;
  let boxMinY: number;
  let boxMaxY: number;

  if (!vertical) {
    // Horizontal port spans [p0.x, p0.x + w] centered vertically at p0.y
    const leftEnd = p0;
    const rightEnd = { x: round3(p0.x + w), y: p0.y };
    const touchesLeft = pointTouchesAnySegment(leftEnd, allSegs);
    const touchesRight = pointTouchesAnySegment(rightEnd, allSegs);
    if (touchesRight && !touchesLeft) hot = rightEnd;
    else if (touchesLeft && !touchesRight) hot = leftEnd;
    else hot = port.style === 2 ? leftEnd : rightEnd;

    boxMinX = p0.x;
    boxMaxX = p0.x + w;
    boxMinY = p0.y - halfH;
    boxMaxY = p0.y + halfH;
  } else {
    // Vertical port spans [p0.y, p0.y + w] centered horizontally at p0.x
    const botEnd = p0;
    const topEnd = { x: p0.x, y: round3(p0.y + w) };
    const downEnd = { x: p0.x, y: round3(p0.y - w) };
    if (pointTouchesAnySegment(topEnd, allSegs)) {
      hot = topEnd;
      boxMinY = p0.y;
      boxMaxY = p0.y + w;
    } else if (pointTouchesAnySegment(downEnd, allSegs)) {
      hot = downEnd;
      boxMinY = p0.y - w;
      boxMaxY = p0.y;
    } else {
      hot = botEnd;
      boxMinY = p0.y;
      boxMaxY = p0.y + w;
    }
    boxMinX = p0.x - halfH;
    boxMaxX = p0.x + halfH;
  }

  const loc = (x: number, y: number): Pt => ({
    x: round3(x - hot.x),
    y: round3(hot.y - y),
  });

  // Build crisp chamfered port outline in symbol-local Y-down coordinates
  const tip = Math.min(halfH, Math.max(3, w * 0.15));
  let pts: Pt[];
  if (!vertical) {
    const midY = (boxMinY + boxMaxY) / 2;
    const leftTip = port.style === 1 || port.style === 3;
    const rightTip = port.style === 2 || port.style === 3;
    pts = [];
    if (leftTip) {
      pts.push(loc(boxMinX, midY));
      pts.push(loc(boxMinX + tip, boxMaxY));
    } else {
      pts.push(loc(boxMinX, boxMinY));
      pts.push(loc(boxMinX, boxMaxY));
    }
    if (rightTip) {
      pts.push(loc(boxMaxX - tip, boxMaxY));
      pts.push(loc(boxMaxX, midY));
      pts.push(loc(boxMaxX - tip, boxMinY));
    } else {
      pts.push(loc(boxMaxX, boxMaxY));
      pts.push(loc(boxMaxX, boxMinY));
    }
    if (leftTip) {
      pts.push(loc(boxMinX + tip, boxMinY));
    }
    pts.push(pts[0]!);
  } else {
    const midX = (boxMinX + boxMaxX) / 2;
    const topTip = port.style === 5 || port.style === 7;
    const botTip = port.style === 6 || port.style === 7;
    pts = [];
    if (botTip) {
      pts.push(loc(midX, boxMinY));
      pts.push(loc(boxMaxX, boxMinY + tip));
    } else {
      pts.push(loc(boxMinX, boxMinY));
      pts.push(loc(boxMaxX, boxMinY));
    }
    if (topTip) {
      pts.push(loc(boxMaxX, boxMaxY - tip));
      pts.push(loc(midX, boxMaxY));
      pts.push(loc(boxMinX, boxMaxY - tip));
    } else {
      pts.push(loc(boxMaxX, boxMaxY));
      pts.push(loc(boxMinX, boxMaxY));
    }
    if (botTip) {
      pts.push(loc(boxMinX, boxMinY + tip));
    }
    pts.push(pts[0]!);
  }

  const geoms: HqGeom[] = [{ kind: "poly", pts, filled: false }];
  const nameAt: Pt = {
    x: round3((boxMinX + boxMaxX) / 2),
    y: round3((boxMinY + boxMaxY) / 2 + 4),
  };
  const sig = crypto
    .createHash("sha1")
    .update(JSON.stringify({ style: port.style, pts }))
    .digest("hex")
    .slice(0, 8);
  return {
    hot,
    geoms,
    nameAt,
    symKey: `AD_PORT_${port.style}_${sig}`,
  };
}

function sheetEntryHot(
  tl: Pt,
  xSize: number,
  ySize: number,
  side: number,
  distanceFromTop: number
): Pt {
  const d = round3(distanceFromTop * 10);
  if (side === 1) return { x: round3(tl.x + xSize), y: round3(tl.y - d) }; // Right
  if (side === 2) return { x: round3(tl.x + d), y: tl.y }; // Top
  if (side === 3) return { x: round3(tl.x + d), y: round3(tl.y - ySize) }; // Bottom
  return { x: tl.x, y: round3(tl.y - d) }; // Left (default 0)
}

function noConnectAt(hots: Pt[], pt: Pt): boolean {
  const k = pointKey(pt);
  return hots.some((p) => pointKey(p) === k);
}

/**
 * Compute per-pin `numAt` in symbol-local Y-down coordinates for `nview`.
 */
function pinNumAtLocal(hot: Pt, start: Pt, orientation: number, numText: string): Pt {
  const mid = { x: (hot.x + start.x) / 2, y: (hot.y + start.y) / 2 };
  const n = numText.length;
  if (orientation === 0 || orientation === 2) {
    return { x: round3(mid.x - n * 1.5), y: round3(mid.y - 6) };
  }
  return { x: round3(mid.x - 6), y: round3(mid.y - n * 2) };
}

/**
 * Convert an `AltiumSchProject` into a complete `HqDesign` ready for `designToHqsch`.
 */
export function buildHqDesignFromAltium(project: AltiumSchProject): HqDesign {
  const ids = new IdGen();
  const usedSchNames = new Set<string>();
  const nameByPath = new Map<string, string>();
  for (const doc of project.docs) {
    const stem = path.basename(doc.absPath, path.extname(doc.absPath));
    nameByPath.set(doc.absPath, schIdent(stem, usedSchNames));
  }

  const packages = new Map<string, HqPackage>();
  const pkgNameBySignature = new Map<string, string>();
  const pkgVariantCounts = new Map<string, number>();
  const symbolDefs = new Map<string, HqSymbolDef>();

  const ensureSymbol = (def: HqSymbolDef) => {
    const key = def.kind + ":" + def.lib + ":" + def.name;
    if (!symbolDefs.has(key)) symbolDefs.set(key, def);
  };

  const ensurePackageForComponent = (
    comp: AltiumSchComponent,
    at: Pt,
    toPage: (p: Pt) => Pt
  ): HqPackage => {
    const visiblePins = comp.pins.filter((p) => !p.hidden);
    const toLocal = (p: Pt): Pt => {
      const pp = toPage(p);
      return { x: round3(pp.x - at.x), y: round3(at.y - pp.y) };
    };

    const libPins: HqLibPin[] = visiblePins.map((p, i) => {
      const hot = toLocal(p.hot);
      const start = toLocal(p.start);
      const number = p.number || String(i + 1);
      return {
        name: p.name || " ",
        number,
        pos: i + 1,
        type: p.electrical,
        hot,
        start,
        numAt: pinNumAtLocal(hot, start, p.orientation, number),
      };
    });

    const geoms: HqGeom[] = [];
    for (const g of comp.geoms) {
      const lg = toLocalGeom(g, at, toPage);
      if (lg) geoms.push(lg);
    }
    if (!geoms.length && !libPins.length) {
      geoms.push({
        kind: "rect",
        a: { x: -10, y: -10 },
        b: { x: 10, y: 10 },
        filled: false,
      });
    }

    const hidePinNames =
      visiblePins.length > 0 && visiblePins.every((p) => !p.showName);
    const hidePinNumbers =
      visiblePins.length > 0 && visiblePins.every((p) => !p.showNumber);

    const baseName = sanitizeIdent(
      comp.partCount > 1
        ? `${comp.libRef}_P${comp.currentPartId}`
        : comp.libRef,
      "AD_PART"
    );

    const sig = crypto
      .createHash("sha1")
      .update(
        JSON.stringify({
          baseName,
          fp: comp.footprint,
          hidePinNames,
          hidePinNumbers,
          pins: libPins.map((p) => [p.name, p.number, p.type, p.hot, p.start]),
          geoms,
        })
      )
      .digest("hex");

    const existingName = pkgNameBySignature.get(sig);
    if (existingName) {
      return packages.get(existingName)!;
    }

    const count = (pkgVariantCounts.get(baseName) ?? 0) + 1;
    pkgVariantCounts.set(baseName, count);
    let pkgName = count === 1 ? baseName : `${baseName}_V${count}`;
    while (packages.has(pkgName)) {
      pkgName += "_";
    }

    const refPrefix = (comp.ref || "U").replace(/[0-9?]+$/, "") || "U";
    const attrs: HqViewAttr[] = [];
    if (comp.description) {
      attrs.push({ key: "Description", value: comp.description, dt: 0 });
    }
    if (comp.footprint) {
      attrs.push({ key: "pcbFootprint", value: comp.footprint, dt: 0 });
    }
    for (const p of comp.params) {
      const k = p.name.trim();
      const v = p.value.trim();
      if (!k || !v || v === "*") continue;
      const kl = k.toLowerCase();
      if (kl === "value" || kl === "comment" || kl === "description") continue;
      if (
        kl === "mpn" ||
        kl === "manufacturer" ||
        kl === "part number" ||
        kl === "manufacturer part number" ||
        kl === "datasheet" ||
        kl === "componentlink1url"
      ) {
        const mappedKey =
          kl === "componentlink1url"
            ? "Datasheet"
            : kl === "manufacturer part number" || kl === "part number"
              ? "MPN"
              : k;
        if (!attrs.some((a) => a.key.toLowerCase() === mappedKey.toLowerCase())) {
          attrs.push({ key: mappedKey, value: v, dt: 0 });
        }
      }
    }

    const pkg: HqPackage = {
      name: pkgName,
      lib: sanitizeIdent(comp.sourceLib || "altium", "altium"),
      refdes: refPrefix,
      fp: comp.footprint,
      hidePinNames,
      hidePinNumbers,
      pins: libPins,
      geoms,
      ...(attrs.length ? { attrs } : {}),
    };
    packages.set(pkgName, pkg);
    pkgNameBySignature.set(sig, pkgName);
    return pkg;
  };

  const members = new Map<HqPage, HarnessMember[]>();
  let skippedImages = 0;
  const schematics: HqDesign["schematics"] = [];

  for (const doc of project.docs) {
    skippedImages += doc.skippedImages;
    const schName = nameByPath.get(doc.absPath) || "SCH";
    const bounds = computePageBounds(doc);
    const yShift = HQ_PAGE_TOP - bounds.height;
    const toPage = (p: Pt): Pt => ({
      x: round3(p.x),
      y: round3(p.y + yShift),
    });

    const page: HqPage = {
      name: "PAGE1",
      bitmaps: doc.images?.map(({a, b, b64}) => ({ a: toPage(a), b: toPage(b), b64 })),
      paper: doc.sheet.paper,
      metric: 1,
      p2p: 2540,
      w: Math.round(bounds.width * 254),
      h: Math.round(bounds.height * 254),
      wires: [],
      buses: [],
      parts: [],
      syms: [],
      drawn: [],
      graphics: [],
    };

    const nc = doc.noConnects.map(toPage);

    // 1) Page-level graphics & template titleblock graphics
    for (const g of doc.graphics) {
      appendPageGeom(page.graphics, g, toPage);
    }

    // 2) Pre-compute page wire/bus/harness segments for port & sheet-entry touch detection
    const pageWireSegs = doc.wires.map((w) => ({ a: toPage(w.a), b: toPage(w.b) }));
    const pageBusSegs = doc.buses.map((w) => ({ a: toPage(w.a), b: toPage(w.b) }));
    const pageHarnessSegs = doc.harnessWires.map((w) => ({
      a: toPage(w.a),
      b: toPage(w.b),
    }));
    const allLineSegs = pageWireSegs.concat(pageBusSegs, pageHarnessSegs);

    // 3) Components -> HqPart
    const refCounts = new Map<string, number>();
    for (const c of doc.components) {
      const r = c.ref.trim();
      refCounts.set(r, (refCounts.get(r) ?? 0) + 1);
    }

    for (const comp of doc.components) {
      const at = toPage(comp.at);
      const pack = ensurePackageForComponent(comp, at, toPage);
      const id = ids.identity();
      const visiblePins = comp.pins.filter((p) => !p.hidden);

      const pins: HqPin[] = visiblePins.map((p, i) => {
        const libPin = pack.pins[i]!;
        const hot = toPage(p.hot);
        const start = toPage(p.start);
        return {
          name: libPin.name,
          number: libPin.number,
          pos: libPin.pos,
          type: libPin.type,
          localHot: libPin.hot,
          localStart: libPin.start,
          hot,
          // `exportHqpcbNetlist.ts` computes `at + bakedHot` (Y-up delta)
          bakedHot: { x: round3(hot.x - at.x), y: round3(hot.y - at.y) },
          bakedStart: { x: round3(start.x - at.x), y: round3(start.y - at.y) },
          nc: noConnectAt(nc, hot),
          aliases: [],
        };
      });

      const baseRef = comp.ref.trim() || pack.refdes;
      const isMultiPlaced = comp.partCount > 1 || (refCounts.get(baseRef) ?? 0) > 1;
      const partRef =
        isMultiPlaced && !/-[0-9A-Za-z]$/.test(baseRef)
          ? `${baseRef}-${comp.currentPartId}`
          : baseRef;

      const attrOffset = (pos: Pt | null, text: string, fontSize: number): Pt | null => {
        if (!pos) return null;
        const fh = Math.max(5, fontSize * 0.7);
        const halfW = Math.max(text.length, 1) * 2.2;
        const pagePos = toPage({ x: pos.x + halfW, y: pos.y + fh * 0.9 });
        return {
          x: round3(pagePos.x - at.x),
          y: round3(at.y - pagePos.y),
        };
      };

      const part: HqPart = {
        ref: partRef,
        value: comp.value,
        pkg: pack.name,
        lib: pack.lib,
        fp: comp.footprint || pack.fp,
        at,
        rot: 0,
        mir: 0,
        id: id.id,
        guid: id.id,
        tlast: id.tlast,
        instName: "INST" + id.id,
        hideRef: comp.hideRef,
        hideValue: comp.hideValue,
        refOff: attrOffset(comp.refAt, partRef, comp.refFontSize),
        valOff: attrOffset(comp.valAt, comp.value, comp.valFontSize),
        pins,
      };
      page.parts.push(part);
    }

    // 4) Power Objects (RECORD=17) -> global symbols
    for (const pwr of doc.powerObjects) {
      const at = toPage(pwr.at);
      const symName = `AD_PWR_S${pwr.style}_O${((pwr.orientation % 4) + 4) % 4}`;
      ensureSymbol({
        kind: "global",
        name: symName,
        lib: "power",
        pins: [],
        geoms: powerSymbolGeoms(pwr.style, pwr.orientation),
      });
      const gid = ids.identity();
      page.syms.push({
        kind: "global",
        name: pwr.text,
        sym: symName,
        lib: "power",
        at,
        rot: 0,
        mir: 0,
        id: gid.id,
        guid: gid.id,
        pinType: 7,
        hot: at,
        net: pwr.text,
        text: pwr.text,
        nameAt: powerLabelAt(at, pwr.orientation, pwr.text),
        nameFid: fontFid(6, 0),
        nameTj: 2,
        hideName: !pwr.showNetName,
      });
    }

    // 5) Ports (RECORD=18) -> port symbols
    for (const port of doc.ports) {
      const built = buildAltiumPortGeometry(port, toPage, allLineSegs);
      ensureSymbol({
        kind: "port",
        name: built.symKey,
        lib: "altium_ports",
        pins: [],
        geoms: built.geoms,
      });
      const pid = ids.identity();
      page.syms.push({
        kind: "port",
        name: port.name,
        sym: built.symKey,
        lib: "altium_ports",
        at: built.hot,
        rot: 0,
        mir: 0,
        id: pid.id,
        guid: pid.id,
        pinType: altiumIoTypeToHq(port.ioType),
        hot: built.hot,
        net: port.name,
        text: port.name,
        nameAt: built.nameAt,
        nameFid: fontFid(6, 0),
        nameTj: 2,
        hideName: false,
      });
    }

    // 6) Off-Sheet Connectors (RECORD=213) -> offpage symbols
    for (const off of doc.offSheets) {
      const at = toPage(off.at);
      const dir = off.style === 1 ? -1 : 1;
      const symName = off.style === 1 ? "AD_OFFSHEET_L" : "AD_OFFSHEET_R";
      ensureSymbol({
        kind: "offpage",
        name: symName,
        lib: "altium_offsheet",
        pins: [],
        geoms: [
          {
            kind: "poly",
            pts: [
              { x: 0, y: 0 },
              { x: dir * 6, y: -4 },
              { x: dir * 12, y: -4 },
              { x: dir * 12, y: 4 },
              { x: dir * 6, y: 4 },
              { x: 0, y: 0 },
            ],
            filled: false,
          },
        ],
      });
      const oid = ids.identity();
      page.syms.push({
        kind: "offpage",
        name: off.name,
        sym: symName,
        lib: "altium_offsheet",
        at,
        rot: 0,
        mir: 0,
        id: oid.id,
        guid: oid.id,
        pinType: 4,
        hot: at,
        net: off.name,
        text: off.name,
        nameAt: { x: round3(at.x + dir * 16), y: round3(at.y + 4) },
        nameFid: fontFid(6, 0),
        nameTj: null,
        hideName: false,
      });
    }

    // 7) Sheet Symbols (RECORD=15) -> drawn hierarchical blocks
    const usedDrawnRefs = new Set<string>();
    doc.sheetSymbols.forEach((sym, symIdx) => {
      const childAbs = project.resolvedSheets.get(`${doc.absPath}::${symIdx}`);
      const cview = (childAbs && nameByPath.get(childAbs)) || "";
      const tl = toPage(sym.at);
      const br: Pt = { x: round3(tl.x + sym.xSize), y: round3(tl.y - sym.ySize) };

      let ref = sym.name || cview || sym.fileName || "SUBSHEET";
      if (usedDrawnRefs.has(ref)) {
        let n = 2;
        while (usedDrawnRefs.has(`${ref}_${n}`)) n++;
        ref = `${ref}_${n}`;
      }
      usedDrawnRefs.add(ref);

      const id = ids.identity();
      const pins: HqDrawnPin[] = sym.entries.map((entry, idx) => {
        const hot = sheetEntryHot(tl, sym.xSize, sym.ySize, entry.side, entry.distanceFromTop);
        const bus =
          Boolean(entry.harnessType) ||
          isBusName(entry.name) ||
          pointTouchesAnySegment(hot, pageHarnessSegs) ||
          pointTouchesAnySegment(hot, pageBusSegs);
        return {
          name: entry.name,
          hot,
          type: altiumIoTypeToHq(entry.ioType),
          bus,
          pos: idx + 1,
          nc: noConnectAt(nc, hot),
          aliases: [],
        };
      });

      const refAt = sym.nameAt ? toPage(sym.nameAt) : { x: tl.x, y: round3(tl.y + 10) };
      const valAt = { x: tl.x, y: round3(br.y - 2) };
      page.drawn.push({
        ref,
        value: sym.fileName || cview,
        cview,
        min: tl,
        max: br,
        refAt: { x: refAt.x, y: round3(Math.max(refAt.y + 4, tl.y + 12)) },
        valAt,
        id: id.id,
        guid: id.id,
        pins,
      });
    });

    // 8) Harness Connectors (RECORD=215/216/217) -> page graphics + cut points
    const harnessPoints: Pt[] = [];
    const terminals: HarnessMember[] = [];
    members.set(page, terminals);
    for (const hc of doc.harnessConnectors) {
      const tl = toPage(hc.at);
      const br: Pt = { x: round3(tl.x + hc.xSize), y: round3(tl.y - hc.ySize) };
      page.graphics.push({ kind: "rect", a: tl, b: br, filled: false });
      const pri =
        hc.side === 1
          ? { x: br.x, y: round3(tl.y - hc.primaryPos) }
          : { x: tl.x, y: round3(tl.y - hc.primaryPos) };
      harnessPoints.push(pri);
      if (hc.typeName && !hc.hideType) {
        const ta = hc.typeAt ? toPage(hc.typeAt) : { x: tl.x, y: round3(tl.y + 4) };
        page.graphics.push({ kind: "text", at: ta, text: hc.typeName, rot: 0, size: 6 });
      }
      for (const ent of hc.entries) {
        const ep = sheetEntryHot(tl, hc.xSize, hc.ySize, ent.side, ent.distanceFromTop);
        harnessPoints.push(ep);
        if (ent.name) {
          terminals.push({primary: pri, terminal: ep, type: hc.typeName, name: ent.name});
          const estW = Math.max(ent.name.length * 5.2 + 4, 18);
          const tx =
            ent.side === 1
              ? Math.max(tl.x + 3, round3(ep.x - estW))
              : round3(ep.x + 4);
          page.graphics.push({
            kind: "text",
            at: { x: tx, y: round3(ep.y - 2) },
            text: ent.name,
            rot: 0,
            size: 6,
          });
        }
      }
    }

    // 9) Wires, Buses, Bus Entries, Signal Harnesses, Junctions, Net Labels -> Net assignment
    const cuts: Pt[] = doc.junctions.map(toPage);
    for (const part of page.parts) for (const pin of part.pins) cuts.push(pin.hot);
    for (const sym of page.syms) cuts.push(sym.hot);
    for (const drawn of page.drawn) for (const pin of drawn.pins) cuts.push(pin.hot);
    for (const hp of harnessPoints) cuts.push(hp);

    const scalar: HqWire[] = [];
    for (const w of pageWireSegs) scalar.push(makeWire(w.a, w.b, false, ids));
    for (const e of doc.busEntries) {
      scalar.push(makeWire(toPage(e.a), toPage(e.b), false, ids));
    }

    const buses: HqWire[] = [];
    for (const b of pageBusSegs) buses.push(makeWire(b.a, b.b, true, ids));
    for (const h of pageHarnessSegs) buses.push(makeWire(h.a, h.b, true, ids));

    page.wires = splitWires(scalar, cuts, () => ids.identity());
    page.buses = splitWires(buses, cuts, () => ids.identity());

    const pendingLabels: { name: string; at: Pt }[] = [];
    const attach = (wires: HqWire[], name: string, at: Pt, eps = 0.75): boolean => {
      for (const w of wires) {
        if (!onSegment(at, w.a, w.b, eps)) continue;
        w.aliases.push({ name, at });
        return true;
      }
      return false;
    };

    for (const lb of doc.netLabels) {
      if (lb.hidden || !lb.text) continue;
      const at = toPage(lb.at);
      if (
        attach(page.buses, lb.text, at, 0.75) ||
        attach(page.wires, lb.text, at, 0.75) ||
        attach(page.wires, lb.text, at, 2.0) ||
        attach(page.buses, lb.text, at, 2.0)
      ) {
        continue;
      }
      pendingLabels.push({ name: lb.text, at });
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

    for (const item of pendingLabels) {
      const hit = nearestPin(item.at, pinHots, 2.5);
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
    for (const drawn of page.drawn) {
      for (const pin of drawn.pins) if (pin.bus) busPins.push(pin.hot);
    }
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
    for (const sym of page.syms) {
      if (sym.kind === "port") busNamePins.push({ hot: sym.hot, role: "port", name: sym.name });
    }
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
    singlePinNets: project.singlePinNets,
    root: nameByPath.get(project.rootPath) || schematics[0]?.name || "SCH",
    schematics,
    packages: [...packages.values()],
    symbols: [...symbolDefs.values()],
    maxId: ids.max,
    skippedImages,
    skippedTables: 0,
    namedNets: 0,
  };
  propagateSheetNets(design);
  compileOccurrences(project, design, members);
  design.namedNets = countNamedNets(design);
  return design;
}
