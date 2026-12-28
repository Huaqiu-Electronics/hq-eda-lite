import { readSchText, writeSchText } from "../session/schDocument";
/**
 * HQSchLib / design cache：新建库、空白元件(package)、连接符号。
 * 对齐 yuanlitu WorkSpaceSession::onNewPart / onNewSymbol。
 */
import fs from "fs";
import path from "path";
import {
  children,
  isList,
  listName,
  parseSexpr,
  type SExpr,
  type SList,
} from "./sexpr";
import { boardError } from "../board/boardEdit";

export type CreateHqschLibInput = {
  /** 输出 .HQSchLib 路径 */
  path?: unknown;
  libPath?: unknown;
  overwrite?: unknown;
};

export type CreateHqschLibResult = {
  libPath: string;
  bytes: number;
  created: boolean;
};

export type CreateLibPartInput = {
  /** 写入 .HQSchLib；与 session 板卡 cache 二选一（由调用方传入已解析的 targetPath + mode） */
  name?: unknown;
  part?: unknown;
  pkg?: unknown;
  refdes?: unknown;
  ref?: unknown;
  footprint?: unknown;
  fp?: unknown;
  /** 单元数，默认 1 */
  sections?: unknown;
  sectionCount?: unknown;
  /** 同质，默认 true（对齐 NewPartWidget m_nType==0） */
  homogeneous?: unknown;
  homo?: unknown;
  /** 引脚号可见，默认 true */
  pinNumbersVisible?: unknown;
  pinnumvis?: unknown;
  /** 可选起始引脚（省略则空框，与 yuanlitu 一致） */
  pins?: unknown;
};

export type CreateLibPartResult = {
  name: string;
  refdes: string;
  footprint: string;
  sections: number;
  homogeneous: boolean;
  libPath: string;
  target: "hqschlib" | "cache";
};

export type CreateLibSymbolInput = {
  name?: unknown;
  /** global|power|ground|offpage|port|titleblock（power/ground → global） */
  kind?: unknown;
  type?: unknown;
};

export type CreateLibSymbolResult = {
  name: string;
  kind: "global" | "offpage" | "port" | "titleblock";
  libPath: string;
  target: "hqschlib" | "cache";
};

export type LibListItem =
  | { kind: "package"; name: string; refdes: string }
  | { kind: "global" | "offpage" | "port" | "titleblock"; name: string };

