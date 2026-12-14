import { embeddedBitmaps } from "./images.js";
/**
 * Altium Designer `.SchDoc` and `.PrjPcb` semantic parser.
 * Converts decoded `FileHeader` + `Additional` records into structured `AltiumSchDoc` ASTs
 * and resolves multi-sheet hierarchical projects (including `Managed/Sheets/<GUID>/`).
 */
import fs from "node:fs";
import path from "node:path";
import type { Pt } from "../../kicad/sch/geom.js";
import {
  isAltiumPrjPcb,
  parsePrjPcbSchDocs,
  readAltiumSchStreams,
} from "./decode.js";
import type {
  AltiumSchComponent,
  AltiumSchDoc,
  AltiumSchFont,
  AltiumSchGeom,
  AltiumSchHarnessConnector,
  AltiumSchHarnessEntry,
  AltiumSchNetLabel,
  AltiumSchOffSheet,
  AltiumSchParam,
  AltiumSchPin,
  AltiumSchPort,
  AltiumSchPower,
  AltiumSchRecord,
  AltiumSchSheetEntry,
  AltiumSchSheetInfo,
  AltiumSchSheetSymbol,
} from "./types.js";

/** Standard Altium `SHEETSTYLE` sizes in 10-mil DXP units (Landscape: [width, height]). */
const ALTIUM_SHEET_STYLES: Record<number, { paper: string; w: number; h: number }> = {
  0: { paper: "A4", w: 1150, h: 760 },
  1: { paper: "A3", w: 1550, h: 1110 },
  2: { paper: "A2", w: 2230, h: 1570 },
  3: { paper: "A1", w: 3150, h: 2230 },
  4: { paper: "A0", w: 4460, h: 3150 },
  5: { paper: "A", w: 950, h: 750 },
  6: { paper: "B", w: 1500, h: 950 },
  7: { paper: "C", w: 2000, h: 1500 },
  8: { paper: "D", w: 3200, h: 2000 },
  9: { paper: "E", w: 4200, h: 3200 },
  10: { paper: "A", w: 990, h: 790 },
  11: { paper: "B", w: 1540, h: 990 },
  12: { paper: "C", w: 2060, h: 1560 },
  13: { paper: "D", w: 3260, h: 2060 },
  14: { paper: "E", w: 4280, h: 3280 },
  15: { paper: "Letter", w: 1100, h: 850 },
  16: { paper: "Legal", w: 1400, h: 850 },
  17: { paper: "Tabloid", w: 1700, h: 1100 },
};

function str(rec: AltiumSchRecord, key: string, def = ""): string {
  return rec.get(key) ?? def;
}

function num(rec: AltiumSchRecord, key: string, def = 0): number {
  const raw = rec.get(key);
  if (raw == null || raw === "") return def;
  const v = Number(raw);
  return Number.isFinite(v) ? v : def;
}

function bool(rec: AltiumSchRecord, key: string, def = false): boolean {
  const raw = rec.get(key);
  if (raw == null || raw === "") return def;
  const u = raw.trim().toUpperCase();
  if (u === "T" || u === "TRUE" || u === "1") return true;
  if (u === "F" || u === "FALSE" || u === "0") return false;
  return def;
}

function round3(v: number): number {
  const r = Math.round(v);
  if (Math.abs(v - r) < 1e-4) return r;
  return Math.round(v * 1000) / 1000;
}

/** Combine Altium integer DXP coordinate with optional `_FRAC` (1/100000 DXP unit). */
function coord(rec: AltiumSchRecord, key: string, fracKey = key + "_FRAC", def = 0): number {
  const base = num(rec, key, def);
  const frac = num(rec, fracKey, 0);
  if (frac === 0) return round3(base);
  return round3(base + frac / 100000);
}

function ptOf(rec: AltiumSchRecord, xKey = "LOCATION.X", yKey = "LOCATION.Y"): Pt {
  return {
    x: coord(rec, xKey),
    y: coord(rec, yKey),
  };
}

function hasAnyCoord(rec: AltiumSchRecord, xKey = "LOCATION.X", yKey = "LOCATION.Y"): boolean {
  return rec.has(xKey) || rec.has(yKey);
}

/**
 * Clean Altium backslash overbar notation (e.g. `R\E\S\E\T\` or `C\S\_N`).
 * Strips overbar markers cleanly while keeping readable text.
 */
export function cleanAltiumOverbar(raw: string): string {
  if (!raw) return "";
  return raw.replace(/\\/g, "");
}

/** Decode Altium TextFrame escapes (`~1` = newline, `~2` = tab). */
function decodeAltiumTextFrame(raw: string): string {
  return raw.replace(/~1/g, "\n").replace(/~2/g, "  ");
}

function wrapTextToCols(text: string, maxCols: number): string {
  if (maxCols < 6) return text;
  const out: string[] = [];
  for (const para of text.split(/\r?\n/)) {
    if (para.length <= maxCols) {
      out.push(para);
      continue;
    }
    const words = para.split(/(\s+)/);
    let line = "";
    for (const token of words) {
      if (!token) continue;
      if (line.length + token.length <= maxCols) {
        line += token;
      } else {
        if (line.trimEnd()) out.push(line.trimEnd());
        line = token.trimStart();
      }
    }
    if (line.trimEnd()) out.push(line.trimEnd());
  }
  return out.join("\n");
}

