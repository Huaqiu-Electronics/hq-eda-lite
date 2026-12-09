/**
 * HQSch 放置 / 删除连接符号（电源/地/页间/端口）。
 * 对齐 yuanlitu place_symbol（kind 1 全局 / 2 页间 / 3 端口）。
 * API 坐标：mil，Y 向下；落盘 Y 向上。
 */
import fs from "fs";
import path from "path";
import {
  atomChild,
  children,
  isList,
  listName,
  numChild,
  parseSexpr,
  pointChild,
  type SExpr,
  type SList,
} from "./sexpr";
import { boardError } from "../board/boardEdit";

export type SchPt = { x: number; y: number };

export type SchSymbolKind = "global" | "offpage" | "port";

export type PlaceSchSymbolInput = {
  schematic?: string;
  sch?: string;
  page?: string;
  /** global|power|ground|offpage|port；power/ground → global */
  kind?: unknown;
  type?: unknown;
  /** 符号定义名（cache / 库内 global|offpage|port 名） */
  symbol?: unknown;
  sym?: unknown;
  name?: unknown;
  /** 显示/网络名；省略则按电源/地启发式或符号名 */
  net?: unknown;
  libPath?: unknown;
  library?: unknown;
  lib?: unknown;
  x?: unknown;
  y?: unknown;
  rot?: unknown;
  mirror?: unknown;
  snap_to_grid?: unknown;
  snapToGrid?: unknown;
  grid?: unknown;
};

export type PlaceSchSymbolResult = {
  schematic: string;
  page: string;
  id: number;
  guid: number;
  kind: SchSymbolKind;
  symbol: string;
  net: string;
  lib: string;
  x: number;
  y: number;
  rot: number;
  mirror: number;
  cacheInserted: boolean;
};

export type DeleteSchSymbolInput = {
  schematic?: string;
  sch?: string;
  page?: string;
  id?: unknown;
  /** 按符号定义名 + 可选 net 匹配 */
  symbol?: unknown;
  sym?: unknown;
  net?: unknown;
  kind?: unknown;
};

export type DeleteSchSymbolResult = {
  schematic: string;
  page: string;
  deleted: {
    id: number;
    kind: SchSymbolKind;
    symbol: string;
    net: string;
  }[];
};

export type RotateSchSymbolInput = {
  schematic?: string;
  sch?: string;
  page?: string;
  id?: unknown;
  symbol?: unknown;
  sym?: unknown;
  net?: unknown;
  kind?: unknown;
  /** 绝对档位 0–3。给出时忽略 delta。 */
  rot?: unknown;
  /** 相对档位，缺省 1。 */
  delta?: unknown;
};

export type RotateSchSymbolResult = {
  schematic: string;
  page: string;
  symbols: {
    id: number;
    kind: SchSymbolKind;
    symbol: string;
    net: string;
    rot: number;
    previousRot: number;
  }[];
};

export type MoveSchSymbolInput = {
  schematic?: string;
  sch?: string;
  page?: string;
  id?: unknown;
  /** 绝对纸面坐标 mil，Y 向下。给出时忽略 dx/dy。 */
  x?: unknown;
  y?: unknown;
  /** 相对位移 mil，Y 向下。 */
  dx?: unknown;
  dy?: unknown;
  snap_to_grid?: unknown;
  snapToGrid?: unknown;
  grid?: unknown;
};

export type MoveSchSymbolResult = {
  schematic: string;
  page: string;
  symbols: {
    id: number;
    kind: SchSymbolKind;
    symbol: string;
    net: string;
    x: number;
    y: number;
    previousX: number;
    previousY: number;
  }[];
};

export type SchSymbolListItem = {
  schematic: string;
  page: string;
  id: number;
  kind: SchSymbolKind;
  symbol: string;
  net: string;
  lib: string;
  x: number;
  y: number;
  rot: number;
  mirror: number;
};

const DEFAULT_GRID_MIL = 10;

