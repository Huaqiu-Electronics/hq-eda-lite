import fs from "node:fs";
import path from "node:path";
import {
  atomAt,
  child,
  children,
  head,
  parseKicadSexpr,
  prop1,
  type KicadNode,
} from "../sexp";
import type {
  KiGeom,
  KiGraphic,
  KiInst,
  KiLabel,
  KiPin,
  KiSheet,
  KiSheetFile,
  KiSymbol,
} from "./types";
import type { Pt } from "./geom";

const MAX_DEPTH = 64;
const MAX_PAGES = 1024;

function num(node: KicadNode | undefined, index: number, fallback = 0): number {
  if (!node) return fallback;
  const n = Number(atomAt(node, index));
  return Number.isFinite(n) ? n : fallback;
}

function xyOf(node: KicadNode, tag: string): Pt | null {
  const c = child(node, tag);
  if (!c) return null;
  const x = Number(atomAt(c, 1));
  const y = Number(atomAt(c, 2));
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

function atOf(node: KicadNode): { x: number; y: number; ang: number } | null {
  const a = child(node, "at");
  if (!a) return null;
  const x = Number(atomAt(a, 1));
  const y = Number(atomAt(a, 2));
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const ang = Number(atomAt(a, 3) || "0");
  return { x, y, ang: Number.isFinite(ang) ? ang : 0 };
}

function ptsOf(node: KicadNode): Pt[] {
  const pts = child(node, "pts");
  if (!pts) return [];
  const out: Pt[] = [];
  for (const xy of children(pts, "xy")) {
    const x = Number(atomAt(xy, 1));
    const y = Number(atomAt(xy, 2));
    if (Number.isFinite(x) && Number.isFinite(y)) out.push({ x, y });
  }
  return out;
}

function hidden(node: KicadNode | undefined): boolean {
  if (!node) return false;
  const effects = child(node, "effects");
  const host = effects || node;
  if (host.kids.some((k) => !k.isList && k.atom === "hide")) return true;
  const hide = child(host, "hide");
  if (!hide) return false;
  const flag = atomAt(hide, 1);
  return flag === "" || flag === "yes";
}

function propMap(node: KicadNode): Map<string, { value: string; hide: boolean; at: Pt | null }> {
  const out = new Map<string, { value: string; hide: boolean; at: Pt | null }>();
  for (const p of children(node, "property")) {
    const name = atomAt(p, 1);
    if (!name) continue;
    const at = atOf(p);
    out.set(name, {
      value: atomAt(p, 2),
      hide: hidden(p),
      at: at ? { x: at.x, y: at.y } : null,
    });
  }
  return out;
}

/** Jupiter fills a body only for KiCad fill type `outline`. `background` stays hollow. */
function outlineFill(node: KicadNode): boolean {
  const fill = child(node, "fill");
  if (!fill) return false;
  const t = prop1(fill, "type") || atomAt(fill, 1);
  return t === "outline";
}

function effectSize(node: KicadNode | undefined): number {
  if (!node) return 1.27;
  const font = child(child(node, "effects") || node, "font");
  const sizeNode = font ? child(font, "size") : undefined;
  return sizeNode ? num(sizeNode, 1, 1.27) : 1.27;
}

function unitStyle(name: string): { unit: number; style: number } | null {
  const m = name.match(/_(\d+)_(\d+)$/);
  if (!m) return null;
  return { unit: Number(m[1]), style: Number(m[2]) };
}

function parsePin(node: KicadNode, unit: number, style: number): KiPin | null {
  const at = atOf(node);
  if (!at) return null;
  const length = Number(prop1(node, "length") || "0");
  const len = Number.isFinite(length) ? length : 0;
  const nameNode = child(node, "name");
  const numNode = child(node, "number");
  return {
    name: nameNode ? atomAt(nameNode, 1) : "",
    number: numNode ? atomAt(numNode, 1) : "",
    type: atomAt(node, 1) || "passive",
    hot: { x: at.x, y: at.y },
    ang: at.ang,
    length: len,
    nameSize: effectSize(nameNode),
    numSize: effectSize(numNode),
    unit,
    style,
  };
}

function parseGeom(node: KicadNode, unit: number, style: number): KiGeom | null {
  const tag = head(node);
  if (tag === "rectangle") {
    const a = xyOf(node, "start");
    const b = xyOf(node, "end");
    if (!a || !b) return null;
    return { kind: "rect", a, b, filled: outlineFill(node), unit, style };
  }
  if (tag === "polyline" || tag === "bezier") {
    const pts = ptsOf(node);
    if (pts.length < 2) return null;
    return { kind: "poly", pts, filled: outlineFill(node), unit, style };
  }
  if (tag === "circle") {
    const c = xyOf(node, "center");
    const r = Number(prop1(node, "radius"));
    if (!c || !Number.isFinite(r)) return null;
    return { kind: "ellipse", c, r, unit, style };
  }
  if (tag === "arc") {
    const start = xyOf(node, "start");
    const mid = xyOf(node, "mid");
    const end = xyOf(node, "end");
    if (!start || !mid || !end) return null;
    return { kind: "poly", pts: arcPoints(start, mid, end), filled: false, unit, style };
  }
  if (tag === "text") {
    const at = atOf(node);
    const text = atomAt(node, 1);
    if (!at || !text) return null;
    const font = child(child(node, "effects") || node, "font");
    const sizeNode = font ? child(font, "size") : undefined;
    const size = sizeNode ? num(sizeNode, 1, 1.27) : 1.27;
    return { kind: "text", at: { x: at.x, y: at.y }, text, size, unit, style };
  }
  return null;
}

function arcPoints(start: Pt, mid: Pt, end: Pt): Pt[] {
  const circle = circleThrough(start, mid, end);
  if (!circle) return [start, mid, end];
  const a0 = Math.atan2(start.y - circle.c.y, start.x - circle.c.x);
  const am = Math.atan2(mid.y - circle.c.y, mid.x - circle.c.x);
  const a1 = Math.atan2(end.y - circle.c.y, end.x - circle.c.x);
  let d1 = normAng(am - a0);
  let d2 = normAng(a1 - am);
  const sweep = d1 + d2;
  const steps = Math.max(4, Math.round((Math.abs(sweep) / (Math.PI * 2)) * 24));
  const pts: Pt[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = a0 + (sweep * i) / steps;
    pts.push({
      x: circle.c.x + circle.r * Math.cos(t),
      y: circle.c.y + circle.r * Math.sin(t),
    });
  }
  return pts;
}

function normAng(a: number): number {
  let v = a;
  while (v <= -Math.PI) v += Math.PI * 2;
  while (v > Math.PI) v -= Math.PI * 2;
  return v;
}

function circleThrough(a: Pt, b: Pt, c: Pt): { c: Pt; r: number } | null {
  const d = 2 * (a.x * (b.y - c.y) + b.x * (c.y - a.y) + c.x * (a.y - b.y));
  if (Math.abs(d) < 1e-9) return null;
  const a2 = a.x * a.x + a.y * a.y;
  const b2 = b.x * b.x + b.y * b.y;
  const c2 = c.x * c.x + c.y * c.y;
  const ux = (a2 * (b.y - c.y) + b2 * (c.y - a.y) + c2 * (a.y - b.y)) / d;
  const uy = (a2 * (c.x - b.x) + b2 * (a.x - c.x) + c2 * (b.x - a.x)) / d;
  return { c: { x: ux, y: uy }, r: Math.hypot(ux - a.x, uy - a.y) };
}

function parseSymbolBody(
  node: KicadNode,
  unit: number,
  style: number,
  pins: KiPin[],
  geoms: KiGeom[]
) {
  for (const pin of children(node, "pin")) {
    const parsed = parsePin(pin, unit, style);
    if (parsed) pins.push(parsed);
  }
  for (const kid of node.kids) {
    if (!kid.isList) continue;
    const tag = head(kid);
    if (tag === "pin" || tag === "symbol" || tag === "property") continue;
    const geom = parseGeom(kid, unit, style);
    if (geom) geoms.push(geom);
  }
  for (const nested of children(node, "symbol")) {
    const us = unitStyle(atomAt(nested, 1));
    parseSymbolBody(nested, us ? us.unit : unit, us ? us.style : style, pins, geoms);
  }
}

export function parseLibSymbol(node: KicadNode): KiSymbol | null {
  const libId = atomAt(node, 1);
  if (!libId) return null;
  const props = propMap(node);
  const pins: KiPin[] = [];
  const geoms: KiGeom[] = [];
  parseSymbolBody(node, 0, 1, pins, geoms);
  const pinNames = child(node, "pin_names");
  const pinNumbers = child(node, "pin_numbers");
  const flag = (list: KicadNode | undefined) =>
    !!list && list.kids.some((k) => !k.isList && k.atom === "hide");
  return {
    libId,
    power: children(node, "power").length > 0,
    refPrefix: props.get("Reference")?.value || "U",
    value: props.get("Value")?.value || "",
    footprint: props.get("Footprint")?.value || "",
    hidePinNames: flag(pinNames),
    hidePinNumbers: flag(pinNumbers),
    pins,
    geoms,
    props: [...props.entries()].map(([name, rec]) => ({ name, value: rec.value })),
  };
}

/** 读取独立 `.kicad_sym` 库文件中的符号定义。 */
export function loadKicadSymbolLib(filePath: string): KiSymbol[] {
  const abs = path.resolve(String(filePath || "").trim());
  const text = fs.readFileSync(abs, "utf8");
  const root = parseKicadSexpr(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  if (head(root) !== "kicad_symbol_lib") {
    throw new Error("root tag must be kicad_symbol_lib: " + abs);
  }
  const out: KiSymbol[] = [];
  for (const sym of children(root, "symbol")) {
    const parsed = parseLibSymbol(sym);
    if (parsed) out.push(parsed);
  }
  return out;
}

function parseLabel(node: KicadNode): KiLabel | null {
  const text = atomAt(node, 1);
  const at = atOf(node);
  if (!text || !at) return null;
  return {
    text,
    at: { x: at.x, y: at.y },
    ang: at.ang,
    shape: prop1(node, "shape") || "passive",
    hidden: hidden(node),
    size: effectSize(node),
  };
}

function parseSheet(node: KicadNode): KiSheet | null {
  const at = atOf(node);
  const size = xyOf(node, "size");
  if (!at || !size) return null;
  const props = propMap(node);
  const pins: KiSheet["pins"] = [];
  for (const pin of children(node, "pin")) {
    const pat = atOf(pin);
    if (!pat) continue;
    pins.push({
      name: atomAt(pin, 1),
      shape: atomAt(pin, 2) || "passive",
      at: { x: pat.x, y: pat.y },
    });
  }
  return {
    at: { x: at.x, y: at.y },
    size,
    name: props.get("Sheetname")?.value || "SHEET",
    file: props.get("Sheetfile")?.value || "",
    nameAt: fieldMm(node, "Sheetname"),
    fileAt: fieldMm(node, "Sheetfile"),
    pins,
  };
}

function parseInstance(node: KicadNode): KiInst | null {
  const libId = prop1(node, "lib_id");
  const at = atOf(node);
  if (!libId || !at) return null;
  const props = propMap(node);
  const mirrorRaw = prop1(node, "mirror");
  const mirror = mirrorRaw === "x" || mirrorRaw === "y" ? mirrorRaw : "";
  const unit = Number(prop1(node, "unit") || "1");
  const convert = Number(prop1(node, "convert") || "1");
  return {
    libId,
    at: { x: at.x, y: at.y },
    ang: at.ang,
    mirror,
    unit: Number.isFinite(unit) && unit > 0 ? unit : 1,
    convert: Number.isFinite(convert) && convert > 0 ? convert : 1,
    ref: props.get("Reference")?.value || "",
    value: props.get("Value")?.value || "",
    footprint: props.get("Footprint")?.value || "",
    hideRef: !!props.get("Reference")?.hide,
    hideValue: !!props.get("Value")?.hide,
    refAt: fieldAt(node, "Reference"),
    valAt: fieldAt(node, "Value"),
  };
}

function fieldMm(node: KicadNode, name: string): { x: number; y: number } | null {
  const at = fieldAt(node, name);
  return at ? { x: at.x, y: at.y } : null;
}

function fieldAt(node: KicadNode, name: string) {
  for (const p of children(node, "property")) {
    if (atomAt(p, 1) !== name) continue;
    const at = atOf(p);
    if (!at) return null;
    return { x: at.x, y: at.y, ang: at.ang, size: effectSize(p) };
  }
  return null;
}

function parseGraphic(node: KicadNode): KiGraphic | null {
  const tag = head(node);
  if (tag === "polyline" || tag === "bezier") {
    const pts = ptsOf(node);
    if (pts.length < 2) return null;
    return { kind: "poly", pts };
  }
  if (tag === "rectangle") {
    const a = xyOf(node, "start");
    const b = xyOf(node, "end");
    if (!a || !b) return null;
    return { kind: "rect", a, b, filled: outlineFill(node) };
  }
  if (tag === "circle") {
    const c = xyOf(node, "center");
    const r = Number(prop1(node, "radius"));
    if (!c || !Number.isFinite(r)) return null;
    return { kind: "circle", c, r };
  }
  if (tag === "arc") {
    const start = xyOf(node, "start");
    const mid = xyOf(node, "mid");
    const end = xyOf(node, "end");
    if (!start || !mid || !end) return null;
    return { kind: "arc", start, mid, end };
  }
  if (tag === "text" || tag === "text_box") {
    const at = atOf(node);
    const text = atomAt(node, 1);
    if (!at || !text) return null;
    const font = child(child(node, "effects") || node, "font");
    const sizeNode = font ? child(font, "size") : undefined;
    return {
      kind: "text",
      at: { x: at.x, y: at.y },
      ang: at.ang,
      text,
      size: sizeNode ? num(sizeNode, 1, 1.27) : 1.27,
    };
  }
  return null;
}

function seg(node: KicadNode): { a: Pt; b: Pt } | null {
  const pts = ptsOf(node);
  if (pts.length < 2) return null;
  return { a: pts[0], b: pts[1] };
}

export function parseKicadSchText(text: string, absPath: string): KiSheetFile {
  const root = parseKicadSexpr(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  if (head(root) !== "kicad_sch") {
    throw new Error("root tag must be kicad_sch: " + absPath);
  }
  const paperNode = child(root, "paper");
  const paper = paperNode ? atomAt(paperNode, 1) || "A4" : "A4";
  const portrait = paperNode
    ? paperNode.kids.some((k) => !k.isList && k.atom === "portrait")
    : false;
  let userWidth = 0;
  let userHeight = 0;
  if (paperNode) {
    const w = child(paperNode, "width");
    const h = child(paperNode, "height");
    userWidth = w ? num(w, 1, 0) : num(paperNode, 2, 0);
    userHeight = h ? num(h, 1, 0) : num(paperNode, 3, 0);
  }
  const file: KiSheetFile = {
    absPath,
    paper,
    userWidth,
    userHeight,
    portrait,
    symbols: [],
    wires: [],
    buses: [],
    busEntries: [],
    junctions: [],
    labels: [],
    globalLabels: [],
    hierLabels: [],
    instances: [],
    sheets: [],
    graphics: [],
    noConnects: [],
    images: 0,
    tables: 0,
  };
  const libs = child(root, "lib_symbols");
  if (libs) {
    for (const sym of children(libs, "symbol")) {
      const parsed = parseLibSymbol(sym);
      if (parsed) file.symbols.push(parsed);
    }
  }
  for (const kid of root.kids) {
    if (!kid.isList) continue;
    const tag = head(kid);
    if (tag === "wire") {
      const s = seg(kid);
      if (s) file.wires.push(s);
    } else if (tag === "bus") {
      const s = seg(kid);
      if (s) file.buses.push(s);
    } else if (tag === "bus_entry") {
      const at = atOf(kid);
      const size = xyOf(kid, "size");
      if (at && size) file.busEntries.push({ at: { x: at.x, y: at.y }, size });
    } else if (tag === "junction") {
      const at = atOf(kid);
      if (at) file.junctions.push({ x: at.x, y: at.y });
    } else if (tag === "label") {
      const lb = parseLabel(kid);
      if (lb) file.labels.push(lb);
    } else if (tag === "global_label") {
      const lb = parseLabel(kid);
      if (lb) file.globalLabels.push(lb);
    } else if (tag === "hierarchical_label") {
      const lb = parseLabel(kid);
      if (lb) file.hierLabels.push(lb);
    } else if (tag === "symbol") {
      const inst = parseInstance(kid);
      if (inst) file.instances.push(inst);
    } else if (tag === "sheet") {
      const sheet = parseSheet(kid);
      if (sheet) file.sheets.push(sheet);
    } else if (tag === "no_connect") {
      const at = atOf(kid);
      if (at) file.noConnects.push({ x: at.x, y: at.y });
    } else if (tag === "image") {
      file.images += 1;
    } else if (tag === "table") {
      file.tables += 1;
    } else {
      const g = parseGraphic(kid);
      if (g) file.graphics.push(g);
    }
  }
  return file;
}

export function loadKicadSchProject(rootFile: string): KiSheetFile[] {
  const rootAbs = path.resolve(rootFile);
  const out: KiSheetFile[] = [];
  const seen = new Map<string, KiSheetFile>();
  const stack: string[] = [];

  const load = (abs: string, depth: number) => {
    const key = path.resolve(abs);
    const cached = seen.get(key);
    if (cached) return;
    if (stack.includes(key)) {
      throw new Error("cyclic sheet: " + key);
    }
    if (depth > MAX_DEPTH) {
      throw new Error("sheet depth exceeds " + MAX_DEPTH + ": " + key);
    }
    if (out.length >= MAX_PAGES) {
      throw new Error("sheet count exceeds " + MAX_PAGES);
    }
    if (!fs.existsSync(key)) {
      throw new Error("sheet file not found: " + key);
    }
    stack.push(key);
    const text = fs.readFileSync(key, "utf8");
    const file = parseKicadSchText(text, key);
    seen.set(key, file);
    out.push(file);
    for (const sheet of file.sheets) {
      if (!sheet.file) continue;
      const child = path.resolve(path.dirname(key), sheet.file);
      load(child, depth + 1);
    }
    stack.pop();
  };

  load(rootAbs, 1);
  return out;
}