function qAtom(s: string): string {
  if (s === "") return '""';
  if (/^[A-Za-z0-9_+\-./]+$/.test(s)) return s;
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

function fmtNum(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const r = Math.round(n);
  if (Math.abs(n - r) < 1e-6) return String(r);
  return String(Math.round(n * 1000) / 1000);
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

function asInt(v: unknown, label: string, def: number): number {
  if (v === undefined || v === null || v === "") return def;
  const n = typeof v === "number" ? v : Number(String(v).trim());
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    throw boardError(400, label + " must be an integer");
  }
  return n;
}

function validateName(raw: unknown, label: string): string {
  const n = String(raw ?? "")
    .trim()
    .replace(/[^\w.\-+]/g, "_");
  if (!n) throw boardError(400, "missing " + label);
  if (!/^[A-Za-z][\w.\-+]*$/.test(n)) {
    throw boardError(400, "invalid " + label + ": " + String(raw));
  }
  return n;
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
  throw boardError(500, "unclosed sexpr at " + open);
}

function findRootContainerSpan(
  src: string,
  tag: "hqschlib" | "cache"
): { open: number; close: number } {
  const re = new RegExp("\\(" + tag + "(?=\\s|\\))");
  const m = re.exec(src);
  if (!m || m.index == null) {
    throw boardError(400, "missing (" + tag + " …)");
  }
  return { open: m.index, close: findMatchingClose(src, m.index) };
}

function buildEmptyHqschLibText(libPath: string): string {
  const p = libPath.replace(/\\/g, "/");
  return [
    "(hqschlib (version 4) (encoding utf-8) (path " + qAtom(p) + ")",
    "  (ftable",
    "    (f 0 (cs 0) (esc 0) (h 8) (it 0) (nm Arial) (ori 0) (wt 400) (w 4))",
    "    (f 1 (cs 0) (esc 900) (h 5) (it 0) (nm Arial) (ori 0) (wt 400) (w 4))",
    "  )",
    ")",
    "",
  ].join("\n");
}

/** 新建空白 `.HQSchLib`（或已存在且未 overwrite 时返回现有）。 */
export function createHqschLib(input: CreateHqschLibInput): CreateHqschLibResult {
  const raw =
    (input.path != null && String(input.path).trim()) ||
    (input.libPath != null && String(input.libPath).trim()) ||
    "";
  if (!raw) throw boardError(400, "missing path / libPath");
  const abs = path.resolve(raw);
  if (path.extname(abs).toLowerCase() !== ".hqschlib") {
    throw boardError(400, "path must end with .HQSchLib: " + abs);
  }
  const overwrite = asBool(input.overwrite, false);
  if (fs.existsSync(abs) && !overwrite) {
    return { libPath: abs, bytes: fs.statSync(abs).size, created: false };
  }
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const text = buildEmptyHqschLibText(abs);
  fs.writeFileSync(abs, text, "utf8");
  return { libPath: abs, bytes: Buffer.byteLength(text, "utf8"), created: true };
}

type StarterPin = {
  number: string;
  name: string;
  hot: { x: number; y: number };
  start: { x: number; y: number };
  type: number;
};

function parseStarterPins(raw: unknown): StarterPin[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw boardError(400, "pins must be an array");
  const out: StarterPin[] = [];
  raw.forEach((item, i) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw boardError(400, "pins[" + i + "] must be an object");
    }
    const o = item as Record<string, unknown>;
    const number = String(o.number ?? o.num ?? i + 1);
    const name = String(o.name ?? o.nm ?? "~");
    const x = Number(o.x ?? o.hotX ?? 0);
    const y = Number(o.y ?? o.hotY ?? 0);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw boardError(400, "pins[" + i + "].x/y must be finite");
    }
    // API：mil，Y 向下 → 文件局部 Y 向上
    const hot = { x, y: -y };
    const len = Number(o.length ?? 10);
    const side = String(o.side ?? o.orient ?? "left").toLowerCase();
    let start = { x: hot.x, y: hot.y };
    if (side === "left" || side === "l" || side === "0") start = { x: hot.x + Math.abs(len), y: hot.y };
    else if (side === "right" || side === "r" || side === "2") start = { x: hot.x - Math.abs(len), y: hot.y };
    else if (side === "up" || side === "top" || side === "u" || side === "3")
      start = { x: hot.x, y: hot.y - Math.abs(len) };
    else if (side === "down" || side === "bottom" || side === "d" || side === "1")
      start = { x: hot.x, y: hot.y + Math.abs(len) };
    if (o.startX !== undefined || o.startY !== undefined) {
      start = {
        x: Number(o.startX ?? start.x),
        y: -(Number(o.startY ?? -start.y)),
      };
    }
    const type = Number(o.type ?? 4);
    out.push({
      number,
      name,
      hot,
      start,
      type: Number.isFinite(type) ? type : 4,
    });
  });
  return out;
}