function parsePolyPoints(rec: AltiumSchRecord): Pt[] {
  const count = Math.max(0, Math.trunc(num(rec, "LOCATIONCOUNT", 0)));
  const pts: Pt[] = [];
  if (count > 0) {
    for (let i = 1; i <= count; i++) {
      const xKey = `X${i}`;
      const yKey = `Y${i}`;
      if (!rec.has(xKey) && !rec.has(yKey)) continue;
      pts.push({ x: coord(rec, xKey), y: coord(rec, yKey) });
    }
    return pts;
  }
  // Fallback when LOCATIONCOUNT is omitted
  for (let i = 1; i <= 1024; i++) {
    const xKey = `X${i}`;
    const yKey = `Y${i}`;
    if (!rec.has(xKey) && !rec.has(yKey)) break;
    pts.push({ x: coord(rec, xKey), y: coord(rec, yKey) });
  }
  return pts;
}

/** Tessellate a sequence of Altium cubic Bezier control points (4 + 3k points). */
function tessellateBezier(ctrl: Pt[]): Pt[] {
  if (ctrl.length < 4) return ctrl;
  const out: Pt[] = [ctrl[0]!];
  const steps = 12;
  for (let i = 0; i + 3 < ctrl.length; i += 3) {
    const p0 = ctrl[i]!;
    const p1 = ctrl[i + 1]!;
    const p2 = ctrl[i + 2]!;
    const p3 = ctrl[i + 3]!;
    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      const u = 1 - t;
      const x =
        u * u * u * p0.x +
        3 * u * u * t * p1.x +
        3 * u * t * t * p2.x +
        t * t * t * p3.x;
      const y =
        u * u * u * p0.y +
        3 * u * u * t * p1.y +
        3 * u * t * t * p2.y +
        t * t * t * p3.y;
      out.push({ x: round3(x), y: round3(y) });
    }
  }
  return out;
}

function parseFonts(rec: AltiumSchRecord): Map<number, AltiumSchFont> {
  const fonts = new Map<number, AltiumSchFont>();
  const count = Math.max(0, Math.trunc(num(rec, "FONTIDCOUNT", 0)));
  for (let i = 1; i <= count; i++) {
    const size = Math.max(1, num(rec, `SIZE${i}`, 10));
    const rotation = num(rec, `ROTATION${i}`, 0);
    const name = str(rec, `FONTNAME${i}`, "Arial");
    const bold = bool(rec, `BOLD${i}`, false);
    const italic = bool(rec, `ITALIC${i}`, false);
    fonts.set(i, { id: i, size, rotation, name, bold, italic });
  }
  return fonts;
}

function fontSizeOf(fonts: Map<number, AltiumSchFont>, fontId: number, def = 10): number {
  return fonts.get(fontId)?.size ?? def;
}

function parseSheetInfo(rec: AltiumSchRecord | undefined): AltiumSchSheetInfo {
  if (!rec) {
    return { paper: "A4", width: 1150, height: 760, portrait: false, fonts: new Map() };
  }
  const fonts = parseFonts(rec);
  const useCustom = bool(rec, "USECUSTOMSHEET", false);
  const portrait = num(rec, "WORKSPACEORIENTATION", 0) === 1;
  if (useCustom) {
    const cw = num(rec, "CUSTOMX", 0);
    const ch = num(rec, "CUSTOMY", 0);
    if (cw > 0 && ch > 0) {
      return {
        paper: "Custom",
        width: portrait ? ch : cw,
        height: portrait ? cw : ch,
        portrait,
        fonts,
      };
    }
  }
  const styleId = Math.trunc(num(rec, "SHEETSTYLE", 0));
  const preset = ALTIUM_SHEET_STYLES[styleId] ?? ALTIUM_SHEET_STYLES[0]!;
  return {
    paper: preset.paper,
    width: portrait ? preset.h : preset.w,
    height: portrait ? preset.w : preset.h,
    portrait,
    fonts,
  };
}

function expandSpecialText(
  raw: string,
  sheetParams: Map<string, string>,
  compParams?: Map<string, string>,
  absPath?: string
): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("=")) return raw;
  const key = trimmed.slice(1).trim().toLowerCase();
  if (!key) return raw;

  if (compParams) {
    const hit = compParams.get(key);
    if (hit && hit !== "*" && !hit.startsWith("=")) return hit;
  }
  const sheetHit = sheetParams.get(key);
  if (sheetHit && sheetHit !== "*" && !sheetHit.startsWith("=")) return sheetHit;
  if (absPath) {
    if (key === "documentname") return path.basename(absPath);
    if (key === "documentfullpathandname") return absPath;
  }
  return "";
}

