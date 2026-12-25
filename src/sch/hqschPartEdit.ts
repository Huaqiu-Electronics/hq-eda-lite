/**
 * HQSch 放置 / 删除元件（对齐 yuanlitu place_part / DeleteObjectById）。
 * 支持：设计 cache 已有 package、`.HQSchLib`、`.kicad_sym`。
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
import { loadPartFromKicadSym } from "../kicad/sch/symLib";

export type SchPt = { x: number; y: number };

export type PlaceSchPartInput = {
  schematic?: string;
  sch?: string;
  page?: string;
  /** 纸面坐标 mil（Y 向下） */
  x?: unknown;
  y?: unknown;
  /** 库文件路径：.HQSchLib 或 .kicad_sym */
  libPath?: unknown;
  library?: unknown;
  lib?: unknown;
  /** 元件/符号名（HQ package 名或 KiCad symbol 名） */
  part?: unknown;
  pkg?: unknown;
  name?: unknown;
  /** 可选位号；省略则按 refdes 前缀自动编号 */
  ref?: unknown;
  value?: unknown;
  rot?: unknown;
  mirror?: unknown;
  /** 多单元 section，0-based，默认 0 */
  section?: unknown;
  snap_to_grid?: unknown;
  snapToGrid?: unknown;
  grid?: unknown;
};

export type PlaceSchPartResult = {
  schematic: string;
  page: string;
  id: number;
  guid: number;
  ref: string;
  value: string;
  pkg: string;
  lib: string;
  source: "cache" | "hqschlib" | "kicad_sym";
  x: number;
  y: number;
  rot: number;
  mirror: number;
  cacheInserted: boolean;
};

export type DeleteSchPartInput = {
  schematic?: string;
  sch?: string;
  page?: string;
  id?: unknown;
  ref?: unknown;
};

export type DeleteSchPartResult = {
  schematic: string;
  page: string;
  deleted: { id: number; ref: string; pkg: string; lib: string }[];
};

export type RotateSchPartInput = {
  schematic?: string;
  sch?: string;
  page?: string;
  id?: unknown;
  ref?: unknown;
  /** 绝对档位 0–3。给出时忽略 delta。 */
  rot?: unknown;
  /** 相对档位，缺省 1（文件 Y 向上坐标逆时针 90°：每档 (x,y)→(−y,x)，与 fromHqsch.mapLocal 对齐）。 */
  delta?: unknown;
};

export type RotateSchPartResult = {
  schematic: string;
  page: string;
  parts: { id: number; ref: string; rot: number; previousRot: number }[];
};