function buildEmptyPackageBlock(opts: {
  name: string;
  lib: string;
  refdes: string;
  footprint: string;
  sections: number;
  homogeneous: boolean;
  pinNumbersVisible: boolean;
  pins: StarterPin[];
  indent?: string;
}): string {
  const pad = opts.indent ?? "  ";
  const pad2 = pad + "  ";
  const pad3 = pad2 + "  ";
  const pad4 = pad3 + "  ";
  const sectionCount = Math.max(1, opts.sections);
  const lines: string[] = [];
  lines.push(pad + "(package " + qAtom(opts.name));
  lines.push(pad2 + "(lib " + qAtom(opts.lib) + ")");
  lines.push(pad2 + "(alpha 0) (homo " + (opts.homogeneous ? 1 : 0) + ")");
  lines.push(pad2 + "(fp " + qAtom(opts.footprint) + ') (pcblib "")');
  lines.push(pad2 + "(refdes " + qAtom(opts.refdes) + ")");

  const cells: { name: string; phySlots: number }[] = [];
  if (opts.homogeneous) {
    // 同质：一个 cell，phy 槽位数 = sections
    cells.push({ name: opts.name, phySlots: sectionCount });
  } else {
    for (let s = 0; s < sectionCount; s++) {
      cells.push({
        name: sectionCount === 1 ? opts.name : opts.name + String.fromCharCode(65 + s),
        phySlots: 1,
      });
    }
  }

  for (const cell of cells) {
    lines.push(pad2 + "(cell " + qAtom(cell.name));
    lines.push(pad3 + '(nview ""');
    lines.push(pad4 + "(lib " + qAtom(opts.lib) + ")");
    lines.push(pad4 + "(bbox");
    lines.push(pad4 + "  (p1 -60 -80 1)");
    lines.push(pad4 + "  (p2 60 80 1)");
    lines.push(pad4 + ")");
    opts.pins.forEach((pin, i) => {
      const pos = i + 1;
      lines.push(pad4 + "(pin");
      lines.push(
        pad4 + "  (hot " + fmtNum(pin.hot.x) + " " + fmtNum(pin.hot.y) + " 1)"
      );
      lines.push(pad4 + "  (nm " + qAtom(pin.name) + ") (pos " + pos + ")");
      lines.push(
        pad4 + "  (start " + fmtNum(pin.start.x) + " " + fmtNum(pin.start.y) + " 1)"
      );
      lines.push(pad4 + "  (type " + pin.type + ") (shape 9)");
      lines.push(pad4 + "  (attrs");
      lines.push(
        pad4 +
          "    (attr PinName (at " +
          fmtNum((pin.hot.x + pin.start.x) / 2) +
          " " +
          fmtNum((pin.hot.y + pin.start.y) / 2) +
          " 1) (tj 2) (fid 0) (c 0 0 0 0))"
      );
      lines.push(
        pad4 +
          "    (attr PinNumber " +
          qAtom(pin.number) +
          " (at " +
          fmtNum(pin.hot.x) +
          " " +
          fmtNum(pin.hot.y) +
          " 1) (tj 2) (dt 1) (fid 0) (c 0 0 0 0))"
      );
      lines.push(pad4 + "  )");
      lines.push(pad4 + ")");
    });
    lines.push(
      pad4 +
        "(rect (ls 0) (lw 1) (al 1) (fs 1) (hs 0) (al2 1) (min -40 -50 1) (max 40 50 1) (c 0 0 0 1))"
    );
    lines.push(pad4 + "(attrs");
    lines.push(
      pad4 +
        '  (attr "Part Reference" ' +
        qAtom(opts.refdes + "?") +
        " (id 0) (at -60 -90 1) (tj 2) (dt 1) (fid 0) (c 0 0 0 0))"
    );
    lines.push(
      pad4 +
        "  (attr Value " +
        qAtom(opts.name) +
        " (id 0) (at -60 80 1) (tj 2) (dt 1) (fid 0) (c 0 0 0 0))"
    );
    lines.push(
      pad4 +
        "  (attr pcbFootprint " +
        qAtom(opts.footprint) +
        " (id 0) (at -60 90 1) (tj 2) (fid 0) (c 0 0 0 0))"
    );
    lines.push(pad4 + ")");
    lines.push(
      pad4 +
        "(sfx .Normal) (pinnumvis " +
        (opts.pinNumbersVisible ? 1 : 0) +
        ") (pinnamerot 1) (pinnamevis 1)"
    );
    lines.push(pad4 + '(clib "") (cview "") (cvtype 0)');
    lines.push(pad4 + "(pval " + qAtom(opts.name) + ") (pref " + qAtom(opts.refdes) + ")");
    lines.push(pad3 + ")");
    lines.push(pad3 + "(phy");
    if (opts.pins.length) {
      opts.pins.forEach((pin, i) => {
        lines.push(pad4 + "(pinnum " + qAtom(pin.number) + " " + (i + 1) + ")");
      });
    }
    lines.push(pad3 + ")");
    lines.push(pad2 + ")");
  }

  lines.push(pad + ")");
  return lines.join("\n");
}

function buildEmptySymbolBlock(opts: {
  kind: "global" | "offpage" | "port" | "titleblock";
  name: string;
  lib: string;
  indent?: string;
}): string {
  const pad = opts.indent ?? "  ";
  const pad2 = pad + "  ";
  const pad3 = pad2 + "  ";
  const pinType =
    opts.kind === "global" ? 7 : opts.kind === "offpage" || opts.kind === "port" ? 0 : 4;
  const lines: string[] = [];
  lines.push(pad + "(" + opts.kind + " " + qAtom(opts.name));
  lines.push(pad2 + "(lib " + qAtom(opts.lib) + ")");
  lines.push(pad2 + "(bbox");
  lines.push(pad3 + "(p1 -50 -50 1)");
  lines.push(pad3 + "(p2 50 50 1)");
  lines.push(pad2 + ")");
  if (opts.kind !== "titleblock") {
    lines.push(pad2 + "(pin");
    lines.push(pad3 + "(hot -50 -50 1)");
    lines.push(pad3 + "(nm $PIN0) (pos 0)");
    lines.push(pad3 + "(start -50 -50 1)");
    lines.push(pad3 + "(type " + pinType + ") (shape 8)");
    lines.push(pad2 + ")");
  }
  lines.push(pad2 + "(attrs");
  lines.push(
    pad3 +
      "(attr Name " +
      qAtom(opts.name) +
      " (at -50 50 1) (dt 1) (fid 0) (c 0 0 0 0))"
  );
  lines.push(pad2 + ")");
  // 简易可见外形
  lines.push(
    pad2 +
      "(rect (ls 0) (lw 1) (al 1) (fs 1) (min -30 -30 1) (max 30 30 1) (c 0 0 0 1))"
  );
  lines.push(pad + ")");
  return lines.join("\n");
}