function parseGraphicRecord(
  rec: AltiumSchRecord,
  fonts: Map<number, AltiumSchFont>,
  sheetParams: Map<string, string>,
  absPath: string
): AltiumSchGeom | null {
  const kind = Math.trunc(num(rec, "RECORD", -1));
  if (bool(rec, "ISHIDDEN", false)) return null;

  if (kind === 13) {
    // Line
    return {
      kind: "line",
      a: ptOf(rec, "LOCATION.X", "LOCATION.Y"),
      b: ptOf(rec, "CORNER.X", "CORNER.Y"),
    };
  }
  if (kind === 14 || kind === 10) {
    // Rectangle / Round Rectangle
    const a = ptOf(rec, "LOCATION.X", "LOCATION.Y");
    const b = ptOf(rec, "CORNER.X", "CORNER.Y");
    const transparent = bool(rec, "TRANSPARENT", false);
    const filled = bool(rec, "ISSOLID", false) && !transparent;
    return { kind: "rect", a, b, filled };
  }
  if (kind === 6) {
    // Polyline
    const pts = parsePolyPoints(rec);
    if (pts.length < 2) return null;
    if (pts.length === 2) return { kind: "line", a: pts[0]!, b: pts[1]! };
    return { kind: "poly", pts, filled: false, closed: false };
  }
  if (kind === 7) {
    // Polygon
    const pts = parsePolyPoints(rec);
    if (pts.length < 2) return null;
    return {
      kind: "poly",
      pts,
      filled: bool(rec, "ISSOLID", false),
      closed: true,
    };
  }
  if (kind === 5) {
    // Cubic Bezier
    const ctrl = parsePolyPoints(rec);
    const pts = tessellateBezier(ctrl);
    if (pts.length < 2) return null;
    return { kind: "poly", pts, filled: false, closed: false };
  }
  if (kind === 8) {
    // Ellipse
    const c = ptOf(rec);
    const rx = coord(rec, "RADIUS");
    const ry = rec.has("SECONDARYRADIUS") ? coord(rec, "SECONDARYRADIUS") : rx;
    if (rx <= 0 && ry <= 0) return null;
    return {
      kind: "ellipse",
      c,
      rx: Math.max(rx, 0.5),
      ry: Math.max(ry, 0.5),
      filled: bool(rec, "ISSOLID", false),
    };
  }
  if (kind === 11 || kind === 12) {
    // Elliptical Arc (11) / Circular Arc (12)
    const c = ptOf(rec);
    const rx = coord(rec, "RADIUS");
    const ry = kind === 11 && rec.has("SECONDARYRADIUS") ? coord(rec, "SECONDARYRADIUS") : rx;
    if (rx <= 0 && ry <= 0) return null;
    const startAngle = num(rec, "STARTANGLE", 0);
    const endAngle = num(rec, "ENDANGLE", 360);
    return {
      kind: "arc",
      c,
      rx: Math.max(rx, 0.5),
      ry: Math.max(ry, 0.5),
      startAngle,
      endAngle,
    };
  }
  if (kind === 9) {
    // Piechart (approximated as arc + radial lines to center)
    const c = ptOf(rec);
    const r = coord(rec, "RADIUS");
    if (r <= 0) return null;
    const startAngle = num(rec, "STARTANGLE", 0);
    const endAngle = num(rec, "ENDANGLE", 360);
    let sweep = endAngle - startAngle;
    while (sweep < 0) sweep += 360;
    if (sweep === 0) sweep = 360;
    const steps = Math.max(6, Math.round((sweep / 360) * 24));
    const pts: Pt[] = [c];
    for (let i = 0; i <= steps; i++) {
      const a = ((startAngle + (sweep * i) / steps) * Math.PI) / 180;
      pts.push({ x: round3(c.x + r * Math.cos(a)), y: round3(c.y + r * Math.sin(a)) });
    }
    pts.push(c);
    return { kind: "poly", pts, filled: bool(rec, "ISSOLID", false), closed: true };
  }
  if (kind === 4) {
    // Text Label
    const raw = str(rec, "TEXT");
    const text = raw.trim().startsWith("=")
      ? expandSpecialText(raw, sheetParams, undefined, absPath)
      : raw;
    if (!text.trim()) return null;
    const fontId = Math.trunc(num(rec, "FONTID", 1));
    const ori = Math.trunc(num(rec, "ORIENTATION", 0));
    const fontRot = fonts.get(fontId)?.rotation ?? 0;
    const orientation = ori !== 0 ? ori * 90 : fontRot;
    return {
      kind: "text",
      at: ptOf(rec),
      text,
      size: fontSizeOf(fonts, fontId, 10),
      orientation,
    };
  }
  if (kind === 28 || kind === 209) {
    // Text Frame (28) / Note (209) — emit text (border handled separately if needed)
    let raw = decodeAltiumTextFrame(str(rec, "TEXT"));
    if (!raw.trim()) return null;
    const a = ptOf(rec, "LOCATION.X", "LOCATION.Y");
    const b = ptOf(rec, "CORNER.X", "CORNER.Y");
    const fontId = Math.trunc(num(rec, "FONTID", 1));
    const boxW = Math.abs(b.x - a.x);
    if (bool(rec, "WORDWRAP", false) && boxW >= 20) {
      const approxCols = Math.max(8, Math.floor((boxW - 4) / 5.5));
      raw = wrapTextToCols(raw, approxCols);
    }
    return {
      kind: "text",
      at: { x: Math.min(a.x, b.x) + 2, y: Math.max(a.y, b.y) - 6 },
      text: raw,
      size: fontSizeOf(fonts, fontId, 8),
      orientation: 0,
    };
  }
  return null;
}