function flipY(y: number): number {
  return -y;
}
export function sceneToFile(p: SchPt): SchPt {
  return { x: p.x, y: flipY(p.y) };
}
export function fileToScene(p: SchPt): SchPt {
  return { x: p.x, y: flipY(p.y) };
}
export function fmtNum(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const r = Math.round(n);
  if (Math.abs(n - r) < 1e-6) return String(r);
  return String(Math.round(n * 1000) / 1000);
}
export function qAtom(s: string): string {
  if (s === "") return '""';
  if (/^[A-Za-z0-9_+\-./]+$/.test(s)) return s;
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}
export function asFiniteNumber(v: unknown, label: string): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  throw boardError(400, label + " must be a finite number");
}
export function asBool(v: unknown, def: boolean): boolean {
  if (v === undefined || v === null) return def;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(s)) return true;
    if (["0", "false", "no", "off"].includes(s)) return false;
  }
  return def;
}
export function snapCoord(n: number, grid: number, enable: boolean): number {
  if (!enable || !(grid > 0)) return n;
  return Math.round(n / grid) * grid;
}
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
export function findMatchingClose(src: string, open: number): number {
  let depth = 0;
  let inStr = false;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (inStr) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  throw boardError(500, "unclosed sexpr at " + open);
}
function findTaggedSpan(
  src: string,
  tag: string,
  name: string,
  from = 0,
  to = src.length
): { open: number; close: number } | null {
  const region = src.slice(from, to);
  const patterns = [
    new RegExp("\\(" + tag + "\\s+" + escapeRegExp(name) + "(?=\\s|\\))"),
    new RegExp("\\(" + tag + '\\s+"' + escapeRegExp(name) + '"(?=\\s|\\))'),
  ];
  for (const re of patterns) {
    const m = re.exec(region);
    if (m) {
      const open = from + m.index;
      return { open, close: findMatchingClose(src, open) };
    }
  }
  return null;
}
export function findPageSpan(
  src: string,
  pageName: string,
  schematicName: string
): { open: number; close: number } {
  const sch = findTaggedSpan(src, "schematic", schematicName);
  if (!sch) throw boardError(404, "schematic text span not found: " + schematicName);
  const page = findTaggedSpan(src, "page", pageName, sch.open, sch.close + 1);
  if (!page) {
    throw boardError(404, "page text span not found: " + pageName + " in " + schematicName);
  }
  return page;
}
function findCacheSpan(src: string): { open: number; close: number } {
  const m = /\(cache(?=\s|\))/.exec(src);
  if (!m || m.index == null) throw boardError(400, "HQSch missing (cache …)");
  return { open: m.index, close: findMatchingClose(src, m.index) };
}
export function expandRemoveSpan(src: string, open: number, close: number): { from: number; to: number } {
  let from = open;
  const to = close + 1;
  let k = from;
  while (k > 0 && (src[k - 1] === " " || src[k - 1] === "\t")) k--;
  if (k > 0 && src[k - 1] === "\n") from = k - 1;
  else if (k > 0 && src[k - 1] === "\r" && k > 1 && src[k - 2] === "\n") from = k - 2;
  return { from, to };
}

export function resolvePage(
  root: SList,
  pageName?: string,
  schematicName?: string
): { page: SList; name: string; schematic: string } {
  if (root.tag !== "hqsch") throw boardError(400, "root must be (hqsch …)");
  const schematics = children(root, "schematic");
  if (!schematics.length) throw boardError(400, "no schematic in HQSch");
  const wantSch = schematicName?.trim() || "";
  const wantPage = pageName?.trim() || "";
  const candidates = wantSch
    ? schematics.filter((s) => listName(s) === wantSch)
    : schematics;
  if (wantSch && !candidates.length) throw boardError(404, "schematic not found: " + wantSch);
  for (const sch of candidates) {
    const pages = children(sch, "page");
    if (!pages.length) continue;
    if (!wantPage) {
      return { page: pages[0], name: listName(pages[0]) || "PAGE1", schematic: listName(sch) || "" };
    }
    for (const p of pages) {
      if (listName(p) === wantPage) {
        return { page: p, name: wantPage, schematic: listName(sch) || "" };
      }
    }
  }
  throw boardError(404, wantPage ? "page not found: " + wantPage : "no page in HQSch");
}

export function walkIds(node: SExpr, acc: { maxId: number }) {
  if (!isList(node)) return;
  if (
    (node.tag === "id" || node.tag === "guid" || node.tag === "tlast") &&
    node.kids.length > 0 &&
    typeof node.kids[0] === "string"
  ) {
    const n = Number(node.kids[0]);
    if (Number.isFinite(n) && n > acc.maxId) acc.maxId = n;
  }
  for (const k of node.kids) walkIds(k, acc);
}

export function resolveSymbolKind(raw: unknown): SchSymbolKind {
  const s = String(raw ?? "global")
    .trim()
    .toLowerCase();
  if (
    s === "global" ||
    s === "power" ||
    s === "ground" ||
    s === "gnd" ||
    s === "1" ||
    s === "pwr"
  ) {
    return "global";
  }
  if (s === "offpage" || s === "off-page" || s === "2") return "offpage";
  if (s === "port" || s === "hierarchical_port" || s === "hier" || s === "3") return "port";
  throw boardError(400, "kind must be global|power|ground|offpage|port");
}

function defaultNetFor(symbol: string, kindHint: string, explicit?: string): string {
  if (explicit != null && String(explicit).trim() !== "") return String(explicit).trim();
  const hint = kindHint.toLowerCase();
  if (hint === "ground" || hint === "gnd") return "GND";
  if (hint === "power" || hint === "pwr") return "VCC";
  if (/GND/i.test(symbol)) return "GND";
  if (/VCC|VDD|V\+/i.test(symbol)) return "VCC";
  return symbol;
}