function loadLibRoot(abs: string): { src: string; root: SList } {
  if (!fs.existsSync(abs)) throw boardError(404, "library not found: " + abs);
  const src = readSchText(abs);
  let root: SExpr;
  try {
    root = parseSexpr(src);
  } catch (e) {
    throw boardError(400, "invalid library sexpr: " + (e instanceof Error ? e.message : String(e)));
  }
  if (!isList(root)) throw boardError(400, "invalid library root");
  return { src, root };
}

function listNamesInLib(root: SList): Set<string> {
  const names = new Set<string>();
  const scan = (node: SList) => {
    for (const tag of ["package", "global", "offpage", "port", "titleblock"] as const) {
      for (const child of children(node, tag)) {
        const n = listName(child);
        if (n) names.add(n);
      }
    }
  };
  if (root.tag === "hqschlib") scan(root);
  else if (root.tag === "hqsch") {
    const cache = root.kids.find((k) => isList(k) && k.tag === "cache") as SList | undefined;
    if (cache) scan(cache);
  }
  return names;
}

function insertBlockIntoContainer(
  src: string,
  containerTag: "hqschlib" | "cache",
  block: string
): string {
  const span = findRootContainerSpan(src, containerTag);
  const before = src.slice(0, span.close);
  const after = src.slice(span.close);
  const needNl = !before.endsWith("\n");
  return before + (needNl ? "\n" : "") + block + (block.endsWith("\n") ? "" : "\n") + after;
}

function resolveSymbolKind(raw: unknown): CreateLibSymbolResult["kind"] {
  const s = String(raw ?? "global")
    .trim()
    .toLowerCase();
  if (s === "global" || s === "power" || s === "ground" || s === "gnd" || s === "0") {
    return "global";
  }
  if (s === "offpage" || s === "off-page" || s === "2") return "offpage";
  if (s === "port" || s === "hierarchical_port" || s === "hier" || s === "3") return "port";
  if (s === "titleblock" || s === "title" || s === "titleblk" || s === "4") return "titleblock";
  throw boardError(
    400,
    "kind must be global|power|ground|offpage|port|titleblock (got " + String(raw) + ")"
  );
}

/**
 * 在 `.HQSchLib` 或 HQSch `(cache …)` 中新建空白 package。
 * @param targetPath 库文件或 .HQSch 路径
 * @param mode hqschlib | cache
 */
