/**
 * HQSch version-4 明文 sexpr → SchPageDto 风格 scene（子集预览）。
 * 对齐 SchDtoBuild：导线 / 页标注 / part+nview / global|port|offpage / drawn 层次块 / titleblk。
 */
import fs from "fs";
import path from "path";
import zlib from "zlib";
import {
  SList,
  atomChild,
  child,
  children,
  colorChild,
  isList,
  listName,
  numChild,
  parseSexpr,
  pointChild,
} from "./sexpr";
import type {
  Pt,
  SchPageDto,
  SchPrim,
  SchPrimRole,
  SchSceneDoc,
  SchSelGroup,
  SchSelKind,
} from "./types";

type SymGeom = {
  name: string;
  lines: { a: Pt; b: Pt; color?: string }[];
  rects: { a: Pt; b: Pt; color?: string; filled?: boolean }[];
  ellipses: { a: Pt; b: Pt; color?: string }[];
  polys: { pts: Pt[]; color?: string; closed?: boolean }[];
  pins: { start: Pt; hot: Pt; name: string }[];
  texts: { at: Pt; text: string; fontHt?: number }[];
  bbox: { a: Pt; b: Pt } | null;
  pinNamesVisible: boolean;
};

type PackageDef = {
  name: string;
  lib: string;
  homo: boolean;
  cells: { nview: SymGeom }[];
};

type DesignCache = {
  packages: PackageDef[];
  globals: Map<string, SymGeom>;
  ports: Map<string, SymGeom>;
  offpages: Map<string, SymGeom>;
  titles: Map<string, SymGeom>;
};

type ThemeColors = {
  wire: string;
  alias: string;
  ink: string;
  text: string;
  pageInk: string;
};

export type SchLoadOpts = {
  /** 对齐 SchDtoBuild dark；默认 light。 */
  dark?: boolean;
};

function themeColors(dark: boolean): ThemeColors {
  return dark
    ? {
        wire: "#78b4e6",
        alias: "#ff8c8c",
        ink: "#c8d2e6",
        text: "#e6e6e6",
        pageInk: "#c8c8d2",
      }
    : {
        wire: "#286ec8",
        alias: "#c82828",
        ink: "#286ec8",
        text: "#141414",
        pageInk: "#1e1e1e",
      };
}

/** 深色主题下过暗的文件色抬亮，避免看不见。 */
function adaptColor(hex: string | null | undefined, dark: boolean, fallback: string): string {
  if (!hex) return fallback;
  if (!dark) return hex;
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  if (lum >= 0.45) return hex;
  const lift = (c: number) => Math.min(255, Math.round(c + (255 - c) * 0.55));
  const rr = lift(r).toString(16).padStart(2, "0");
  const gg = lift(g).toString(16).padStart(2, "0");
  const bb = lift(b).toString(16).padStart(2, "0");
  return "#" + rr + gg + bb;
}

function flipY(y: number): number {
  return -y;
}

function mirrorX(x: number, cx: number): number {
  return 2 * cx - x;
}

function rot90(x: number, y: number, cx: number, cy: number): Pt {
  return { x: -(y - cy) + cx, y: x - cx + cy };
}

/** 符号局部 → 预览 mil（Y 向下）。 */
function mapLocal(
  local: Pt,
  locX: number,
  locY: number,
  rot: number,
  mir: number
): Pt {
  let x = local.x + locX;
  let y = -local.y + locY;
  if (mir) x = mirrorX(x, locX);
  const turns = ((rot % 4) + 4) % 4;
  for (let i = 0; i < turns; i++) {
    const p = rot90(x, y, locX, locY);
    x = p.x;
    y = p.y;
  }
  return { x, y: flipY(y) };
}

function emptyPage(title: string): SchPageDto {
  return { title, box: null, prims: [], groups: [] };
}