function findCacheSymbol(
  root: SList,
  kind: SchSymbolKind,
  name: string
): SList | null {
  const cache = root.kids.find((k) => isList(k) && k.tag === "cache") as SList | undefined;
  if (!cache) return null;
  for (const s of children(cache, kind)) {
    if (listName(s) === name) return s;
  }
  return null;
}

function pinTypeFromDef(sym: SList, fallback: number): number {
  const pin = children(sym, "pin")[0];
  if (!pin) return fallback;
  return numChild(pin, "type", fallback);
}

/** 符号局部坐标 → 文件坐标（Y 向上）。局部 Y 先取反，与图形的 mapLocal 一致，不做预览翻转。 */
function localToFile(local: SchPt, locX: number, locY: number, rot: number, mir: number): SchPt {
  let x = local.x + locX;
  let y = -local.y + locY;
  if (mir) x = 2 * locX - x;
  const turns = (((rot % 4) + 4) % 4);
  for (let i = 0; i < turns; i++) {
    const nx = -(y - locY) + locX;
    const ny = x - locX + locY;
    x = nx;
    y = ny;
  }
  return { x, y };
}

function nameAttrLocal(sym: SList | null): SchPt {
  if (!sym) return { x: -10, y: -10 };
  const attrs = sym.kids.find((k) => isList(k) && k.tag === "attrs") as SList | undefined;
  if (attrs) {
    for (const a of attrs.kids) {
      if (!isList(a) || a.tag !== "attr") continue;
      const key = typeof a.kids[0] === "string" ? String(a.kids[0]) : "";
      if (key === "Name") {
        const at = pointChild(a, "at");
        if (at) return at;
      }
    }
  }
  return { x: -10, y: 10 };
}