export function createLibPart(
  targetPath: string,
  mode: "hqschlib" | "cache",
  input: CreateLibPartInput
): CreateLibPartResult {
  const abs = path.resolve(String(targetPath || "").trim());
  if (!abs) throw boardError(400, "missing target path");

  if (mode === "hqschlib") {
    if (!fs.existsSync(abs)) {
      createHqschLib({ path: abs, overwrite: false });
    }
  } else if (!fs.existsSync(abs)) {
    throw boardError(404, "board not found: " + abs);
  }

  const name = validateName(input.name ?? input.part ?? input.pkg, "name");
  const refdesRaw =
    (input.refdes != null && String(input.refdes).trim()) ||
    (input.ref != null && String(input.ref).trim()) ||
    "U";
  const refdes = refdesRaw.replace(/\d+$/, "") || "U";
  const footprint =
    (input.footprint != null && String(input.footprint).trim()) ||
    (input.fp != null && String(input.fp).trim()) ||
    "";
  const sections = Math.max(
    1,
    asInt(input.sections ?? input.sectionCount, "sections", 1)
  );
  const homogeneous = asBool(
    input.homogeneous !== undefined ? input.homogeneous : input.homo,
    true
  );
  const pinNumbersVisible = asBool(
    input.pinNumbersVisible !== undefined ? input.pinNumbersVisible : input.pinnumvis,
    true
  );
  const pins = parseStarterPins(input.pins);

  const { src, root } = loadLibRoot(abs);
  if (mode === "hqschlib" && root.tag !== "hqschlib") {
    throw boardError(400, "not an HQSchLib: " + abs);
  }
  if (mode === "cache" && root.tag !== "hqsch") {
    throw boardError(400, "not an HQSch: " + abs);
  }
  const existing = listNamesInLib(root);
  if (existing.has(name)) {
    throw boardError(409, "name already exists: " + name);
  }

  const libLabel = abs.replace(/\\/g, "/");
  const block = buildEmptyPackageBlock({
    name,
    lib: libLabel,
    refdes,
    footprint,
    sections,
    homogeneous,
    pinNumbersVisible,
    pins,
    indent: mode === "cache" ? "    " : "  ",
  });
  // scrub any accidental comment artifacts — rebuild already clean
  const next = insertBlockIntoContainer(src, mode === "cache" ? "cache" : "hqschlib", block);
  try {
    parseSexpr(next);
  } catch (e) {
    throw boardError(
      500,
      "created package produced invalid sexpr: " + (e instanceof Error ? e.message : String(e))
    );
  }
  writeSchText(abs, next);
  return {
    name,
    refdes,
    footprint,
    sections,
    homogeneous,
    libPath: abs,
    target: mode,
  };
}

/** 在库或 design cache 中新建连接符号。 */
export function createLibSymbol(
  targetPath: string,
  mode: "hqschlib" | "cache",
  input: CreateLibSymbolInput
): CreateLibSymbolResult {
  const abs = path.resolve(String(targetPath || "").trim());
  if (!abs) throw boardError(400, "missing target path");
  if (mode === "hqschlib" && !fs.existsSync(abs)) {
    createHqschLib({ path: abs, overwrite: false });
  } else if (!fs.existsSync(abs)) {
    throw boardError(404, "board not found: " + abs);
  }

  const name = validateName(input.name, "name");
  const kind = resolveSymbolKind(input.kind ?? input.type);
  const { src, root } = loadLibRoot(abs);
  if (mode === "hqschlib" && root.tag !== "hqschlib") {
    throw boardError(400, "not an HQSchLib: " + abs);
  }
  if (mode === "cache" && root.tag !== "hqsch") {
    throw boardError(400, "not an HQSch: " + abs);
  }
  if (listNamesInLib(root).has(name)) {
    throw boardError(409, "name already exists: " + name);
  }
  const block = buildEmptySymbolBlock({
    kind,
    name,
    lib: abs.replace(/\\/g, "/"),
    indent: mode === "cache" ? "    " : "  ",
  });
  const next = insertBlockIntoContainer(src, mode === "cache" ? "cache" : "hqschlib", block);
  try {
    parseSexpr(next);
  } catch (e) {
    throw boardError(
      500,
      "created symbol produced invalid sexpr: " + (e instanceof Error ? e.message : String(e))
    );
  }
  writeSchText(abs, next);
  return { name, kind, libPath: abs, target: mode };
}

/** 列举 HQSchLib 或 HQSch cache 中的 package / 符号。 */
export function listLibEntries(filePath: string): LibListItem[] {
  const abs = path.resolve(String(filePath || "").trim());
  const { root } = loadLibRoot(abs);
  const out: LibListItem[] = [];
  const scan = (node: SList) => {
    for (const pkg of children(node, "package")) {
      const name = listName(pkg);
      if (!name) continue;
      const refdes =
        (() => {
          for (const k of pkg.kids) {
            if (isList(k) && k.tag === "refdes" && typeof k.kids[0] === "string") {
              return String(k.kids[0]);
            }
          }
          return "U";
        })();
      out.push({ kind: "package", name, refdes });
    }
    for (const tag of ["global", "offpage", "port", "titleblock"] as const) {
      for (const sym of children(node, tag)) {
        const name = listName(sym);
        if (name) out.push({ kind: tag, name });
      }
    }
  };
  if (root.tag === "hqschlib") scan(root);
  else if (root.tag === "hqsch") {
    const cache = root.kids.find((k) => isList(k) && k.tag === "cache") as SList | undefined;
    if (cache) scan(cache);
  }
  return out;
}