function parsePin(rec: AltiumSchRecord): AltiumSchPin {
  const start = ptOf(rec);
  const length = coord(rec, "PINLENGTH", "PINLENGTH_FRAC", 0);
  const conglomerate = Math.trunc(num(rec, "PINCONGLOMERATE", 0));
  const orientation = conglomerate & 3;
  const hidden = (conglomerate & 4) !== 0;
  const showName = (conglomerate & 8) !== 0;
  const showNumber = (conglomerate & 16) !== 0;

  let hx = start.x;
  let hy = start.y;
  if (orientation === 0) hx = round3(start.x + length);
  else if (orientation === 1) hy = round3(start.y + length);
  else if (orientation === 2) hx = round3(start.x - length);
  else if (orientation === 3) hy = round3(start.y - length);

  const electrical = Math.trunc(num(rec, "ELECTRICAL", 4));
  return {
    name: cleanAltiumOverbar(str(rec, "NAME")),
    number: str(rec, "DESIGNATOR"),
    electrical: electrical >= 0 && electrical <= 7 ? electrical : 4,
    start,
    hot: { x: hx, y: hy },
    orientation,
    length,
    hidden,
    showName,
    showNumber,
  };
}

function matchesComponentPartAndMode(
  rec: AltiumSchRecord,
  currentPartId: number,
  displayMode: number
): boolean {
  const ownerPartId = Math.trunc(num(rec, "OWNERPARTID", -1));
  const partOk = ownerPartId <= 0 || ownerPartId === currentPartId;
  if (!partOk) return false;
  const ownerMode = Math.trunc(num(rec, "OWNERPARTDISPLAYMODE", 0));
  return ownerMode === displayMode;
}

/**
 * Parse a single Altium `.SchDoc` (binary OLE CFB or ASCII) into an `AltiumSchDoc`.
 */