function uniteBox(page: SchPageDto, p: Pt) {
  if (!page.box) {
    page.box = { x: p.x, y: p.y, w: 0.1, h: 0.1 };
    return;
  }
  const x0 = Math.min(page.box.x, p.x);
  const y0 = Math.min(page.box.y, p.y);
  const x1 = Math.max(page.box.x + page.box.w, p.x);
  const y1 = Math.max(page.box.y + page.box.h, p.y);
  page.box = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

function beginGroup(
  page: SchPageDto,
  kind: SchSelKind,
  title: string,
  value = "",
  detail = ""
): number {
  const id = page.groups.length;
  const g: SchSelGroup = { id, kind, title, value, detail, connPts: [] };
  page.groups.push(g);
  return id;
}

function pushConn(page: SchPageDto, gid: number, pt: Pt) {
  const g = page.groups[gid];
  if (!g) return;
  if (!g.connPts) g.connPts = [];
  g.connPts.push(pt);
}

function tagLast(page: SchPageDto, gid: number, role: SchPrimRole) {
  const p = page.prims[page.prims.length - 1];
  if (!p || gid < 0) return;
  p.groupId = gid;
  p.role = role;
}

function pushLine(
  page: SchPageDto,
  a: Pt,
  b: Pt,
  color: string,
  width: number
) {
  if (Math.hypot(a.x - b.x, a.y - b.y) < 0.2) return;
  const prim: SchPrim = {
    kind: "line",
    pts: [a, b],
    color,
    width,
  };
  page.prims.push(prim);
  uniteBox(page, a);
  uniteBox(page, b);
}

function pushText(
  page: SchPageDto,
  pos: Pt,
  text: string,
  color: string,
  fontHt: number
) {
  if (!text) return;
  page.prims.push({
    kind: "text",
    pts: [pos],
    text,
    color,
    fontHt: fontHt > 0 ? fontHt : 0,
  });
  uniteBox(page, pos);
}

function parsePointList(list: SList | null): Pt | null {
  if (!list || list.kids.length < 2) return null;
  const x = Number(list.kids[0]);
  const y = Number(list.kids[1]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

function readGeomInto(sym: SymGeom, node: SList) {
  if (node.tag === "line") {
    const a = pointChild(node, "start");
    const b = pointChild(node, "end");
    if (a && b) {
      sym.lines.push({ a, b, color: colorChild(node, "c") || undefined });
    }
    return;
  }
  if (node.tag === "rect") {
    const a = pointChild(node, "min");
    const b = pointChild(node, "max");
    if (a && b) {
      const fs = numChild(node, "fs", 1);
      sym.rects.push({
        a,
        b,
        color: colorChild(node, "c") || undefined,
        filled: fs === 0,
      });
    }
    return;
  }
  if (node.tag === "ellipse") {
    const a = pointChild(node, "min");
    const b = pointChild(node, "max");
    if (a && b) {
      sym.ellipses.push({ a, b, color: colorChild(node, "c") || undefined });
    }
    return;
  }
  if (node.tag === "polyline" || node.tag === "bezier") {
    const ptsNode = child(node, "pts");
    const pts: Pt[] = [];
    if (ptsNode) {
      for (const k of ptsNode.kids) {
        if (!isList(k) || k.tag !== "xy") continue;
        const p = parsePointList(k);
        if (p) pts.push(p);
      }
    }
    if (pts.length >= 2) {
      sym.polys.push({
        pts,
        color: colorChild(node, "c") || undefined,
        closed: numChild(node, "closed", 0) === 1,
      });
    }
    return;
  }
  if (node.tag === "arc") {
    const a = pointChild(node, "min");
    const b = pointChild(node, "max");
    if (a && b) {
      // 半椭圆折线近似（对齐 SchDtoBuild）
      const cx = (a.x + b.x) / 2;
      const cy = (a.y + b.y) / 2;
      const rx = Math.abs(b.x - a.x) / 2;
      const ry = Math.abs(b.y - a.y) / 2;
      const pts: Pt[] = [];
      const seg = 24;
      for (let i = 0; i <= seg; i++) {
        const ang = (Math.PI * i) / seg;
        pts.push({ x: cx + rx * Math.cos(ang), y: cy - ry * Math.sin(ang) });
      }
      sym.polys.push({
        pts,
        color: colorChild(node, "c") || undefined,
      });
    }
    return;
  }
  if (node.tag === "text") {
    const at = pointChild(node, "at");
    const s = atomChild(node, "s") || "";
    if (at && s) {
      const min = pointChild(node, "min");
      const max = pointChild(node, "max");
      let fontHt = 8;
      if (min && max) {
        const h = Math.abs(max.y - min.y);
        if (h >= 2 && h <= 400) fontHt = h;
      }
      sym.texts.push({ at, text: s, fontHt });
    }
    return;
  }
  if (node.tag === "pin") {
    const start = pointChild(node, "start");
    const hot = pointChild(node, "hot");
    const name = atomChild(node, "nm") || "";
    if (start && hot) sym.pins.push({ start, hot, name });
  }
}

function parseSymbol(node: SList): SymGeom {
  const name = listName(node);
  const sym: SymGeom = {
    name,
    lines: [],
    rects: [],
    ellipses: [],
    polys: [],
    pins: [],
    texts: [],
    bbox: null,
    pinNamesVisible: numChild(node, "pinnamevis", 1) !== 0,
  };
  const bbox = child(node, "bbox");
  if (bbox) {
    const p1 = pointChild(bbox, "p1");
    const p2 = pointChild(bbox, "p2");
    if (p1 && p2) sym.bbox = { a: p1, b: p2 };
  }
  for (const k of node.kids) {
    if (!isList(k)) continue;
    readGeomInto(sym, k);
  }
  return sym;
}

function parseCache(cacheNode: SList | null): DesignCache {
  const cache: DesignCache = {
    packages: [],
    globals: new Map(),
    ports: new Map(),
    offpages: new Map(),
    titles: new Map(),
  };
  if (!cacheNode) return cache;
  for (const k of cacheNode.kids) {
    if (!isList(k)) continue;
    if (k.tag === "package") {
      const name = listName(k);
      const lib = atomChild(k, "lib") || "";
      const homo = numChild(k, "homo", 0) === 1;
      const cells: { nview: SymGeom }[] = [];
      for (const cell of children(k, "cell")) {
        const nv = child(cell, "nview") || children(cell, "nview")[0];
        if (nv) cells.push({ nview: parseSymbol(nv) });
      }
      // 有的写出把 nview 直接挂在 package 下
      if (!cells.length) {
        const nv = child(k, "nview");
        if (nv) cells.push({ nview: parseSymbol(nv) });
      }
      cache.packages.push({ name, lib, homo, cells });
      continue;
    }
    if (k.tag === "global") {
      const s = parseSymbol(k);
      cache.globals.set(s.name, s);
      continue;
    }
    if (k.tag === "port") {
      const s = parseSymbol(k);
      cache.ports.set(s.name, s);
      continue;
    }
    if (k.tag === "offpage") {
      const s = parseSymbol(k);
      cache.offpages.set(s.name, s);
      continue;
    }
    if (k.tag === "title") {
      const s = parseSymbol(k);
      cache.titles.set(s.name, s);
    }
  }
  return cache;
}

function findPackage(
  cache: DesignCache,
  pkgName: string,
  libName: string
): PackageDef | null {
  const base = (s: string) => path.basename(s).toLowerCase();
  let hit =
    cache.packages.find(
      (p) =>
        p.name === pkgName &&
        (!libName || !p.lib || base(p.lib) === base(libName))
    ) || null;
  if (!hit) hit = cache.packages.find((p) => p.name === pkgName) || null;
  return hit;
}

function addSymbol(
  page: SchPageDto,
  sym: SymGeom,
  locX: number,
  locY: number,
  rot: number,
  mir: number,
  refDes: string,
  value: string,
  detail: string,
  showPinNames: boolean,
  theme: ThemeColors,
  dark: boolean
): number {
  let title = refDes;
  if (!title || title.startsWith("$")) title = sym.name;
  const gid = beginGroup(page, "symbol", title, value, detail);
  const ink = theme.ink;
  const textInk = theme.text;

  for (const ln of sym.lines) {
    pushLine(
      page,
      mapLocal(ln.a, locX, locY, rot, mir),
      mapLocal(ln.b, locX, locY, rot, mir),
      adaptColor(ln.color, dark, ink),
      1.4
    );
    tagLast(page, gid, "symbolBody");
  }
  for (const r of sym.rects) {
    const a = mapLocal(r.a, locX, locY, rot, mir);
    const b = mapLocal(r.b, locX, locY, rot, mir);
    page.prims.push({
      kind: "rect",
      pts: [a, b],
      color: adaptColor(r.color, dark, ink),
      width: 1.4,
      filled: !!r.filled,
      groupId: gid,
      role: "symbolBody",
    });
    uniteBox(page, a);
    uniteBox(page, b);
  }
  for (const el of sym.ellipses) {
    const a = mapLocal(el.a, locX, locY, rot, mir);
    const b = mapLocal(el.b, locX, locY, rot, mir);
    page.prims.push({
      kind: "ellipse",
      pts: [a, b],
      color: adaptColor(el.color, dark, ink),
      width: 1.4,
      groupId: gid,
      role: "symbolBody",
    });
    uniteBox(page, a);
    uniteBox(page, b);
  }
  for (const pl of sym.polys) {
    const pts = pl.pts.map((p) => mapLocal(p, locX, locY, rot, mir));
    if (pts.length < 2) continue;
    page.prims.push({
      kind: "poly",
      pts,
      color: adaptColor(pl.color, dark, ink),
      width: 1.4,
      closed: !!pl.closed,
      groupId: gid,
      role: "symbolBody",
    });
    for (const p of pts) uniteBox(page, p);
  }
  for (const pin of sym.pins) {
    const a = mapLocal(pin.start, locX, locY, rot, mir);
    const b = mapLocal(pin.hot, locX, locY, rot, mir);
    pushLine(page, a, b, ink, 1.2);
    tagLast(page, gid, "symbolPin");
    pushConn(page, gid, b);
    if (
      showPinNames &&
      pin.name &&
      pin.name !== "~" &&
      !pin.name.startsWith("$")
    ) {
      pushText(
        page,
        { x: b.x + 2, y: b.y - 2 },
        pin.name,
        textInk,
        8
      );
      tagLast(page, gid, "symbolText");
    }
  }
  for (const t of sym.texts) {
    if (t.text.startsWith("$") || t.text.includes("TitleBlock")) continue;
    pushText(
      page,
      mapLocal(t.at, locX, locY, rot, mir),
      t.text,
      textInk,
      t.fontHt || 8
    );
    tagLast(page, gid, "symbolText");
  }
  if (refDes && !refDes.startsWith("$")) {
    let pos: Pt;
    if (sym.bbox) {
      pos = mapLocal(sym.bbox.a, locX, locY, rot, mir);
      pos = { x: pos.x + 4, y: pos.y - 6 };
    } else {
      pos = { x: locX + 4, y: flipY(locY) - 6 };
    }
    pushText(page, pos, refDes, textInk, 8);
    tagLast(page, gid, "symbolText");
  }
  if (value && value.length <= 24) {
    let pos: Pt;
    if (sym.bbox) {
      pos = mapLocal(sym.bbox.b, locX, locY, rot, mir);
      pos = { x: pos.x + 4, y: pos.y + 10 };
    } else {
      pos = { x: locX + 4, y: flipY(locY) + 10 };
    }
    pushText(page, pos, value, textInk, 8);
    tagLast(page, gid, "symbolText");
  }
  return gid;
}

function addWires(
  pageNode: SList,
  page: SchPageDto,
  theme: ThemeColors
) {
  const emitNet = (net: SList, bus: boolean) => {
    const netName = listName(net);
    for (const w of children(net, "wire")) {
      const a0 = pointChild(w, "start");
      const b0 = pointChild(w, "end");
      if (!a0 || !b0) continue;
      const a = { x: a0.x, y: flipY(a0.y) };
      const b = { x: b0.x, y: flipY(b0.y) };
      let title = netName;
      if (!title || title.startsWith("$")) title = atomChild(w, "nm") || "";
      if (title.startsWith("$")) title = "";
      const gid = beginGroup(
        page,
        "wire",
        title,
        "",
        bus ? "bus" : ""
      );
      pushLine(page, a, b, theme.wire, bus ? 3 : 1.4);
      tagLast(page, gid, "wire");
      pushConn(page, gid, a);
      pushConn(page, gid, b);
      for (const al of children(w, "alias")) {
        const name = atomChild(al, "nm") || "";
        if (!name || name.startsWith("$") || name === "~") continue;
        const loc = pointChild(al, "at") || pointChild(al, "loc");
        const pos = loc
          ? { x: loc.x, y: flipY(loc.y) }
          : { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        pushText(page, pos, name, theme.alias, 8);
        tagLast(page, gid, "wireAlias");
      }
    }
    // bus 内嵌套 net
    for (const nested of children(net, "net")) emitNet(nested, false);
  };
  for (const net of children(pageNode, "net")) emitNet(net, false);
  for (const bus of children(pageNode, "bus")) emitNet(bus, true);
}

function addPageGfx(
  pageNode: SList,
  page: SchPageDto,
  theme: ThemeColors,
  dark: boolean
) {
  for (const ln of children(pageNode, "lineinst")) {
    const a0 = pointChild(ln, "start");
    const b0 = pointChild(ln, "end");
    if (!a0 || !b0) continue;
    pushLine(
      page,
      { x: a0.x, y: flipY(a0.y) },
      { x: b0.x, y: flipY(b0.y) },
      adaptColor(colorChild(ln, "c"), dark, theme.pageInk),
      1.2
    );
  }
  for (const r of children(pageNode, "rectinst")) {
    const a0 = pointChild(r, "min");
    const b0 = pointChild(r, "max");
    if (!a0 || !b0) continue;
    const a = { x: a0.x, y: flipY(a0.y) };
    const b = { x: b0.x, y: flipY(b0.y) };
    page.prims.push({
      kind: "rect",
      pts: [a, b],
      color: adaptColor(colorChild(r, "c"), dark, theme.pageInk),
      width: 1.2,
      filled: numChild(r, "fs", 1) === 0,
    });
    uniteBox(page, a);
    uniteBox(page, b);
  }
  for (const pl of children(pageNode, "polylineinst")) {
    const ptsNode = child(pl, "pts");
    const pts: Pt[] = [];
    if (ptsNode) {
      for (const k of ptsNode.kids) {
        if (!isList(k) || k.tag !== "xy") continue;
        const p = parsePointList(k);
        if (p) pts.push({ x: p.x, y: flipY(p.y) });
      }
    }
    if (pts.length < 2) continue;
    page.prims.push({
      kind: "poly",
      pts,
      color: theme.pageInk,
      width: 1.2,
    });
    for (const p of pts) uniteBox(page, p);
  }
  for (const t of children(pageNode, "textinst")) {
    const s = atomChild(t, "s") || "";
    if (!s || s.startsWith("$")) continue;
    let loc = pointChild(t, "at");
    const min = pointChild(t, "min");
    const max = pointChild(t, "max");
    if ((!loc || (Math.abs(loc.x) < 1 && Math.abs(loc.y) < 1)) && min && max) {
      loc = { x: 0.5 * (min.x + max.x), y: 0.5 * (min.y + max.y) };
    }
    if (!loc) continue;
    let fontHt = 8;
    if (min && max) {
      const h = Math.abs(max.y - min.y);
      if (h >= 2 && h <= 400) fontHt = h;
    }
    pushText(
      page,
      { x: loc.x, y: flipY(loc.y) },
      s,
      adaptColor(colorChild(t, "c"), dark, theme.text),
      fontHt
    );
  }
}

function addParts(
  pageNode: SList,
  cache: DesignCache,
  page: SchPageDto,
  theme: ThemeColors,
  dark: boolean
) {
  for (const part of children(pageNode, "part")) {
    const pkgName = atomChild(part, "pkg") || "";
    const lib = atomChild(part, "lib") || "";
    const at = pointChild(part, "at");
    if (!at || !pkgName) continue;
    const pkg = findPackage(cache, pkgName, lib);
    if (!pkg || !pkg.cells.length) continue;
    const cell = pkg.cells[0];
    const ref = atomChild(part, "ref") || listName(part) || "";
    const value = atomChild(part, "value") || "";
    const rot = numChild(part, "rot", 0);
    const mir = numChild(part, "mirror", 0);
    addSymbol(
      page,
      cell.nview,
      at.x,
      at.y,
      rot,
      mir,
      ref,
      value,
      pkgName,
      cell.nview.pinNamesVisible,
      theme,
      dark
    );
  }
}

function addSymbolInsts(
  pageNode: SList,
  cache: DesignCache,
  page: SchPageDto,
  theme: ThemeColors,
  dark: boolean
) {
  const draw = (
    inst: SList,
    map: Map<string, SymGeom>,
    isPower: boolean
  ) => {
    const symName =
      atomChild(inst, "sym") || atomChild(inst, "nm") || listName(inst);
    const at = pointChild(inst, "at");
    if (!at || !symName) return;
    const sym = map.get(symName);
    if (!sym) return;
    let label = "";
    if (isPower) {
      label = atomChild(inst, "nm") || symName;
      if (/ARROW|FIELD|GND_/i.test(label)) {
        if (/GND/i.test(label)) label = "GND";
        else if (/VCC/i.test(label)) label = "VCC";
        else label = "";
      }
    }
    addSymbol(
      page,
      sym,
      at.x,
      at.y,
      numChild(inst, "rot", 0),
      numChild(inst, "mirror", 0),
      label,
      "",
      sym.name,
      false,
      theme,
      dark
    );
  };
  for (const g of children(pageNode, "global")) draw(g, cache.globals, true);
  for (const p of children(pageNode, "port")) draw(p, cache.ports, false);
  for (const o of children(pageNode, "offpage")) draw(o, cache.offpages, false);
  // titleblk 内嵌 syminst（§8.5）
  for (const t of children(pageNode, "titleblk")) {
    const inst = child(t, "syminst");
    if (inst) draw(inst, cache.titles, false);
  }
}

/**
 * 层次块 drawn：方框 + portinst 短线/名（hot/start 已是页绝对坐标）。
 */
function addDrawn(
  pageNode: SList,
  page: SchPageDto,
  theme: ThemeColors,
  dark: boolean
) {
  const STUB = 12;
  for (const drawn of children(pageNode, "drawn")) {
    const min = pointChild(drawn, "min");
    const max = pointChild(drawn, "max");
    if (!min || !max) continue;
    const ink = adaptColor(colorChild(drawn, "c"), dark, theme.ink);
    const ref =
      atomChild(drawn, "ref") ||
      atomChild(drawn, "nm") ||
      atomChild(drawn, "cview") ||
      "";
    const value = atomChild(drawn, "value") || "";
    const detail = atomChild(drawn, "cview") || "";
    const gid = beginGroup(page, "symbol", ref || value, value, detail);

    const a = { x: min.x, y: flipY(min.y) };
    const b = { x: max.x, y: flipY(max.y) };
    page.prims.push({
      kind: "rect",
      pts: [a, b],
      color: ink,
      width: 1.8,
      filled: false,
      groupId: gid,
      role: "symbolBody",
    });
    uniteBox(page, a);
    uniteBox(page, b);

    const x0 = Math.min(min.x, max.x);
    const x1 = Math.max(min.x, max.x);
    const y0 = Math.min(min.y, max.y);
    const y1 = Math.max(min.y, max.y);

    const ports = children(drawn, "portinst").concat(
      children(drawn, "portinstbus")
    );
    for (const pi of ports) {
      const hot = pointChild(pi, "hot") || pointChild(pi, "start");
      if (!hot) continue;
      const name = atomChild(pi, "nm") || "";
      const dl = Math.abs(hot.x - x0);
      const dr = Math.abs(hot.x - x1);
      const db = Math.abs(hot.y - y0);
      const dt = Math.abs(hot.y - y1);
      const edge = Math.min(dl, dr, db, dt);
      const outer = { x: hot.x, y: hot.y };
      if (edge === dl) outer.x = hot.x - STUB;
      else if (edge === dr) outer.x = hot.x + STUB;
      else if (edge === db) outer.y = hot.y - STUB;
      else outer.y = hot.y + STUB;

      const p0 = { x: hot.x, y: flipY(hot.y) };
      const p1 = { x: outer.x, y: flipY(outer.y) };
      pushLine(page, p0, p1, ink, 1.2);
      tagLast(page, gid, "symbolPin");
      pushConn(page, gid, p0);
      if (name && name !== "~" && !name.startsWith("$")) {
        // 名写在短线外侧
        const tx =
          edge === dl
            ? p1.x - 2
            : edge === dr
              ? p1.x + 2
              : p1.x + 2;
        const ty =
          edge === db || edge === dt ? p1.y : p1.y - 2;
        pushText(page, { x: tx, y: ty }, name, theme.text, 8);
        tagLast(page, gid, "symbolText");
      }
    }

    // Reference / Value：优先 attrs 上绝对坐标
    let refAt: Pt | null = null;
    let valAt: Pt | null = null;
    const attrs = child(drawn, "attrs");
    if (attrs) {
      for (const aNode of attrs.kids) {
        if (!isList(aNode) || aNode.tag !== "attr") continue;
        const an = typeof aNode.kids[0] === "string" ? aNode.kids[0] : "";
        const loc = pointChild(aNode, "at");
        if (!loc) continue;
        if (an === "Reference" || an === "Part Reference") {
          refAt = { x: loc.x, y: flipY(loc.y) };
        } else if (an === "Value") {
          valAt = { x: loc.x, y: flipY(loc.y) };
        }
      }
    }
    if (ref && !ref.startsWith("$")) {
      const pos = refAt || {
        x: (x0 + x1) / 2,
        y: flipY(y1) - 8,
      };
      pushText(page, pos, ref, theme.text, 10);
      tagLast(page, gid, "symbolText");
    }
    if (value && value.length <= 48) {
      const pos = valAt || {
        x: (x0 + x1) / 2,
        y: flipY(y0) + 12,
      };
      pushText(page, pos, value, theme.text, 10);
      tagLast(page, gid, "symbolText");
    }
  }
}

function projectPage(
  pageNode: SList,
  cache: DesignCache,
  title: string,
  theme: ThemeColors,
  dark: boolean
): SchPageDto {
  const page = emptyPage(title || listName(pageNode) || "PAGE");
  addPageGfx(pageNode, page, theme, dark);
  addWires(pageNode, page, theme);
  addParts(pageNode, cache, page, theme, dark);
  addDrawn(pageNode, page, theme, dark);
  addSymbolInsts(pageNode, cache, page, theme, dark);
  if (page.box) {
    const m = Math.max(40, Math.max(page.box.w, page.box.h) * 0.04);
    page.box = {
      x: page.box.x - m,
      y: page.box.y - m,
      w: page.box.w + 2 * m,
      h: page.box.h + 2 * m,
    };
  }
  return page;
}

/**
 * 读 .HQSch（明文 sexpr v4）→ SchSceneDoc。
 */
export function loadHqschScene(
  absPath: string,
  opts?: SchLoadOpts
): SchSceneDoc {
  const dark = !!(opts && opts.dark);
  const theme = themeColors(dark);
  const abs = path.resolve(absPath);
  const raw = fs.readFileSync(abs, "utf8");
  // 拒绝明显 Binary / zlib
  if (raw.charCodeAt(0) === 0x78 || raw.includes("\0")) {
    throw new Error(
      "HQSch binary/zlib not supported in lite TS preview (need version-4 sexpr)"
    );
  }
  const root = parseSexpr(raw);
  if (!isList(root) || root.tag !== "hqsch") {
    throw new Error("root tag must be hqsch");
  }
  const version = numChild(root, "version", 0);
  if (version < 3.9 || version >= 5) {
    // 允许 4 / 4.0；对 3.x sexpr 尽力而为但标注
    if (version > 0 && version < 3.9) {
      // still try
    } else if (version >= 5) {
      throw new Error("unsupported HQSch sexpr version: " + version);
    }
  }
  const cache = parseCache(child(root, "cache"));
  const pages: SchPageDto[] = [];
  for (const sch of children(root, "schematic")) {
    const schName = listName(sch);
    for (const pg of children(sch, "page")) {
      const title =
        (schName ? schName + "/" : "") + (listName(pg) || "PAGE");
      const dto = projectPage(pg, cache, title, theme, dark);
      if (!dto.box && !dto.prims.length) continue;
      pages.push(dto);
    }
  }
  if (!pages.length) {
    throw new Error("HQSch has no drawable pages: " + abs);
  }
  return {
    fmt: "sch-dto-1",
    version: version || 4,
    path: abs,
    theme: dark ? "dark" : "light",
    pageCount: pages.length,
    pages,
  };
}

/** gzip JSON（API 与 PCB scene 一样可带 Content-Encoding）。 */
export function hqschSceneToGzip(doc: SchSceneDoc): Buffer {
  return zlib.gzipSync(Buffer.from(JSON.stringify(doc), "utf8"), {
    level: 6,
  });
}

export function isHqschPath(p: string): boolean {
  return path.extname(p).toLowerCase() === ".hqsch";
}