function loadSymbolFromHqschLib(
  libPath: string,
  kind: SchSymbolKind,
  symbolName: string
): { block: string; lib: string; pinType: number; nameOff: SchPt } {
  const abs = path.resolve(libPath);
  if (!fs.existsSync(abs)) throw boardError(404, "library not found: " + abs);
  const src = fs.readFileSync(abs, "utf8");
  let root: SExpr;
  try {
    root = parseSexpr(src);
  } catch (e) {
    throw boardError(400, "invalid HQSchLib: " + (e instanceof Error ? e.message : String(e)));
  }
  if (!isList(root) || (root.tag !== "hqschlib" && root.tag !== "hqsch")) {
    throw boardError(400, "root must be (hqschlib …)");
  }
  const node = children(root, kind).find((s) => listName(s) === symbolName);
  if (!node) {
    // try other tags for convenience
    for (const tag of ["global", "offpage", "port"] as const) {
      if (tag === kind) continue;
      const hit = children(root, tag).find((s) => listName(s) === symbolName);
      if (hit) {
        throw boardError(
          400,
          "symbol " + symbolName + " is kind=" + tag + " but request kind=" + kind
        );
      }
    }
    throw boardError(404, "symbol not found: " + symbolName + " (" + kind + ")");
  }
  const span = findTaggedSpan(src, kind, symbolName);
  if (!span) throw boardError(500, "symbol text span missing");
  let block = src.slice(span.open, span.close + 1);
  const libAbs = abs.replace(/\\/g, "/");
  block = block.replace(/\(lib\s+(?:"(?:\\.|[^"])*"|[^\s)]+)\)/, "(lib " + qAtom(libAbs) + ")");
  const indented =
    "    " +
    block
      .split(/\r?\n/)
      .map((line, i) => (i === 0 ? line : line ? "    " + line : line))
      .join("\n");
  return {
    block: indented,
    lib: libAbs,
    pinType: pinTypeFromDef(node, kind === "global" ? 7 : 0),
    nameOff: nameAttrLocal(node),
  };
}

function formatSymbolInstBlock(
  indent: string,
  opts: {
    kind: SchSymbolKind;
    id: number;
    guid: number;
    lib: string;
    at: SchPt;
    rot: number;
    mirror: number;
    symbol: string;
    net: string;
    pintype: number;
    nameAt: SchPt;
  }
): string {
  const pad = indent;
  const pad2 = indent + "  ";
  const pad3 = indent + "    ";
  const lines: string[] = [];
  lines.push(pad + "(" + opts.kind);
  lines.push(
    pad2 +
      "(id " +
      opts.id +
      ") (guid " +
      opts.guid +
      ") (lib " +
      qAtom(opts.lib) +
      ")"
  );
  lines.push(pad2 + "(at " + fmtNum(opts.at.x) + " " + fmtNum(opts.at.y) + " 1)");
  lines.push(
    pad2 +
      "(mirror " +
      opts.mirror +
      ") (nm " +
      qAtom(opts.symbol) +
      ") (rot " +
      opts.rot +
      ") (sym " +
      qAtom(opts.symbol) +
      ") (pintype " +
      opts.pintype +
      ") (al 0)"
  );
  lines.push(pad2 + "(attrs");
  lines.push(
    pad3 +
      "(attr Name " +
      qAtom(opts.net) +
      " (at " +
      fmtNum(opts.nameAt.x) +
      " " +
      fmtNum(opts.nameAt.y) +
      " 1) (dt 1) (fid 0) (c 0 0 0 0))"
  );
  lines.push(pad2 + ")");
  lines.push(pad + ")");
  return "\n" + lines.join("\n");
}

function detectIndent(src: string, insertAt: number): string {
  let i = insertAt;
  while (i > 0 && src[i - 1] !== "\n") i--;
  let j = i;
  while (j < src.length && (src[j] === " " || src[j] === "\t")) j++;
  const cur = src.slice(i, j);
  return cur.length > 0 ? cur : "      ";
}

/** 放置电源/地/页间/端口符号。 */
export function placeSchSymbol(
  filePath: string,
  input: PlaceSchSymbolInput
): PlaceSchSymbolResult {
  const abs = String(filePath || "").trim();
  if (!abs) throw boardError(400, "missing HQSch path");
  if (!fs.existsSync(abs)) throw boardError(404, "board not found: " + abs);

  let src = fs.readFileSync(abs, "utf8");
  let root: SExpr;
  try {
    root = parseSexpr(src);
  } catch (e) {
    throw boardError(400, "invalid HQSch sexpr: " + (e instanceof Error ? e.message : String(e)));
  }
  if (!isList(root)) throw boardError(400, "invalid HQSch root");

  const kindHint = String(input.kind ?? input.type ?? "global");
  const kind = resolveSymbolKind(kindHint);
  const symbol =
    (input.symbol != null && String(input.symbol).trim()) ||
    (input.sym != null && String(input.sym).trim()) ||
    (input.name != null && String(input.name).trim()) ||
    "";
  if (!symbol) throw boardError(400, "missing symbol / sym / name");

  const schWant =
    (input.schematic !== undefined ? String(input.schematic) : "") ||
    (input.sch !== undefined ? String(input.sch) : "") ||
    "";
  const pageWant = input.page !== undefined ? String(input.page) : "";
  const resolved = resolvePage(root, pageWant || undefined, schWant || undefined);

  const snap = asBool(
    input.snap_to_grid !== undefined ? input.snap_to_grid : input.snapToGrid,
    true
  );
  const grid =
    input.grid !== undefined && input.grid !== null
      ? asFiniteNumber(input.grid, "grid")
      : DEFAULT_GRID_MIL;
  const x = snapCoord(asFiniteNumber(input.x, "x"), grid, snap);
  const y = snapCoord(asFiniteNumber(input.y, "y"), grid, snap);
  const rot =
    input.rot !== undefined && input.rot !== null
      ? Math.trunc(asFiniteNumber(input.rot, "rot"))
      : 0;
  const mirror =
    input.mirror !== undefined && input.mirror !== null
      ? Math.trunc(asFiniteNumber(input.mirror, "mirror"))
        ? 1
        : 0
      : 0;
  const net = defaultNetFor(symbol, kindHint, input.net as string | undefined);

  const libPathRaw =
    (input.libPath != null && String(input.libPath).trim()) ||
    (input.library != null && String(input.library).trim()) ||
    (input.lib != null &&
    (/[/\\]/.test(String(input.lib)) || /\.hqschlib$/i.test(String(input.lib)))
      ? String(input.lib).trim()
      : "");

  let cacheInserted = false;
  let libLabel = "";
  let pintype = kind === "global" ? 7 : 0;
  let nameOff: SchPt = { x: -10, y: 10 };

  const existing = findCacheSymbol(root, kind, symbol);
  if (existing) {
    libLabel = atomChild(existing, "lib") || symbol;
    pintype = pinTypeFromDef(existing, pintype);
    nameOff = nameAttrLocal(existing);
  } else if (libPathRaw) {
    const loaded = loadSymbolFromHqschLib(libPathRaw, kind, symbol);
    const cache = findCacheSpan(src);
    const before = src.slice(0, cache.close);
    const after = src.slice(cache.close);
    const needNl = !before.endsWith("\n");
    src =
      before +
      (needNl ? "\n" : "") +
      loaded.block +
      (loaded.block.endsWith("\n") ? "" : "\n") +
      after;
    cacheInserted = true;
    libLabel = loaded.lib;
    pintype = loaded.pinType;
    nameOff = loaded.nameOff;
    try {
      root = parseSexpr(src);
    } catch (e) {
      throw boardError(
        500,
        "cache insert invalid: " + (e instanceof Error ? e.message : String(e))
      );
    }
    if (!isList(root)) throw boardError(500, "invalid root after cache insert");
  } else {
    throw boardError(
      404,
      "symbol not in design cache: " + symbol + " (provide libPath=.HQSchLib)"
    );
  }

  const idAcc = { maxId: 10_000_000 };
  walkIds(root, idAcc);
  const id = Math.floor(idAcc.maxId) + 1;
  const guid = id + 1;
  const fileAt = sceneToFile({ x, y });
  // 库内 Name 的 at 是符号局部坐标。对齐 schem_symbol 放置：locY = -locY + initY，再做镜像和旋转。
  const nameAt = localToFile(nameOff, fileAt.x, fileAt.y, rot, mirror);

  const span = findPageSpan(src, resolved.name, resolved.schematic);
  const insertAt = span.close;
  const indent = detectIndent(src, insertAt);
  const block = formatSymbolInstBlock(indent, {
    kind,
    id,
    guid,
    lib: libLabel,
    at: fileAt,
    rot,
    mirror,
    symbol,
    net,
    pintype,
    nameAt,
  });
  const before = src.slice(0, insertAt);
  const after = src.slice(insertAt);
  const needLeadingNl = !before.endsWith("\n");
  fs.writeFileSync(abs, before + (needLeadingNl ? "\n" : "") + block + after, "utf8");

  return {
    schematic: resolved.schematic,
    page: resolved.name,
    id,
    guid,
    kind,
    symbol,
    net,
    lib: libLabel,
    x,
    y,
    rot,
    mirror,
    cacheInserted,
  };
}

function unquote(s: string): string {
  if (s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return s;
}

function scanSymbolSpans(
  src: string,
  pageOpen: number,
  pageClose: number
): {
  open: number;
  close: number;
  id: number;
  kind: SchSymbolKind;
  symbol: string;
  net: string;
}[] {
  const hits: {
    open: number;
    close: number;
    id: number;
    kind: SchSymbolKind;
    symbol: string;
    net: string;
  }[] = [];
  const body = src.slice(pageOpen, pageClose + 1);
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (ch === '"') {
      i++;
      while (i < body.length) {
        if (body[i] === "\\") {
          i += 2;
          continue;
        }
        if (body[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    for (const kind of ["global", "offpage", "port"] as const) {
      const tag = "(" + kind;
      if (ch === "(" && body.startsWith(tag, i)) {
        const after = body[i + tag.length];
        // page instance: `(global` followed by whitespace/newline, NOT `(global NAME`
        if (after === " " || after === "\t" || after === "\n" || after === "\r") {
          // named def would be `(global NAME` — skip those (cache-style) by requiring (id
          const open = pageOpen + i;
          const close = findMatchingClose(src, open);
          const text = src.slice(open, close + 1);
          if (/\(id\s+-?\d+\)/.test(text) && /\(sym\s+/.test(text)) {
            const idM = /\(id\s+(-?\d+)\)/.exec(text);
            const symM = /\(sym\s+("(?:\\.|[^"])*"|[^\s)]+)\)/.exec(text);
            const nameAttr = /\(attr\s+Name\s+("(?:\\.|[^"])*"|[^\s)]+)/.exec(text);
            hits.push({
              open,
              close,
              id: idM ? Number(idM[1]) : 0,
              kind,
              symbol: symM ? unquote(symM[1]) : "",
              net: nameAttr ? unquote(nameAttr[1]) : "",
            });
          }
          i = close - pageOpen + 1;
          continue;
        }
      }
    }
    i++;
  }
  return hits;
}

function normQuarter(n: number): number {
  return ((Math.trunc(n) % 4) + 4) % 4;
}

function readHeadRot(text: string): number {
  const cut = text.search(/\((attrs|portinst|clib)\b/);
  const head = cut >= 0 ? text.slice(0, cut) : text;
  const m = /\(rot\s+(-?\d+)\)/.exec(head);
  return m ? normQuarter(Number(m[1])) : 0;
}

function writeHeadRot(text: string, rot: number): string {
  const cut = text.search(/\((attrs|portinst|clib)\b/);
  const headEnd = cut >= 0 ? cut : text.length;
  const head = text.slice(0, headEnd);
  const tail = text.slice(headEnd);
  if (/\(rot\s+-?\d+\)/.test(head)) {
    return head.replace(/\(rot\s+-?\d+\)/, "(rot " + rot + ")") + tail;
  }
  if (/\(mirror\s+-?\d+\)/.test(head)) {
    return (
      head.replace(/\(mirror\s+-?\d+\)/, (hit) => hit + " (rot " + rot + ")") + tail
    );
  }
  return head + "(rot " + rot + ")" + tail;
}

/** 页面坐标绕原点转一档：(dx,dy) → (−dy, dx)。 */
function orbitFile(origin: SchPt, p: SchPt, turns: number): SchPt {
  let dx = p.x - origin.x;
  let dy = p.y - origin.y;
  const n = normQuarter(turns);
  for (let i = 0; i < n; i++) {
    const ndx = -dy;
    const ndy = dx;
    dx = ndx;
    dy = ndy;
  }
  return { x: origin.x + dx, y: origin.y + dy };
}

function provided(v: unknown): boolean {
  return v !== undefined && v !== null && String(v).trim() !== "";
}

function moveTarget(
  currentFile: SchPt,
  input: {
    x?: unknown;
    y?: unknown;
    dx?: unknown;
    dy?: unknown;
    snap_to_grid?: unknown;
    snapToGrid?: unknown;
    grid?: unknown;
  }
): { file: SchPt; scene: SchPt } {
  const hasX = provided(input.x);
  const hasY = provided(input.y);
  let scene: SchPt;
  if (hasX || hasY) {
    if (!hasX || !hasY) throw boardError(400, "provide both x and y");
    scene = { x: asFiniteNumber(input.x, "x"), y: asFiniteNumber(input.y, "y") };
  } else if (provided(input.dx) || provided(input.dy)) {
    const cur = fileToScene(currentFile);
    scene = {
      x: cur.x + (provided(input.dx) ? asFiniteNumber(input.dx, "dx") : 0),
      y: cur.y + (provided(input.dy) ? asFiniteNumber(input.dy, "dy") : 0),
    };
  } else {
    throw boardError(400, "provide x and y, or dx and dy");
  }
  const snap = asBool(
    input.snap_to_grid !== undefined ? input.snap_to_grid : input.snapToGrid,
    false
  );
  const grid = provided(input.grid) ? asFiniteNumber(input.grid, "grid") : DEFAULT_GRID_MIL;
  if (snap && grid <= 0) throw boardError(400, "grid must be > 0");
  scene = {
    x: snapCoord(scene.x, grid, snap),
    y: snapCoord(scene.y, grid, snap),
  };
  return { file: sceneToFile(scene), scene };
}

/** 连接符号的 (at) 都是页坐标（含 Name）。整体平移，保持相对位置。 */
function shiftPageAts(text: string, dx: number, dy: number): string {
  if (dx === 0 && dy === 0) return text;
  return text.replace(
    /\(at\s+(-?[\d.]+)\s+(-?[\d.]+)(\s+[^)]*)?\)/g,
    (_m, xs: string, ys: string, rest: string | undefined) => {
      const extra = rest && rest.trim() ? " " + rest.trim() : " 1";
      return "(at " + fmtNum(Number(xs) + dx) + " " + fmtNum(Number(ys) + dy) + extra + ")";
    }
  );
}

function readInstanceAt(text: string): SchPt {
  const cut = text.search(/\((attrs|portinst|clib)\b/);
  const head = cut >= 0 ? text.slice(0, cut) : text;
  const m = /\(at\s+(-?[\d.]+)\s+(-?[\d.]+)/.exec(head);
  if (!m) return { x: 0, y: 0 };
  return { x: Number(m[1]), y: Number(m[2]) };
}

function orbitNameAt(text: string, origin: SchPt, turns: number): string {
  if (normQuarter(turns) === 0) return text;
  const marker = text.indexOf("(attr Name");
  if (marker < 0) return text;
  const sub = text.slice(marker);
  const m = /\(at\s+(-?[\d.]+)\s+(-?[\d.]+)(\s+[^)]*)?\)/.exec(sub);
  if (!m || m.index == null) return text;
  const p = orbitFile(origin, { x: Number(m[1]), y: Number(m[2]) }, turns);
  const tail = m[3] && m[3].trim() ? " " + m[3].trim() : " 1";
  const replaced = "(at " + fmtNum(p.x) + " " + fmtNum(p.y) + tail + ")";
  const abs = marker + m.index;
  return text.slice(0, abs) + replaced + text.slice(abs + m[0].length);
}

function nextRot(current: number, rot: unknown, delta: unknown): number {
  if (rot !== undefined && rot !== null && String(rot).trim() !== "") {
    return normQuarter(asFiniteNumber(rot, "rot"));
  }
  const step =
    delta !== undefined && delta !== null && String(delta).trim() !== ""
      ? Math.trunc(asFiniteNumber(delta, "delta"))
      : 1;
  return normQuarter(current + step);
}

type SymbolSpan = {
  open: number;
  close: number;
  id: number;
  kind: SchSymbolKind;
  symbol: string;
  net: string;
  schematic: string;
  page: string;
};

/** 同名 page 可能有多页，按出现顺序全部取出。 */
function pageSpansIn(
  src: string,
  schematic: string
): { name: string; open: number; close: number }[] {
  const sch = findTaggedSpan(src, "schematic", schematic);
  if (!sch) return [];
  const out: { name: string; open: number; close: number }[] = [];
  let cursor = sch.open;
  while (cursor < sch.close) {
    const region = src.slice(cursor, sch.close + 1);
    const m = /\(page\s+("(?:\\.|[^"])*"|[^\s)]+)/.exec(region);
    if (!m || m.index == null) break;
    const open = cursor + m.index;
    const close = findMatchingClose(src, open);
    out.push({ name: unquote(m[1]), open, close });
    cursor = close + 1;
  }
  return out;
}

/** 按实例 id 在全部原理图页里定位一个连接符号。 */
function findSymbolById(src: string, root: SList, id: number): SymbolSpan | null {
  for (const sch of children(root, "schematic")) {
    const schematic = listName(sch) || "";
    for (const page of pageSpansIn(src, schematic)) {
      const hit = scanSymbolSpans(src, page.open, page.close).find((h) => h.id === id);
      if (hit) return { ...hit, schematic, page: page.name };
    }
  }
  return null;
}

/** 旋转一个连接符号。必须传放置返回的实例 id；同页可有多个相同 symbol/net。 */
export function rotateSchSymbol(
  filePath: string,
  input: RotateSchSymbolInput
): RotateSchSymbolResult {
  const abs = String(filePath || "").trim();
  if (!abs) throw boardError(400, "missing HQSch path");
  if (!fs.existsSync(abs)) throw boardError(404, "board not found: " + abs);

  let src = fs.readFileSync(abs, "utf8");
  const root = parseSexpr(src);
  if (!isList(root)) throw boardError(400, "invalid HQSch root");

  const id =
    input.id !== undefined && input.id !== null && String(input.id).trim() !== ""
      ? asFiniteNumber(input.id, "id")
      : null;
  if (id == null) throw boardError(400, "provide id");

  const target = findSymbolById(src, root, id);
  if (!target) throw boardError(404, "symbol not found: id=" + id);

  const text = src.slice(target.open, target.close + 1);
  const previousRot = readHeadRot(text);
  const rot = nextRot(previousRot, input.rot, input.delta);
  const turns = normQuarter(rot - previousRot);
  let next = writeHeadRot(text, rot);
  next = orbitNameAt(next, readInstanceAt(text), turns);
  src = src.slice(0, target.open) + next + src.slice(target.close + 1);
  fs.writeFileSync(abs, src, "utf8");
  return {
    schematic: target.schematic,
    page: target.page,
    symbols: [
      {
        id: target.id,
        kind: target.kind,
        symbol: target.symbol,
        net: target.net,
        rot,
        previousRot,
      },
    ],
  };
}

/** 移动一个连接符号。必须传实例 id。Name 等页坐标 (at) 同步平移。 */
export function moveSchSymbol(
  filePath: string,
  input: MoveSchSymbolInput
): MoveSchSymbolResult {
  const abs = String(filePath || "").trim();
  if (!abs) throw boardError(400, "missing HQSch path");
  if (!fs.existsSync(abs)) throw boardError(404, "board not found: " + abs);

  let src = fs.readFileSync(abs, "utf8");
  const root = parseSexpr(src);
  if (!isList(root)) throw boardError(400, "invalid HQSch root");

  const id = provided(input.id) ? asFiniteNumber(input.id, "id") : null;
  if (id == null) throw boardError(400, "provide id");

  const target = findSymbolById(src, root, id);
  if (!target) throw boardError(404, "symbol not found: id=" + id);

  const text = src.slice(target.open, target.close + 1);
  const previousFile = readInstanceAt(text);
  const previous = fileToScene(previousFile);
  const dest = moveTarget(previousFile, input);
  const next = shiftPageAts(
    text,
    dest.file.x - previousFile.x,
    dest.file.y - previousFile.y
  );
  src = src.slice(0, target.open) + next + src.slice(target.close + 1);
  fs.writeFileSync(abs, src, "utf8");
  return {
    schematic: target.schematic,
    page: target.page,
    symbols: [
      {
        id: target.id,
        kind: target.kind,
        symbol: target.symbol,
        net: target.net,
        x: dest.scene.x,
        y: dest.scene.y,
        previousX: previous.x,
        previousY: previous.y,
      },
    ],
  };
}

/** 按 id 或 symbol(+net) 删除页面上的符号实例。 */
export function deleteSchSymbol(
  filePath: string,
  input: DeleteSchSymbolInput
): DeleteSchSymbolResult {
  const abs = String(filePath || "").trim();
  if (!abs) throw boardError(400, "missing HQSch path");
  if (!fs.existsSync(abs)) throw boardError(404, "board not found: " + abs);

  let src = fs.readFileSync(abs, "utf8");
  const root = parseSexpr(src);
  if (!isList(root)) throw boardError(400, "invalid HQSch root");

  const schWant =
    (input.schematic !== undefined ? String(input.schematic) : "") ||
    (input.sch !== undefined ? String(input.sch) : "") ||
    "";
  const pageWant = input.page !== undefined ? String(input.page) : "";
  const resolved = resolvePage(root, pageWant || undefined, schWant || undefined);
  const span = findPageSpan(src, resolved.name, resolved.schematic);
  const hits = scanSymbolSpans(src, span.open, span.close);

  const id =
    input.id !== undefined && input.id !== null && String(input.id).trim() !== ""
      ? asFiniteNumber(input.id, "id")
      : null;
  const symbol =
    (input.symbol != null && String(input.symbol).trim()) ||
    (input.sym != null && String(input.sym).trim()) ||
    "";
  const net = input.net != null ? String(input.net).trim() : "";
  const kind =
    input.kind !== undefined && input.kind !== null && String(input.kind).trim()
      ? resolveSymbolKind(input.kind)
      : null;

  if (id == null && !symbol) throw boardError(400, "provide id or symbol");

  const targets = hits.filter((h) => {
    if (id != null) return h.id === id;
    if (kind && h.kind !== kind) return false;
    if (symbol && h.symbol !== symbol) return false;
    if (net && h.net !== net) return false;
    return !!symbol;
  });
  if (!targets.length) {
    throw boardError(
      404,
      id != null ? "symbol not found: id=" + id : "symbol not found: " + symbol
    );
  }

  const deleted: DeleteSchSymbolResult["deleted"] = [];
  for (const t of [...targets].sort((a, b) => b.open - a.open)) {
    const rem = expandRemoveSpan(src, t.open, t.close);
    src = src.slice(0, rem.from) + src.slice(rem.to);
    deleted.push({ id: t.id, kind: t.kind, symbol: t.symbol, net: t.net });
  }
  deleted.reverse();
  fs.writeFileSync(abs, src, "utf8");
  return { schematic: resolved.schematic, page: resolved.name, deleted };
}

/** 列举纸面符号实例（坐标 mil，Y 向下）。 */
export function listSchSymbols(
  filePath: string,
  opts?: { schematic?: string; page?: string; kind?: string; symbol?: string }
): SchSymbolListItem[] {
  const abs = String(filePath || "").trim();
  const src = fs.readFileSync(abs, "utf8");
  const root = parseSexpr(src);
  if (!isList(root) || root.tag !== "hqsch") return [];
  const out: SchSymbolListItem[] = [];
  const wantSch = opts?.schematic?.trim() || "";
  const wantPage = opts?.page?.trim() || "";
  const wantKind = opts?.kind ? resolveSymbolKind(opts.kind) : null;
  const wantSym = opts?.symbol?.trim() || "";

  for (const sch of children(root, "schematic")) {
    const schematic = listName(sch) || "";
    if (wantSch && schematic !== wantSch) continue;
    for (const page of children(sch, "page")) {
      const pageName = listName(page) || "";
      if (wantPage && pageName !== wantPage) continue;
      for (const kind of ["global", "offpage", "port"] as const) {
        if (wantKind && kind !== wantKind) continue;
        for (const inst of children(page, kind)) {
          // skip named definitions mistakenly nested
          if (listName(inst) && !atomChild(inst, "sym") && numChild(inst, "id", -1) < 0) {
            continue;
          }
          const at = pointChild(inst, "at");
          if (!at) continue;
          const symbol = atomChild(inst, "sym") || atomChild(inst, "nm") || listName(inst) || "";
          if (wantSym && symbol !== wantSym) continue;
          let net = "";
          const attrs = inst.kids.find((k) => isList(k) && k.tag === "attrs") as SList | undefined;
          if (attrs) {
            for (const a of attrs.kids) {
              if (!isList(a) || a.tag !== "attr") continue;
              if (typeof a.kids[0] === "string" && a.kids[0] === "Name") {
                net = typeof a.kids[1] === "string" ? String(a.kids[1]) : "";
                break;
              }
            }
          }
          const scene = fileToScene(at);
          out.push({
            schematic,
            page: pageName,
            id: numChild(inst, "id", 0),
            kind,
            symbol,
            net: net || symbol,
            lib: atomChild(inst, "lib") || "",
            x: scene.x,
            y: scene.y,
            rot: numChild(inst, "rot", 0),
            mirror: numChild(inst, "mirror", 0),
          });
        }
      }
    }
  }
  return out;
}