export function parseAltiumSchDoc(filePath: string): AltiumSchDoc {
  const absPath = path.resolve(filePath);
  const { fileHeader, additional, storage } = readAltiumSchStreams(absPath);
  const bitmaps = embeddedBitmaps(storage ?? Buffer.alloc(0));
  const images: AltiumSchDoc["images"] = [];

  const sheetIdx = fileHeader.findIndex((r) => Math.trunc(num(r, "RECORD", -1)) === 31);
  if (sheetIdx < 0) throw new Error("Altium .SchDoc missing sheet record: " + absPath);
  const sheet = parseSheetInfo(fileHeader[sheetIdx]);

  // Build parent -> child index map for FileHeader records
  const childrenByOwner = new Map<number, number[]>();
  const addChild = (map: Map<number, number[]>, owner: number, idx: number) => {
    let list = map.get(owner);
    if (!list) {
      list = [];
      map.set(owner, list);
    }
    list.push(idx);
  };

  for (let i = 0; i < fileHeader.length; i++) {
    if (i === sheetIdx) continue;
    const rec = fileHeader[i]!;
    if (rec.size === 0) continue;
    const owner = Math.trunc(num(rec, "OWNERINDEX", 0));
    addChild(childrenByOwner, owner, i);
  }

  // Collect sheet-level parameters (RECORD=41 owned by sheet index 0 or omitted)
  const sheetParams = new Map<string, string>();
  for (const idx of childrenByOwner.get(0) ?? []) {
    const rec = fileHeader[idx]!;
    if (Math.trunc(num(rec, "RECORD", -1)) !== 41) continue;
    const name = str(rec, "NAME").trim();
    const text = str(rec, "TEXT").trim();
    if (name && text && text !== "*") {
      sheetParams.set(name.toLowerCase(), text);
    }
  }

  const components: AltiumSchComponent[] = [];
  const wires: { a: Pt; b: Pt }[] = [];
  const buses: { a: Pt; b: Pt }[] = [];
  const busEntries: { a: Pt; b: Pt }[] = [];
  const harnessWires: { a: Pt; b: Pt }[] = [];
  const junctions: Pt[] = [];
  const netLabels: AltiumSchNetLabel[] = [];
  const powerObjects: AltiumSchPower[] = [];
  const ports: AltiumSchPort[] = [];
  const offSheets: AltiumSchOffSheet[] = [];
  const sheetSymbols: AltiumSchSheetSymbol[] = [];
  const harnessConnectors: AltiumSchHarnessConnector[] = [];
  const graphics: AltiumSchGeom[] = [];
  const noConnects: Pt[] = [];
  let skippedImages = 0;

  const parseComponent = (compIdx: number) => {
    const rec = fileHeader[compIdx]!;
    const libRef = str(rec, "LIBREFERENCE") || str(rec, "DESIGNITEMID") || "COMPONENT";
    const designItemId = str(rec, "DESIGNITEMID");
    const sourceLib = str(rec, "SOURCELIBRARYNAME");
    const description = str(rec, "COMPONENTDESCRIPTION");
    const at = ptOf(rec);
    const orientation = Math.trunc(num(rec, "ORIENTATION", 0));
    const mirrored = bool(rec, "ISMIRRORED", false);
    const rawPartCount = Math.trunc(num(rec, "PARTCOUNT", 2));
    const partCount = Math.max(1, rawPartCount > 1 ? rawPartCount - 1 : 1);
    const currentPartId = Math.max(1, Math.trunc(num(rec, "CURRENTPARTID", 1)));
    const displayMode = Math.max(0, Math.trunc(num(rec, "DISPLAYMODE", 0)));

    const kids = childrenByOwner.get(compIdx) ?? [];
    const pins: AltiumSchPin[] = [];
    const geoms: AltiumSchGeom[] = [];
    const params: AltiumSchParam[] = [];
    const paramMap = new Map<string, string>();

    let ref = "";
    let hideRef = false;
    let refAt: Pt | null = null;
    let refOrientation = 0;
    let refFontSize = 10;

    let footprint = "";
    let firstPcbFootprint = "";

    for (const kIdx of kids) {
      const ch = fileHeader[kIdx]!;
      const kind = Math.trunc(num(ch, "RECORD", -1));

      if (kind === 34) {
        // Designator
        ref = str(ch, "TEXT");
        hideRef = bool(ch, "ISHIDDEN", false);
        if (hasAnyCoord(ch)) refAt = ptOf(ch);
        refOrientation = Math.trunc(num(ch, "ORIENTATION", 0));
        refFontSize = fontSizeOf(sheet.fonts, Math.trunc(num(ch, "FONTID", 1)), 10);
        continue;
      }

      if (kind === 41) {
        // Parameter
        const pName = str(ch, "NAME").trim();
        const pVal = str(ch, "TEXT").trim();
        const hidden = bool(ch, "ISHIDDEN", false);
        const fontId = Math.trunc(num(ch, "FONTID", 1));
        const pAt = hasAnyCoord(ch) ? ptOf(ch) : null;
        const pOri = Math.trunc(num(ch, "ORIENTATION", 0));
        if (pName) {
          params.push({ name: pName, value: pVal, at: pAt, orientation: pOri, fontId, hidden });
          if (pVal && !paramMap.has(pName.toLowerCase())) {
            paramMap.set(pName.toLowerCase(), pVal);
          }
        }
        continue;
      }

      if (kind === 44) {
        // Implementation list -> RECORD=45 children
        for (const implIdx of childrenByOwner.get(kIdx) ?? []) {
          const impl = fileHeader[implIdx]!;
          if (Math.trunc(num(impl, "RECORD", -1)) !== 45) continue;
          const modelType = str(impl, "MODELTYPE").toUpperCase();
          if (modelType !== "PCBLIB") continue;
          const modelName = str(impl, "MODELNAME").trim();
          if (!modelName) continue;
          if (!firstPcbFootprint) firstPcbFootprint = modelName;
          if (bool(impl, "ISCURRENT", false)) footprint = modelName;
        }
        continue;
      }

      if (kind === 2) {
        // Pin
        if (!matchesComponentPartAndMode(ch, currentPartId, displayMode)) continue;
        pins.push(parsePin(ch));
        continue;
      }

      if (kind === 30) {
        if (matchesComponentPartAndMode(ch, currentPartId, displayMode)) skippedImages += 1;
        continue;
      }

      if (
        kind === 4 ||
        kind === 5 ||
        kind === 6 ||
        kind === 7 ||
        kind === 8 ||
        kind === 9 ||
        kind === 10 ||
        kind === 11 ||
        kind === 12 ||
        kind === 13 ||
        kind === 14
      ) {
        if (!matchesComponentPartAndMode(ch, currentPartId, displayMode)) continue;
        const g = parseGraphicRecord(ch, sheet.fonts, sheetParams, absPath);
        if (g) geoms.push(g);
      }
    }

    if (!footprint) footprint = firstPcbFootprint;

    // Resolve Value / Comment with Altium `=ParamName` indirection
    const resolveParamVal = (p: AltiumSchParam | undefined): string => {
      if (!p) return "";
      const raw = p.value.trim();
      if (!raw) return "";
      if (raw.startsWith("=")) {
        return expandSpecialText(raw, sheetParams, paramMap, absPath) || raw.slice(1);
      }
      return raw;
    };

    const valueParam = params.find((p) => p.name.toLowerCase() === "value");
    const commentParam = params.find((p) => p.name.toLowerCase() === "comment");

    let chosenParam: AltiumSchParam | undefined;
    if (valueParam && !valueParam.hidden && resolveParamVal(valueParam)) {
      chosenParam = valueParam;
    } else if (commentParam && !commentParam.hidden && resolveParamVal(commentParam)) {
      chosenParam = commentParam;
    } else if (valueParam && resolveParamVal(valueParam)) {
      chosenParam = valueParam;
    } else if (commentParam && resolveParamVal(commentParam)) {
      chosenParam = commentParam;
    }

    const value = resolveParamVal(chosenParam) || libRef;
    const hideValue = chosenParam ? chosenParam.hidden : true;
    const valAt = chosenParam?.at ?? null;
    const valOrientation = chosenParam?.orientation ?? 0;
    const valFontSize = chosenParam
      ? fontSizeOf(sheet.fonts, chosenParam.fontId, 10)
      : 10;

    components.push({
      uniqueId: str(rec, "UNIQUEID").trim(),
      libRef,
      designItemId,
      sourceLib,
      description,
      at,
      orientation,
      mirrored,
      partCount,
      currentPartId,
      displayMode,
      ref: ref || "U?",
      value,
      footprint,
      hideRef,
      hideValue,
      refAt,
      refOrientation,
      refFontSize,
      valAt,
      valOrientation,
      valFontSize,
      pins,
      geoms,
      params,
    });
  };

  const parseSheetSymbol = (symIdx: number) => {
    const rec = fileHeader[symIdx]!;
    const at = ptOf(rec);
    const xSize = coord(rec, "XSIZE", "XSIZE_FRAC", 100);
    const ySize = coord(rec, "YSIZE", "YSIZE_FRAC", 60);
    const itemGuid = str(rec, "ITEMGUID").trim();
    const revisionGuid = str(rec, "REVISIONGUID").trim();

    let name = "";
    let fileName = "";
    let nameAt: Pt | null = null;
    let fileAt: Pt | null = null;
    const entries: AltiumSchSheetEntry[] = [];

    for (const kIdx of childrenByOwner.get(symIdx) ?? []) {
      const ch = fileHeader[kIdx]!;
      const kind = Math.trunc(num(ch, "RECORD", -1));
      if (kind === 32) {
        name = str(ch, "TEXT").trim();
        if (hasAnyCoord(ch)) nameAt = ptOf(ch);
      } else if (kind === 33) {
        fileName = str(ch, "TEXT").trim();
        if (hasAnyCoord(ch)) fileAt = ptOf(ch);
      } else if (kind === 16) {
        const entryName = cleanAltiumOverbar(str(ch, "NAME").trim());
        const side = Math.trunc(num(ch, "SIDE", 0));
        const dist = coord(ch, "DISTANCEFROMTOP", "DISTANCEFROMTOP_FRAC1", 0);
        const ioType = Math.trunc(num(ch, "IOTYPE", 0));
        const harnessType = str(ch, "HARNESSTYPE").trim();
        entries.push({
          name: entryName,
          side,
          distanceFromTop: dist,
          ioType,
          harnessType,
        });
      }
    }

    sheetSymbols.push({
      uniqueId: str(rec, "UNIQUEID").trim(),
      name: name || (fileName ? path.basename(fileName, path.extname(fileName)) : "Sheet"),
      fileName,
      at,
      xSize,
      ySize,
      nameAt,
      fileAt,
      itemGuid,
      revisionGuid,
      entries,
    });
  };

  const ingestTopRecord = (rec: AltiumSchRecord, idx: number, isTemplateChild = false) => {
    const kind = Math.trunc(num(rec, "RECORD", -1));
    if (kind === 1 && !isTemplateChild) {
      parseComponent(idx);
      return;
    }
    if (kind === 15 && !isTemplateChild) {
      parseSheetSymbol(idx);
      return;
    }
    if (kind === 39 && !isTemplateChild) {
      // Sheet template (title block & border graphics)
      for (const tIdx of childrenByOwner.get(idx) ?? []) {
        ingestTopRecord(fileHeader[tIdx]!, tIdx, true);
      }
      return;
    }
    if (kind === 27) {
      // Wire (multi-vertex polyline -> consecutive segments)
      const pts = parsePolyPoints(rec);
      for (let i = 0; i + 1 < pts.length; i++) {
        wires.push({ a: pts[i]!, b: pts[i + 1]! });
      }
      return;
    }
    if (kind === 26) {
      // Bus
      const pts = parsePolyPoints(rec);
      for (let i = 0; i + 1 < pts.length; i++) {
        buses.push({ a: pts[i]!, b: pts[i + 1]! });
      }
      return;
    }
    if (kind === 37) {
      // Bus Entry
      busEntries.push({
        a: ptOf(rec, "LOCATION.X", "LOCATION.Y"),
        b: ptOf(rec, "CORNER.X", "CORNER.Y"),
      });
      return;
    }
    if (kind === 29) {
      // Junction
      junctions.push(ptOf(rec));
      return;
    }
    if (kind === 22) {
      // No ERC
      if (bool(rec, "ISACTIVE", true)) {
        noConnects.push(ptOf(rec));
      }
      return;
    }
    if (kind === 25) {
      // Net Label
      const text = cleanAltiumOverbar(str(rec, "TEXT").trim());
      if (!text) return;
      const fontId = Math.trunc(num(rec, "FONTID", 1));
      netLabels.push({
        text,
        at: ptOf(rec),
        orientation: Math.trunc(num(rec, "ORIENTATION", 0)),
        fontSize: fontSizeOf(sheet.fonts, fontId, 10),
        hidden: bool(rec, "ISHIDDEN", false),
      });
      return;
    }
    if (kind === 17) {
      // Power Object
      const text = cleanAltiumOverbar(str(rec, "TEXT").trim());
      if (!text) return;
      powerObjects.push({
        text,
        at: ptOf(rec),
        style: Math.trunc(num(rec, "STYLE", 0)),
        orientation: Math.trunc(num(rec, "ORIENTATION", 0)),
        showNetName: bool(rec, "SHOWNETNAME", true),
      });
      return;
    }
    if (kind === 18) {
      // Port
      const name = cleanAltiumOverbar(str(rec, "NAME").trim());
      if (!name) return;
      ports.push({
        name,
        at: ptOf(rec),
        width: coord(rec, "WIDTH", "WIDTH_FRAC", 40),
        height: coord(rec, "HEIGHT", "HEIGHT_FRAC", 10),
        style: Math.trunc(num(rec, "STYLE", 3)),
        ioType: Math.trunc(num(rec, "IOTYPE", 0)),
        harnessType: str(rec, "HARNESSTYPE").trim(),
      });
      return;
    }
    if (kind === 213) {
      // Off-Sheet Connector
      const name = cleanAltiumOverbar((str(rec, "TEXT") || str(rec, "NAME")).trim());
      if (!name) return;
      offSheets.push({
        name,
        at: ptOf(rec),
        style: Math.trunc(num(rec, "STYLE", 0)),
      });
      return;
    }
    if (kind === 30) {
      const b64 = bitmaps.get(str(rec, "FILENAME").trim().toLowerCase());
      if (b64) images.push({ a: ptOf(rec), b: ptOf(rec, "CORNER.X", "CORNER.Y"), b64 });
      else skippedImages += 1;
      return;
    }
    if (kind === 28 || kind === 209) {
      // TextFrame / Note border (when SHOWBORDER is true) + text
      if (bool(rec, "SHOWBORDER", kind === 209)) {
        graphics.push({
          kind: "rect",
          a: ptOf(rec, "LOCATION.X", "LOCATION.Y"),
          b: ptOf(rec, "CORNER.X", "CORNER.Y"),
          filled: false,
        });
      }
      const g = parseGraphicRecord(rec, sheet.fonts, sheetParams, absPath);
      if (g) graphics.push(g);
      return;
    }
    const g = parseGraphicRecord(rec, sheet.fonts, sheetParams, absPath);
    if (g) graphics.push(g);
  };

  for (const idx of childrenByOwner.get(0) ?? []) {
    ingestTopRecord(fileHeader[idx]!, idx, false);
  }

  // Parse Additional stream (Signal Harnesses: RECORD=215/216/217/218)
  const addChildrenByOwner = new Map<number, number[]>();
  for (let i = 0; i < additional.length; i++) {
    const rec = additional[i]!;
    if (rec.size === 0) continue;
    if (bool(rec, "OWNERINDEXADDITIONALLIST", false)) {
      const owner = Math.trunc(num(rec, "OWNERINDEX", 0));
      addChild(addChildrenByOwner, owner, i);
    }
  }

  for (let i = 0; i < additional.length; i++) {
    const rec = additional[i]!;
    if (rec.size === 0) continue;
    if (bool(rec, "OWNERINDEXADDITIONALLIST", false)) continue;
    const kind = Math.trunc(num(rec, "RECORD", -1));
    if (kind === 218) {
      const pts = parsePolyPoints(rec);
      for (let j = 0; j + 1 < pts.length; j++) {
        harnessWires.push({ a: pts[j]!, b: pts[j + 1]! });
      }
      continue;
    }
    if (kind === 215) {
      const at = ptOf(rec);
      const xSize = coord(rec, "XSIZE", "XSIZE_FRAC", 60);
      const ySize = coord(rec, "YSIZE", "YSIZE_FRAC", 40);
      const side = Math.trunc(num(rec, "SIDE", 0));
      const primaryPos = coord(rec, "PRIMARYCONNECTIONPOSITION", "PRIMARYCONNECTIONPOSITION_FRAC", ySize / 2);
      const entries: AltiumSchHarnessEntry[] = [];
      let typeName = "";
      let typeAt: Pt | null = null;
      let hideType = false;
      for (const kIdx of addChildrenByOwner.get(i) ?? []) {
        const ch = additional[kIdx]!;
        const cKind = Math.trunc(num(ch, "RECORD", -1));
        if (cKind === 216) {
          entries.push({
            name: cleanAltiumOverbar(str(ch, "NAME").trim()),
            side: Math.trunc(num(ch, "SIDE", 1)),
            distanceFromTop: coord(ch, "DISTANCEFROMTOP", "DISTANCEFROMTOP_FRAC1", 0),
          });
        } else if (cKind === 217) {
          typeName = str(ch, "TEXT").trim();
          if (hasAnyCoord(ch)) typeAt = ptOf(ch);
          hideType = bool(ch, "ISHIDDEN", false);
        }
      }
      harnessConnectors.push({
        at,
        xSize,
        ySize,
        side,
        primaryPos,
        typeName,
        typeAt,
        hideType,
        entries,
      });
    }
  }

  return {
    absPath,
    sheet,
    params: sheetParams,
    components,
    wires,
    buses,
    busEntries,
    harnessWires,
    junctions,
    netLabels,
    powerObjects,
    ports,
    offSheets,
    sheetSymbols,
    harnessConnectors,
    graphics,
    noConnects,
    images,
    skippedImages,
  };
}

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/** Build a shallow index of `.SchDoc` files under `rootDir` (including `Managed/Sheets/*`). */
function indexProjectSchDocs(rootDir: string): Map<string, string[]> {
  const byBaseLower = new Map<string, string[]>();
  const scan = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith(".") || ent.name === "node_modules" || ent.name === "History") {
        continue;
      }
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        scan(full, depth + 1);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith(".schdoc")) {
        const key = ent.name.toLowerCase();
        let list = byBaseLower.get(key);
        if (!list) {
          list = [];
          byBaseLower.set(key, list);
        }
        list.push(full);
      }
    }
  };
  scan(rootDir, 0);
  return byBaseLower;
}