export type MoveSchPartInput = {
  schematic?: string;
  sch?: string;
  page?: string;
  id?: unknown;
  ref?: unknown;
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

export type MoveSchPartResult = {
  schematic: string;
  page: string;
  parts: {
    id: number;
    ref: string;
    x: number;
    y: number;
    previousX: number;
    previousY: number;
  }[];
};

export type SchPartListItem = {
  schematic: string;
  page: string;
  id: number;
  ref: string;
  pkg: string;
  lib: string;
  value: string;
  x: number;
  y: number;
  rot: number;
  mirror: number;
};

const DEFAULT_GRID_MIL = 10;

function flipY(y: number): number {
  return -y;
}

function sceneToFile(p: SchPt): SchPt {
  return { x: p.x, y: flipY(p.y) };
}

function fileToScene(p: SchPt): SchPt {
  return { x: p.x, y: flipY(p.y) };
}

function fmtNum(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const r = Math.round(n);
  if (Math.abs(n - r) < 1e-6) return String(r);
  return String(Math.round(n * 1000) / 1000);
}

function qAtom(s: string): string {
  if (s === "") return '""';
  if (/^[A-Za-z0-9_+\-./]+$/.test(s)) return s;
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

function asFiniteNumber(v: unknown, label: string): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  throw boardError(400, label + " must be a finite number");
}

function asBool(v: unknown, def: boolean): boolean {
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

function snapCoord(n: number, grid: number, enable: boolean): number {
  if (!enable || !(grid > 0)) return n;
  return Math.round(n / grid) * grid;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findMatchingClose(src: string, open: number): number {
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
  throw boardError(500, "unclosed sexpr list at " + open);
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

function findPageSpan(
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

function expandRemoveSpan(src: string, open: number, close: number): { from: number; to: number } {
  let from = open;
  const to = close + 1;
  let k = from;
  while (k > 0 && (src[k - 1] === " " || src[k - 1] === "\t")) k--;
  if (k > 0 && src[k - 1] === "\n") from = k - 1;
  else if (k > 0 && src[k - 1] === "\r" && k > 1 && src[k - 2] === "\n") from = k - 2;
  return { from, to };
}

function resolvePage(
  root: SList,
  pageName?: string,
  schematicName?: string
): { page: SList; name: string; schematic: string } {
  if (root.tag !== "hqsch") throw boardError(400, "root must be (hqsch …)");
  const schematics = children(root, "schematic");
  if (!schematics.length) throw boardError(400, "no schematic in HQSch");
  const wantSch = schematicName && String(schematicName).trim() ? String(schematicName).trim() : "";
  const wantPage = pageName && String(pageName).trim() ? String(pageName).trim() : "";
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
  throw boardError(
    404,
    wantPage ? "page not found: " + wantPage : "no page in HQSch"
  );
}

function walkIds(node: SExpr, acc: { maxId: number }) {
  if (!isList(node)) return;
  if (node.tag === "id" && node.kids.length > 0 && typeof node.kids[0] === "string") {
    const n = Number(node.kids[0]);
    if (Number.isFinite(n) && n > acc.maxId) acc.maxId = n;
  }
  if (node.tag === "guid" && node.kids.length > 0 && typeof node.kids[0] === "string") {
    const n = Number(node.kids[0]);
    if (Number.isFinite(n) && n > acc.maxId) acc.maxId = n;
  }
  if (node.tag === "tlast" && node.kids.length > 0 && typeof node.kids[0] === "string") {
    const n = Number(node.kids[0]);
    if (Number.isFinite(n) && n > acc.maxId) acc.maxId = n;
  }
  for (const k of node.kids) walkIds(k, acc);
}

function collectRefs(root: SList): Set<string> {
  const refs = new Set<string>();
  for (const sch of children(root, "schematic")) {
    for (const page of children(sch, "page")) {
      for (const part of children(page, "part")) {
        const ref = atomChild(part, "ref") || listName(part) || "";
        if (ref) refs.add(ref);
      }
    }
  }
  return refs;
}

function nextRef(prefix: string, used: Set<string>): string {
  const p = (prefix || "U").replace(/\d+$/, "") || "U";
  let n = 1;
  while (used.has(p + n)) n++;
  return p + n;
}

type PartPin = {
  pos: number;
  name: string;
  hot: SchPt;
  start: SchPt;
  type: number;
  shape: number;
};

type LoadedPackage = {
  name: string;
  refdes: string;
  lib: string;
  source: "cache" | "hqschlib" | "kicad_sym";
  packageBlock: string | null;
  pins: PartPin[];
  displayAttrs: { key: string; value: string; at: SchPt; dt: number }[];
};

function pinFromNview(pin: SList): PartPin | null {
  const hot = pointChild(pin, "hot");
  const start = pointChild(pin, "start");
  if (!hot || !start) return null;
  return {
    pos: numChild(pin, "pos", 0) || 0,
    name: atomChild(pin, "nm") || "~",
    hot,
    start,
    type: numChild(pin, "type", 4),
    shape: numChild(pin, "shape", 9),
  };
}

function packageFromNode(pkg: SList, libFallback: string, source: LoadedPackage["source"]): LoadedPackage {
  const name = listName(pkg) || "";
  const cells = children(pkg, "cell");
  const cell = cells[0];
  const nview = cell
    ? (cell.kids.find((k) => isList(k) && k.tag === "nview") as SList | undefined)
    : undefined;
  const pins: PartPin[] = [];
  if (nview) {
    for (const pin of children(nview, "pin")) {
      const p = pinFromNview(pin);
      if (p) {
        if (!p.pos) p.pos = pins.length + 1;
        pins.push(p);
      }
    }
  }
  const displayAttrs: LoadedPackage["displayAttrs"] = [];
  const attrs = nview
    ? (nview.kids.find((k) => isList(k) && k.tag === "attrs") as SList | undefined)
    : undefined;
  if (attrs) {
    for (const a of attrs.kids) {
      if (!isList(a) || a.tag !== "attr") continue;
      const key = typeof a.kids[0] === "string" ? String(a.kids[0]) : "";
      const value = typeof a.kids[1] === "string" ? String(a.kids[1]) : "";
      const at = pointChild(a, "at") || { x: 0, y: 0 };
      const dt = numChild(a, "dt", key === "Part Reference" || key === "Value" ? 1 : 0);
      if (key) displayAttrs.push({ key, value, at, dt });
    }
  }
  return {
    name,
    refdes: atomChild(pkg, "refdes") || "U",
    lib: atomChild(pkg, "lib") || libFallback || name,
    source,
    packageBlock: null,
    pins,
    displayAttrs,
  };
}

function findCachePackage(root: SList, pkgName: string): SList | null {
  const cache = root.kids.find((k) => isList(k) && k.tag === "cache") as SList | undefined;
  if (!cache) return null;
  for (const pkg of children(cache, "package")) {
    if (listName(pkg) === pkgName) return pkg;
  }
  return null;
}

function loadFromHqschLib(libPath: string, partName: string): LoadedPackage {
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
    throw boardError(400, "root must be (hqschlib …): " + abs);
  }
  const want = String(partName || "").trim();
  const packages = children(root, "package");
  if (!packages.length) throw boardError(404, "no package in " + abs);
  let pkgNode: SList | undefined;
  if (!want) pkgNode = packages[0];
  else {
    pkgNode = packages.find((p) => listName(p) === want);
    if (!pkgNode) {
      const lower = want.toLowerCase();
      pkgNode = packages.find((p) => listName(p).toLowerCase() === lower);
    }
  }
  if (!pkgNode) throw boardError(404, "part not found: " + want + " in " + abs);
  const span = findTaggedSpan(src, "package", listName(pkgNode));
  if (!span) throw boardError(500, "package text span missing");
  let block = src.slice(span.open, span.close + 1);
  // 统一 lib 为绝对路径，便于 cache 追溯
  const libAbs = abs.replace(/\\/g, "/");
  block = block.replace(/\(lib\s+(?:"(?:\\.|[^"])*"|[^\s)]+)\)/, "(lib " + qAtom(libAbs) + ")");
  // 缩进对齐 cache 内两级
  const indented =
    "    " +
    block
      .split(/\r?\n/)
      .map((line, i) => (i === 0 ? line : line ? "    " + line : line))
      .join("\n");
  const loaded = packageFromNode(pkgNode, libAbs, "hqschlib");
  loaded.packageBlock = indented;
  loaded.lib = libAbs;
  return loaded;
}

function loadFromKicad(libPath: string, partName: string): LoadedPackage {
  try {
    const loaded = loadPartFromKicadSym(libPath, partName || undefined);
    const pins: PartPin[] = loaded.package.pins.map((p) => ({
      pos: p.pos,
      name: p.name,
      hot: p.hot,
      start: p.start,
      type: p.type,
      shape: 9,
    }));
    const displayAttrs: LoadedPackage["displayAttrs"] = [
      {
        key: "Part Reference",
        value: loaded.package.refdes,
        at: { x: 0, y: 20 },
        dt: 1,
      },
      {
        key: "Value",
        value: loaded.package.name,
        at: { x: 0, y: -20 },
        dt: 1,
      },
    ];
    if (loaded.package.fp) {
      displayAttrs.push({
        key: "pcbFootprint",
        value: loaded.package.fp,
        at: { x: 0, y: -30 },
        dt: 0,
      });
    }
    return {
      name: loaded.package.name,
      refdes: loaded.package.refdes,
      lib: loaded.libPath.replace(/\\/g, "/"),
      source: "kicad_sym",
      packageBlock: loaded.packageBlock,
      pins,
      displayAttrs,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/not found/i.test(msg)) throw boardError(404, msg);
    throw boardError(400, msg);
  }
}

function resolveLibrarySource(
  root: SList,
  input: PlaceSchPartInput
): LoadedPackage {
  const libPathRaw =
    (input.libPath != null && String(input.libPath).trim()) ||
    (input.library != null && String(input.library).trim()) ||
    "";
  // `lib` 既可能是路径也可能是库名；若像路径则当路径
  const libField = input.lib != null ? String(input.lib).trim() : "";
  const libPath =
    libPathRaw ||
    (libField && (/[/\\]/.test(libField) || /\.(hqschlib|kicad_sym)$/i.test(libField))
      ? libField
      : "");
  const partName =
    (input.part != null && String(input.part).trim()) ||
    (input.pkg != null && String(input.pkg).trim()) ||
    (input.name != null && String(input.name).trim()) ||
    "";

  if (libPath) {
    const abs = path.resolve(libPath);
    const ext = path.extname(abs).toLowerCase();
    if (ext === ".hqschlib") {
      if (!partName) throw boardError(400, "missing part / pkg for HQSchLib");
      const loaded = loadFromHqschLib(abs, partName);
      const existing = findCachePackage(root, loaded.name);
      if (existing) {
        const fromCache = packageFromNode(existing, loaded.lib, "cache");
        fromCache.source = "hqschlib";
        return fromCache;
      }
      return loaded;
    }
    if (ext === ".kicad_sym") {
      const loaded = loadFromKicad(abs, partName);
      const existing = findCachePackage(root, loaded.name);
      if (existing) {
        const fromCache = packageFromNode(existing, loaded.lib, "cache");
        fromCache.source = "kicad_sym";
        return fromCache;
      }
      return loaded;
    }
    throw boardError(400, "unsupported library type (need .HQSchLib or .kicad_sym): " + abs);
  }

  if (!partName) {
    throw boardError(400, "provide libPath (.HQSchLib|.kicad_sym) + part, or pkg from design cache");
  }
  const existing = findCachePackage(root, partName);
  if (!existing) throw boardError(404, "package not in design cache: " + partName);
  return packageFromNode(existing, atomChild(existing, "lib") || partName, "cache");
}

function formatPartBlock(
  indent: string,
  opts: {
    ref: string;
    id: number;
    guid: number;
    tlast: number;
    lib: string;
    pkg: string;
    at: SchPt;
    rot: number;
    mirror: number;
    value: string;
    pins: PartPin[];
    displayAttrs: LoadedPackage["displayAttrs"];
    section: number;
  }
): string {
  const pad = indent;
  const pad2 = indent + "  ";
  const pad3 = indent + "    ";
  const mir = opts.mirror ? 1 : 0;
  const rot = normQuarter(opts.rot);
  const lines: string[] = [];
  lines.push(pad + "(part " + qAtom(opts.ref));
  lines.push(pad2 + "(c 0.8 0.2 0 1)");
  lines.push(
    pad2 +
      "(id " +
      opts.id +
      ") (guid " +
      opts.guid +
      ") (tlast " +
      opts.tlast +
      ")"
  );
  lines.push(
    pad2 +
      "(dev " +
      (opts.section + 1) +
      ") (lib " +
      qAtom(opts.lib) +
      ") (pkg " +
      qAtom(opts.pkg) +
      ")"
  );
  lines.push(
    pad2 +
      "(at " +
      fmtNum(opts.at.x) +
      " " +
      fmtNum(opts.at.y) +
      " 1)"
  );
  lines.push(
    pad2 +
      "(mirror " +
      mir +
      ") (rot " +
      rot +
      ") (nm " +
      qAtom("INS" + opts.id) +
      ") (nmchg 0)"
  );
  lines.push(
    pad2 +
      "(graphic " +
      qAtom(opts.pkg + ".normal") +
      ") (value " +
      qAtom(opts.value) +
      ") (ref " +
      qAtom(opts.ref) +
      ")"
  );
  lines.push(pad2 + "(attrs");
  const attrMap = preferDisplayAttrs(opts.displayAttrs);
  const ensure = (key: string, value: string, at: SchPt, dt: number) => {
    const prev = attrMap.get(key);
    attrMap.set(key, {
      key,
      value,
      at: prev?.at || at,
      dt: prev ? prev.dt : dt,
    });
  };
  ensure("Part Reference", opts.ref, { x: 0, y: 20 }, 1);
  ensure("Value", opts.value, { x: 0, y: -20 }, 1);
  for (const a of attrMap.values()) {
    const val = a.key === "Part Reference" ? opts.ref : a.key === "Value" ? opts.value : a.value;
    lines.push(
      pad3 +
        "(attr " +
        qAtom(a.key) +
        (val !== "" ? " " + qAtom(val) : "") +
        " (at " +
        fmtNum(a.at.x) +
        " " +
        fmtNum(a.at.y) +
        " 1) (tj 2) (dt " +
        a.dt +
        ") (fid 0) (c 0 0 0 0))"
    );
  }
  lines.push(pad2 + ")");
  lines.push(pad2 + '(clib "") (cview "") (cvtype 1) (prim 2) (al 0) (from "")');
  for (const pin of opts.pins) {
    // portinst hot/start 为相对 part(at) 的文件偏移（Y 向上），与 fromHqsch.mapLocal / exportHqpcbNetlist 一致。
    const hot = localToFileOffset(pin.hot, rot, mir);
    const start = localToFileOffset(pin.start, rot, mir);
    lines.push(pad2 + "(portinst");
    lines.push(
      pad3 +
        "(placed 1) (id " +
        opts.id +
        ") (guid 0) (pos " +
        pin.pos +
        ")"
    );
    lines.push(
      pad3 +
        "(hot " +
        fmtNum(hot.x) +
        " " +
        fmtNum(hot.y) +
        " 1)"
    );
    lines.push(pad3 + "(nm " + qAtom(pin.name) + ")");
    lines.push(
      pad3 +
        "(start " +
        fmtNum(start.x) +
        " " +
        fmtNum(start.y) +
        " 1)"
    );
    lines.push(pad3 + "(type " + pin.type + ") (shape " + pin.shape + ")");
    lines.push(pad2 + ")");
  }
  lines.push(pad + ")");
  return "\n" + lines.join("\n");
}

/**
 * 同名属性只留一条。nview 里常有两条 Part Reference：
 * 带值且 dt=1 的是符号旁位号，后面无值的是属性表占位。
 * 优先保留 dt≠0，其次保留有值的，其余保持先出现的那条。
 */
function preferDisplayAttrs(
  attrs: LoadedPackage["displayAttrs"]
): Map<string, LoadedPackage["displayAttrs"][number]> {
  const map = new Map<string, LoadedPackage["displayAttrs"][number]>();
  const score = (a: LoadedPackage["displayAttrs"][number]) =>
    (a.dt !== 0 ? 2 : 0) + (a.value.trim() !== "" ? 1 : 0);
  for (const a of attrs) {
    const prev = map.get(a.key);
    if (!prev || score(a) > score(prev)) map.set(a.key, a);
  }
  return map;
}

function detectIndent(src: string, insertAt: number): string {
  let i = insertAt;
  while (i > 0 && src[i - 1] !== "\n") i--;
  let j = i;
  while (j < src.length && (src[j] === " " || src[j] === "\t")) j++;
  const cur = src.slice(i, j);
  if (cur.length > 0) return cur;
  return "      ";
}

/** 放置元件：必要时写入 design cache，再在页面追加 part。 */
export function placeSchPart(filePath: string, input: PlaceSchPartInput): PlaceSchPartResult {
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

  const schWant =
    (input.schematic !== undefined ? String(input.schematic) : "") ||
    (input.sch !== undefined ? String(input.sch) : "") ||
    "";
  const pageWant = input.page !== undefined ? String(input.page) : "";
  const resolved = resolvePage(root, pageWant || undefined, schWant || undefined);
  const schName = resolved.schematic;
  const pageName = resolved.name;

  const snap = asBool(
    input.snap_to_grid !== undefined ? input.snap_to_grid : input.snapToGrid,
    true
  );
  const grid =
    input.grid !== undefined && input.grid !== null
      ? asFiniteNumber(input.grid, "grid")
      : DEFAULT_GRID_MIL;
  if (grid <= 0) throw boardError(400, "grid must be > 0");
  const x = snapCoord(asFiniteNumber(input.x, "x"), grid, snap);
  const y = snapCoord(asFiniteNumber(input.y, "y"), grid, snap);
  const rot =
    input.rot !== undefined && input.rot !== null
      ? normQuarter(asFiniteNumber(input.rot, "rot"))
      : 0;
  const mirror =
    input.mirror !== undefined && input.mirror !== null
      ? Math.trunc(asFiniteNumber(input.mirror, "mirror"))
      : 0;
  const section =
    input.section !== undefined && input.section !== null
      ? Math.max(0, Math.trunc(asFiniteNumber(input.section, "section")))
      : 0;

  const loaded = resolveLibrarySource(root, input);
  if (!loaded.pins.length) {
    throw boardError(400, "package has no pins: " + loaded.name);
  }

  let cacheInserted = false;
  if (loaded.packageBlock && !findCachePackage(root, loaded.name)) {
    const cache = findCacheSpan(src);
    const before = src.slice(0, cache.close);
    const after = src.slice(cache.close);
    const needNl = !before.endsWith("\n");
    src =
      before +
      (needNl ? "\n" : "") +
      loaded.packageBlock +
      (loaded.packageBlock.endsWith("\n") ? "" : "\n") +
      after;
    cacheInserted = true;
    try {
      root = parseSexpr(src);
    } catch (e) {
      throw boardError(
        500,
        "cache insert produced invalid HQSch: " + (e instanceof Error ? e.message : String(e))
      );
    }
    if (!isList(root)) throw boardError(500, "invalid HQSch root after cache insert");
  }

  const used = collectRefs(root as SList);
  let ref =
    input.ref !== undefined && input.ref !== null && String(input.ref).trim()
      ? String(input.ref).trim()
      : nextRef(loaded.refdes, used);
  if (used.has(ref)) throw boardError(409, "ref already exists: " + ref);
  const value =
    input.value !== undefined && input.value !== null && String(input.value).trim() !== ""
      ? String(input.value).trim()
      : loaded.name;

  const idAcc = { maxId: 10_000_000 };
  walkIds(root, idAcc);
  const id = Math.floor(idAcc.maxId) + 1;
  const guid = id + 1;
  const tlast = id + 2;

  const fileAt = sceneToFile({ x, y });
  const span = findPageSpan(src, pageName, schName);
  const insertAt = span.close;
  const indent = detectIndent(src, insertAt);
  const block = formatPartBlock(indent, {
    ref,
    id,
    guid,
    tlast,
    lib: loaded.lib,
    pkg: loaded.name,
    at: fileAt,
    rot,
    mirror: mirror ? 1 : 0,
    value,
    pins: loaded.pins,
    displayAttrs: loaded.displayAttrs,
    section,
  });
  const before = src.slice(0, insertAt);
  const after = src.slice(insertAt);
  const needLeadingNl = !before.endsWith("\n");
  const next = before + (needLeadingNl ? "\n" : "") + block + after;
  fs.writeFileSync(abs, next, "utf8");

  return {
    schematic: schName,
    page: pageName,
    id,
    guid,
    ref,
    value,
    pkg: loaded.name,
    lib: loaded.lib,
    source: loaded.source,
    x,
    y,
    rot,
    mirror: mirror ? 1 : 0,
    cacheInserted,
  };
}

function scanPartSpans(
  src: string,
  pageOpen: number,
  pageClose: number
): { open: number; close: number; id: number; ref: string; pkg: string; lib: string }[] {
  const hits: { open: number; close: number; id: number; ref: string; pkg: string; lib: string }[] =
    [];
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
    if (ch === "(" && body.startsWith("(part", i)) {
      const after = body[i + 5];
      if (after === " " || after === "\t" || after === "\n" || after === "\r" || after === '"') {
        const open = pageOpen + i;
        const close = findMatchingClose(src, open);
        const text = src.slice(open, close + 1);
        const idM = /\(id\s+(-?\d+)\)/.exec(text);
        const refM = /\(ref\s+("(?:\\.|[^"])*"|[^\s)]+)\)/.exec(text);
        const pkgM = /\(pkg\s+("(?:\\.|[^"])*"|[^\s)]+)\)/.exec(text);
        const libM = /\(lib\s+("(?:\\.|[^"])*"|[^\s)]+)\)/.exec(text);
        const unquote = (s: string) => {
          if (s.startsWith('"') && s.endsWith('"')) {
            return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
          }
          return s;
        };
        const headM = /^\(part\s+("(?:\\.|[^"])*"|[^\s)]+)/.exec(text);
        hits.push({
          open,
          close,
          id: idM ? Number(idM[1]) : 0,
          ref: refM ? unquote(refM[1]) : headM ? unquote(headM[1]) : "",
          pkg: pkgM ? unquote(pkgM[1]) : "",
          lib: libM ? unquote(libM[1]) : "",
        });
        i = close - pageOpen + 1;
        continue;
      }
    }
    i++;
  }
  return hits;
}

function normQuarter(n: number): number {
  return ((Math.trunc(n) % 4) + 4) % 4;
}

/** 文件坐标（Y 向上）逆时针转一档：(x,y) → (−y, x)，对齐 fromHqsch.rot90。 */
function rotateFileQuarter(x: number, y: number, turns: number): SchPt {
  let px = x;
  let py = y;
  const n = normQuarter(turns);
  for (let i = 0; i < n; i++) {
    const nx = -py;
    const ny = px;
    px = nx;
    py = ny;
  }
  return { x: px, y: py };
}

/** 符号局部（nview，Y 向下）→ 相对 part(at) 的文件坐标偏移（Y 向上），对齐 fromHqsch.mapLocal。 */
function localToFileOffset(local: SchPt, rot: number, mir: number): SchPt {
  const x = mir ? -local.x : local.x;
  const y = -local.y;
  return rotateFileQuarter(x, y, rot);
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

const NUM_PATTERN = "[-+]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][-+]?\\d+)?";
const POINT_LIST_RE = new RegExp(
  "^\\((hot|start)\\s+(" + NUM_PATTERN + ")\\s+(" + NUM_PATTERN + ")(\\s+[^)]*)?\\)$"
);

function isSexprDelim(ch: string | undefined): boolean {
  return (
    ch === undefined ||
    ch === " " ||
    ch === "\t" ||
    ch === "\r" ||
    ch === "\n" ||
    ch === "(" ||
    ch === ")"
  );
}

function isTokenBoundary(src: string, idx: number): boolean {
  return idx === 0 || isSexprDelim(src[idx - 1]) || src[idx - 1] === '"';
}

function isListTag(src: string, idx: number, tag: string): boolean {
  return src.startsWith("(" + tag, idx) && isSexprDelim(src[idx + 1 + tag.length]);
}

function skipStringLiteral(src: string, start: number): number {
  let i = start + 1;
  while (i < src.length) {
    if (src[i] === "\\") {
      i += 2;
      continue;
    }
    if (src[i] === '"') return i + 1;
    i++;
  }
  return src.length;
}

function skipLineComment(src: string, start: number): number {
  let i = start + 1;
  while (i < src.length && src[i] !== "\n") i++;
  return i;
}

function rotatePointList(listText: string, turns: number): string {
  const m = POINT_LIST_RE.exec(listText);
  if (!m) return listText;
  const p = rotateFileQuarter(Number(m[2]), Number(m[3]), turns);
  const tail = m[4] && m[4].trim() ? " " + m[4].trim() : " 1";
  return "(" + m[1] + " " + fmtNum(p.x) + " " + fmtNum(p.y) + tail + ")";
}

function rotateSinglePortinst(span: string, turns: number): string {
  let out = "";
  let depth = 0;
  let i = 0;
  while (i < span.length) {
    const ch = span[i];
    if (ch === '"') {
      const end = skipStringLiteral(span, i);
      out += span.slice(i, end);
      i = end;
      continue;
    }
    if (ch === ";" && isTokenBoundary(span, i)) {
      const end = skipLineComment(span, i);
      out += span.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "(") {
      if (depth === 1 && (isListTag(span, i, "hot") || isListTag(span, i, "start"))) {
        const close = findMatchingClose(span, i);
        out += rotatePointList(span.slice(i, close + 1), turns);
        i = close + 1;
        continue;
      }
      depth++;
      out += ch;
      i++;
      continue;
    }
    if (ch === ")") depth--;
    out += ch;
    i++;
  }
  return out;
}

function rotatePortinstPoints(partText: string, turns: number): string {
  if (normQuarter(turns) === 0) return partText;
  let out = "";
  let depth = 0;
  let i = 0;
  while (i < partText.length) {
    const ch = partText[i];
    if (ch === '"') {
      const end = skipStringLiteral(partText, i);
      out += partText.slice(i, end);
      i = end;
      continue;
    }
    if (ch === ";" && isTokenBoundary(partText, i)) {
      const end = skipLineComment(partText, i);
      out += partText.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "(") {
      if (depth === 1 && isListTag(partText, i, "portinst")) {
        const close = findMatchingClose(partText, i);
        out += rotateSinglePortinst(partText.slice(i, close + 1), turns);
        i = close + 1;
        continue;
      }
      depth++;
      out += ch;
      i++;
      continue;
    }
    if (ch === ")") depth--;
    out += ch;
    i++;
  }
  return out;
}

function provided(v: unknown): boolean {
  return v !== undefined && v !== null && String(v).trim() !== "";
}

function readHeadAt(text: string): SchPt {
  const cut = text.search(/\((attrs|portinst|clib)\b/);
  const head = cut >= 0 ? text.slice(0, cut) : text;
  const m = /\(at\s+(-?[\d.]+)\s+(-?[\d.]+)/.exec(head);
  if (!m) throw boardError(400, "part has no (at)");
  return { x: Number(m[1]), y: Number(m[2]) };
}

function writeHeadAt(text: string, at: SchPt): string {
  const cut = text.search(/\((attrs|portinst|clib)\b/);
  const headEnd = cut >= 0 ? cut : text.length;
  const head = text.slice(0, headEnd);
  const tail = text.slice(headEnd);
  if (!/\(at\s+-?[\d.]+\s+-?[\d.]+/.test(head)) {
    throw boardError(400, "part has no (at)");
  }
  return (
    head.replace(
      /\(at\s+(-?[\d.]+)\s+(-?[\d.]+)(\s+[^)]*)?\)/,
      (_m, _xs: string, _ys: string, rest: string | undefined) => {
        const extra = rest && rest.trim() ? " " + rest.trim() : " 1";
        return "(at " + fmtNum(at.x) + " " + fmtNum(at.y) + extra + ")";
      }
    ) + tail
  );
}

/** 目标为纸面坐标（mil，Y 向下）。x/y 为绝对位置；否则用 dx/dy。属性与管脚是局部坐标，不跟着平移。 */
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

/** 旋转页面上的元件。rot 为绝对 0–3；省略则按 delta（默认 +1）转动。portinst hot/start 同步烘焙。 */
export function rotateSchPart(filePath: string, input: RotateSchPartInput): RotateSchPartResult {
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

  const schWant =
    (input.schematic !== undefined ? String(input.schematic) : "") ||
    (input.sch !== undefined ? String(input.sch) : "") ||
    "";
  const pageWant = input.page !== undefined ? String(input.page) : "";
  const resolved = resolvePage(root, pageWant || undefined, schWant || undefined);
  const span = findPageSpan(src, resolved.name, resolved.schematic);
  const hits = scanPartSpans(src, span.open, span.close);

  const id =
    input.id !== undefined && input.id !== null && String(input.id).trim() !== ""
      ? asFiniteNumber(input.id, "id")
      : null;
  const ref =
    input.ref !== undefined && input.ref !== null && String(input.ref).trim()
      ? String(input.ref).trim()
      : "";
  if (id == null && !ref) throw boardError(400, "provide id or ref");

  const targets = hits.filter((h) => (id != null && h.id === id) || (ref && h.ref === ref));
  if (!targets.length) {
    throw boardError(404, id != null ? "part not found: id=" + id : "part not found: ref=" + ref);
  }

  const parts: RotateSchPartResult["parts"] = [];
  for (const t of [...targets].sort((a, b) => b.open - a.open)) {
    const text = src.slice(t.open, t.close + 1);
    const previousRot = readHeadRot(text);
    const rot = nextRot(previousRot, input.rot, input.delta);
    const turns = normQuarter(rot - previousRot);
    let next = writeHeadRot(text, rot);
    next = rotatePortinstPoints(next, turns);
    src = src.slice(0, t.open) + next + src.slice(t.close + 1);
    parts.push({ id: t.id, ref: t.ref, rot, previousRot });
  }
  parts.reverse();
  fs.writeFileSync(abs, src, "utf8");
  return { schematic: resolved.schematic, page: resolved.name, parts };
}

/** 移动页面上的元件。x/y 为绝对纸面坐标；省略则按 dx/dy。只改实例 (at)，局部属性与管脚保持不动。 */
export function moveSchPart(filePath: string, input: MoveSchPartInput): MoveSchPartResult {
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

  const schWant =
    (input.schematic !== undefined ? String(input.schematic) : "") ||
    (input.sch !== undefined ? String(input.sch) : "") ||
    "";
  const pageWant = input.page !== undefined ? String(input.page) : "";
  const resolved = resolvePage(root, pageWant || undefined, schWant || undefined);
  const span = findPageSpan(src, resolved.name, resolved.schematic);
  const hits = scanPartSpans(src, span.open, span.close);

  const id = provided(input.id) ? asFiniteNumber(input.id, "id") : null;
  const ref = provided(input.ref) ? String(input.ref).trim() : "";
  if (id == null && !ref) throw boardError(400, "provide id or ref");

  const targets = hits.filter((h) => (id != null && h.id === id) || (ref && h.ref === ref));
  if (!targets.length) {
    throw boardError(404, id != null ? "part not found: id=" + id : "part not found: ref=" + ref);
  }

  const parts: MoveSchPartResult["parts"] = [];
  for (const t of [...targets].sort((a, b) => b.open - a.open)) {
    const text = src.slice(t.open, t.close + 1);
    const previousFile = readHeadAt(text);
    const previous = fileToScene(previousFile);
    const target = moveTarget(previousFile, input);
    src = src.slice(0, t.open) + writeHeadAt(text, target.file) + src.slice(t.close + 1);
    parts.push({
      id: t.id,
      ref: t.ref,
      x: target.scene.x,
      y: target.scene.y,
      previousX: previous.x,
      previousY: previous.y,
    });
  }
  parts.reverse();
  fs.writeFileSync(abs, src, "utf8");
  return { schematic: resolved.schematic, page: resolved.name, parts };
}

/** 按 id 或 ref 删除页面上的元件实例（不删 cache package）。 */
export function deleteSchPart(filePath: string, input: DeleteSchPartInput): DeleteSchPartResult {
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

  const schWant =
    (input.schematic !== undefined ? String(input.schematic) : "") ||
    (input.sch !== undefined ? String(input.sch) : "") ||
    "";
  const pageWant = input.page !== undefined ? String(input.page) : "";
  const resolved = resolvePage(root, pageWant || undefined, schWant || undefined);
  const span = findPageSpan(src, resolved.name, resolved.schematic);
  const hits = scanPartSpans(src, span.open, span.close);

  const id =
    input.id !== undefined && input.id !== null && String(input.id).trim() !== ""
      ? asFiniteNumber(input.id, "id")
      : null;
  const ref =
    input.ref !== undefined && input.ref !== null && String(input.ref).trim()
      ? String(input.ref).trim()
      : "";

  if (id == null && !ref) throw boardError(400, "provide id or ref");

  const targets = hits.filter((h) => (id != null && h.id === id) || (ref && h.ref === ref));
  if (!targets.length) {
    throw boardError(404, id != null ? "part not found: id=" + id : "part not found: ref=" + ref);
  }

  const deleted: DeleteSchPartResult["deleted"] = [];
  const ordered = [...targets].sort((a, b) => b.open - a.open);
  for (const t of ordered) {
    const rem = expandRemoveSpan(src, t.open, t.close);
    src = src.slice(0, rem.from) + src.slice(rem.to);
    deleted.push({ id: t.id, ref: t.ref, pkg: t.pkg, lib: t.lib });
  }
  deleted.reverse();
  fs.writeFileSync(abs, src, "utf8");
  return { schematic: resolved.schematic, page: resolved.name, deleted };
}

/** 列举纸面元件实例（坐标 mil，Y 向下）。 */
export function listSchParts(
  filePath: string,
  opts?: { schematic?: string; page?: string; ref?: string }
): SchPartListItem[] {
  const abs = String(filePath || "").trim();
  const src = fs.readFileSync(abs, "utf8");
  const root = parseSexpr(src);
  if (!isList(root) || root.tag !== "hqsch") return [];
  const out: SchPartListItem[] = [];
  const wantSch = opts?.schematic?.trim() || "";
  const wantPage = opts?.page?.trim() || "";
  const wantRef = opts?.ref?.trim() || "";
  for (const sch of children(root, "schematic")) {
    const schematic = listName(sch) || "";
    if (wantSch && schematic !== wantSch) continue;
    for (const page of children(sch, "page")) {
      const pageName = listName(page) || "";
      if (wantPage && pageName !== wantPage) continue;
      for (const part of children(page, "part")) {
        const ref = atomChild(part, "ref") || listName(part) || "";
        if (wantRef && ref !== wantRef) continue;
        const at = pointChild(part, "at");
        if (!at) continue;
        const scene = fileToScene(at);
        out.push({
          schematic,
          page: pageName,
          id: numChild(part, "id", 0),
          ref,
          pkg: atomChild(part, "pkg") || "",
          lib: atomChild(part, "lib") || "",
          value: atomChild(part, "value") || "",
          x: scene.x,
          y: scene.y,
          rot: numChild(part, "rot", 0),
          mirror: numChild(part, "mirror", 0),
        });
      }
    }
  }
  return out;
}