/**
 * Resolve a child sheet referenced by a `RECORD=15` Sheet Symbol.
 * Checks local relative path, project root relative path, Altium `Managed/Sheets/<GUID>/`,
 * and case-insensitive basename fallback under `projectRootDir`.
 */
export function resolveAltiumChildSheet(
  parentFile: string,
  projectRootDir: string,
  sym: Pick<AltiumSchSheetSymbol, "fileName" | "itemGuid" | "revisionGuid">,
  projectIndex: Map<string, string[]>
): string | null {
  const raw = (sym.fileName || "").trim();
  if (!raw) return null;
  const normRel = raw.replace(/\\/g, "/");
  const baseName = path.basename(normRel);

  // Altium Vault / Managed Sheets lookup: `<root>/Managed/Sheets/<GUID>/<fileName>`
  const indexed = projectIndex.get(baseName.toLowerCase()) ?? [];
  for (const guid of [sym.revisionGuid, sym.itemGuid]) {
    if (!guid) continue;
    const managed = indexed.find((file) =>
      path.basename(path.dirname(file)).toLowerCase() === guid.toLowerCase()
    );
    if (managed) return managed;
  }

  for (const base of [path.dirname(parentFile), projectRootDir]) {
    const candidate = path.resolve(base, normRel);
    if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
    const folded = indexed.find((file) => file.toLowerCase() === candidate.toLowerCase());
    if (folded) return folded;
  }

  // A basename or a machine-specific absolute path may refer to a moved sheet.
  // An explicit relative path must keep its directory to avoid linking the wrong sheet.
  if (normRel === baseName || path.isAbsolute(normRel) || /^[A-Za-z]:\//.test(normRel)) {
    if (indexed.length === 1) return indexed[0]!;
  }

  return null;
}

export type AltiumSchProject = {
  projectFile?: string;
  singlePinNets?: boolean;
  rootPath: string;
  projectRootDir: string;
  docs: AltiumSchDoc[];
  /** Map from `${parentAbsPath}::${symIndex}` -> resolved child absPath. */
  resolvedSheets: Map<string, string>;
  missingSheets: string[];
};

/**
 * Load an Altium schematic project starting from either a `.SchDoc` (follows hierarchical
 * sub-sheets recursively) or a `.PrjPcb` (loads all project `.SchDoc` files + sub-sheets
 * and identifies the top-level root sheet).
 */
export function loadAltiumSchProject(entryPath: string): AltiumSchProject {
  const absEntry = path.resolve(entryPath);
  if (!fs.existsSync(absEntry)) {
    throw new Error("Altium schematic not found: " + absEntry);
  }

  const ext = path.extname(absEntry).toLowerCase();
  const projectRootDir = path.dirname(absEntry);
  const projectIndex = indexProjectSchDocs(projectRootDir);

  let seeds: string[] = [];
  const missingSheets: string[] = [];
  const missingSeen = new Set<string>();
  const addMissing = (name: string) => {
    const k = name.toLowerCase();
    if (!missingSeen.has(k)) {
      missingSeen.add(k);
      missingSheets.push(name);
    }
  };

  let prjStem = "";
  let singlePinNets: boolean | undefined;
  if (ext === ".prjpcb" || isAltiumPrjPcb(absEntry)) {
    const parsed = parsePrjPcbSchDocs(absEntry);
    singlePinNets = parsed.singlePinNets;
    seeds = parsed.schDocs;
    for (const m of parsed.missing) addMissing(m);
    prjStem = path.basename(absEntry, path.extname(absEntry)).toLowerCase();
    if (seeds.length === 0) {
      throw new Error("no existing .SchDoc files found in .PrjPcb: " + absEntry);
    }
  } else if (ext === ".schdoc") {
    seeds = [absEntry];
  } else {
    throw new Error("expected .SchDoc or .PrjPcb input: " + absEntry);
  }

  const docs: AltiumSchDoc[] = [];
  const loadedPaths = new Map<string, string>();
  const visiting = new Set<string>();
  const resolvedSheets = new Map<string, string>();
  const referencedChildren = new Set<string>();

  const walk = (filePath: string): string => {
    const real = safeRealpath(filePath);
    if (visiting.has(real)) {
      throw new Error("circular Altium sheet reference: " + [...visiting, real].join(" -> "));
    }
    const loaded = loadedPaths.get(real);
    if (loaded) return loaded;
    visiting.add(real);

    const doc = parseAltiumSchDoc(filePath);
    docs.push(doc);

    doc.sheetSymbols.forEach((sym, symIdx) => {
      if (!sym.fileName) return;
      const child = resolveAltiumChildSheet(
        doc.absPath,
        projectRootDir,
        sym,
        projectIndex
      );
      if (!child) {
        addMissing(sym.fileName);
        return;
      }
      const loadedChild = walk(child);
      resolvedSheets.set(`${doc.absPath}::${symIdx}`, loadedChild);
      referencedChildren.add(safeRealpath(child));
    });
    visiting.delete(real);
    loadedPaths.set(real, doc.absPath);
    return doc.absPath;
  };

  for (const seed of seeds) {
    walk(seed);
  }

  // Determine root sheet:
  // - Single .SchDoc entry -> that .SchDoc is root.
  // - .PrjPcb entry -> top-level unreferenced sheet (prefer matching .PrjPcb stem).
  let rootPath = docs[0]!.absPath;
  if (ext === ".prjpcb") {
    const roots = docs.filter((d) => !referencedChildren.has(safeRealpath(d.absPath)));
    const pool = roots.length > 0 ? roots : docs;
    const stemMatch = pool.find(
      (d) => path.basename(d.absPath, path.extname(d.absPath)).toLowerCase() === prjStem
    );
    rootPath = (stemMatch ?? pool[0]!).absPath;
  }

  return {
    singlePinNets,
    projectFile: prjStem ? absEntry : undefined,
    rootPath,
    projectRootDir,
    docs,
    resolvedSheets,
    missingSheets,
  };
}
