/**
 * HQSch（version-4 sexpr）就地编辑：放置导线（对齐 yuanlitu PlaceWire）。
 * API 坐标：mil，Y 向下（与 /api/sch/scene DTO 一致）；落盘时翻转为文件 Y 向上。
 */
import fs from "fs";
import {
  atomChild,
  children,
  isList,
  listName,
  numChild,
  parseSexpr,
  type SExpr,
  type SList,
} from "./sexpr";
import { boardError } from "../board/boardEdit";

export type SchPt = { x: number; y: number };

export type PlaceSchWireInput = {
  /** 原理图名（`(schematic NAME …)`）；省略则用第一个含目标页的 schematic */
  schematic?: string;
  sch?: string;
  page?: string;
  points?: unknown;
  x1?: unknown;
  y1?: unknown;
  x2?: unknown;
  y2?: unknown;
  net?: unknown;
  /** 默认 true；网格默认 10 mil */
  snap_to_grid?: unknown;
  snapToGrid?: unknown;
  grid?: unknown;
};

export type SchWireSegmentView = {
  id: number;
  net: string;
  start: SchPt;
  end: SchPt;
  /** 文件坐标（Y 向上） */
  fileStart: SchPt;
  fileEnd: SchPt;
};

export type PlaceSchWireResult = {
  schematic: string;
  page: string;
  net: string;
  segments: SchWireSegmentView[];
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

function parsePoints(input: PlaceSchWireInput): SchPt[] {
  if (Array.isArray(input.points)) {
    if (input.points.length < 2) {
      throw boardError(400, "points must have at least 2 vertices");
    }
    return input.points.map((raw, i) => {
      if (!Array.isArray(raw) || raw.length < 2) {
        throw boardError(400, "points[" + i + "] must be [x,y]");
      }
      return {
        x: asFiniteNumber(raw[0], "points[" + i + "].x"),
        y: asFiniteNumber(raw[1], "points[" + i + "].y"),
      };
    });
  }
  if (
    input.x1 !== undefined ||
    input.y1 !== undefined ||
    input.x2 !== undefined ||
    input.y2 !== undefined
  ) {
    return [
      {
        x: asFiniteNumber(input.x1, "x1"),
        y: asFiniteNumber(input.y1, "y1"),
      },
      {
        x: asFiniteNumber(input.x2, "x2"),
        y: asFiniteNumber(input.y2, "y2"),
      },
    ];
  }
  throw boardError(400, "provide points:[[x,y],...] or x1,y1,x2,y2");
}

function assertOrtho(a: SchPt, b: SchPt) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (dx === 0 && dy === 0) {
    throw boardError(400, "wire segment length must be > 0");
  }
  if (dx !== 0 && dy !== 0) {
    throw boardError(400, "sch wire must be horizontal or vertical");
  }
}

function walkIds(node: SExpr, acc: { maxId: number }) {
  if (!isList(node)) return;
  if (node.tag === "id" && node.kids.length > 0 && typeof node.kids[0] === "string") {
    const n = Number(node.kids[0]);
    if (Number.isFinite(n) && n > acc.maxId) acc.maxId = n;
  }
  if (node.tag === "tlast" && node.kids.length > 0 && typeof node.kids[0] === "string") {
    const n = Number(node.kids[0]);
    if (Number.isFinite(n) && n > acc.maxId) acc.maxId = n;
  }
  for (const k of node.kids) walkIds(k, acc);
}

function listSchematics(root: SList): SList[] {
  return children(root, "schematic");
}

function resolvePage(
  root: SList,
  pageName?: string,
  schematicName?: string
): { page: SList; name: string; schematic: string; schNode: SList } {
  if (root.tag !== "hqsch") {
    throw boardError(400, "root must be (hqsch …)");
  }
  const schematics = listSchematics(root);
  if (!schematics.length) throw boardError(400, "no schematic in HQSch");

  const wantSch =
    schematicName && String(schematicName).trim()
      ? String(schematicName).trim()
      : "";
  const wantPage =
    pageName && String(pageName).trim() ? String(pageName).trim() : "";

  const candidates = wantSch
    ? schematics.filter((s) => listName(s) === wantSch)
    : schematics;
  if (wantSch && !candidates.length) {
    throw boardError(404, "schematic not found: " + wantSch);
  }

  for (const sch of candidates) {
    const pages = children(sch, "page");
    if (!pages.length) continue;
    if (!wantPage) {
      return {
        page: pages[0],
        name: listName(pages[0]) || "PAGE1",
        schematic: listName(sch) || "",
        schNode: sch,
      };
    }
    for (const p of pages) {
      if (listName(p) === wantPage) {
        return {
          page: p,
          name: wantPage,
          schematic: listName(sch) || "",
          schNode: sch,
        };
      }
    }
  }
  throw boardError(
    404,
    wantPage
      ? "page not found: " + wantPage + (wantSch ? " in " + wantSch : "")
      : "no page in HQSch"
  );
}

/** 从 `open` 处的 `(` 起找匹配闭合 `)` 下标。 */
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

/**
 * 在指定 schematic 内定位 `(page NAME` 列表的起止（含两侧括号）。
 */
function findPageSpan(
  src: string,
  pageName: string,
  schematicName: string
): { open: number; close: number } {
  // 先定位 schematic，再在其范围内找 page（避免多 schematic 同名 PAGE1）
  const schPatterns = [
    new RegExp("\\(schematic\\s+" + escapeRegExp(schematicName) + "(?=\\s|\\))"),
    new RegExp('\\(schematic\\s+"' + escapeRegExp(schematicName) + '"(?=\\s|\\))'),
  ];
  let schOpen = -1;
  for (const re of schPatterns) {
    const m = re.exec(src);
    if (m) {
      schOpen = m.index;
      break;
    }
  }
  if (schOpen < 0) {
    throw boardError(404, "schematic text span not found: " + schematicName);
  }
  const schClose = findMatchingClose(src, schOpen);
  const region = src.slice(schOpen, schClose + 1);

  const pagePatterns = [
    new RegExp("\\(page\\s+" + escapeRegExp(pageName) + "(?=\\s|\\))"),
    new RegExp('\\(page\\s+"' + escapeRegExp(pageName) + '"(?=\\s|\\))'),
  ];
  let rel = -1;
  for (const re of pagePatterns) {
    const m = re.exec(region);
    if (m) {
      rel = m.index;
      break;
    }
  }
  if (rel < 0) {
    throw boardError(
      404,
      "page text span not found: " + pageName + " in " + schematicName
    );
  }
  const open = schOpen + rel;
  const close = findMatchingClose(src, open);
  return { open, close };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 在 page span 内找导线插入点：最后一个 net/bus 之后，否则在 page 闭合 `)` 前。
 */
function findWireInsertPos(src: string, open: number, close: number): number {
  const body = src.slice(open, close);
  let lastEnd = -1;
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
    if (ch === "(" && (body.startsWith("(net", i) || body.startsWith("(bus", i))) {
      const afterTag = body[i + 4];
      if (afterTag === " " || afterTag === "\t" || afterTag === "\n" || afterTag === "\r" || afterTag === '"') {
        let depth = 0;
        let j = i;
        let inStr = false;
        for (; j < body.length; j++) {
          const c = body[j];
          if (inStr) {
            if (c === "\\") {
              j++;
              continue;
            }
            if (c === '"') inStr = false;
            continue;
          }
          if (c === '"') {
            inStr = true;
            continue;
          }
          if (c === "(") depth++;
          else if (c === ")") {
            depth--;
            if (depth === 0) {
              lastEnd = j + 1;
              i = j + 1;
              break;
            }
          }
        }
        if (depth !== 0) break;
        continue;
      }
    }
    i++;
  }
  if (lastEnd >= 0) return open + lastEnd;
  return close;
}

function nextIds(maxId: number): { id: number; tlast: string; autoNet: string } {
  const base = Math.max(10_000_000, Math.floor(maxId) + 1);
  const id = base;
  const tlastNum = base + 1;
  const tlast = String(tlastNum);
  return { id, tlast, autoNet: "N" + tlast.slice(-7) };
}

function formatWireBlock(
  indent: string,
  id: number,
  net: string,
  tlast: string,
  a: SchPt,
  b: SchPt
): string {
  const pad = indent;
  const pad2 = indent + "  ";
  const pad3 = indent + "    ";
  return (
    "\n" +
    pad +
    "(net \"\"\n" +
    pad2 +
    "(wire\n" +
    pad3 +
    "(id " +
    id +
    ") (nm " +
    qAtom(net) +
    ") (tlast " +
    tlast +
    ") (orig 0)\n" +
    pad3 +
    "(start " +
    fmtNum(a.x) +
    " " +
    fmtNum(a.y) +
    " 1)\n" +
    pad3 +
    "(end " +
    fmtNum(b.x) +
    " " +
    fmtNum(b.y) +
    " 1)\n" +
    pad3 +
    "(ls 0) (lw 0) (al 1)\n" +
    pad2 +
    ")\n" +
    pad +
    ")"
  );
}

function detectIndent(src: string, insertAt: number): string {
  // Prefer page-body indent: two spaces more than `(page`
  let i = insertAt;
  while (i > 0 && src[i - 1] !== "\n") i--;
  const lineStart = i;
  let j = lineStart;
  while (j < src.length && (src[j] === " " || src[j] === "\t")) j++;
  const cur = src.slice(lineStart, j);
  if (cur.length > 0) return cur;
  return "      ";
}

/**
 * 在 .HQSch 文件中追加正交导线段（可多段折线）。
 */
export function placeSchWire(filePath: string, input: PlaceSchWireInput): PlaceSchWireResult {
  const abs = String(filePath || "").trim();
  if (!abs) throw boardError(400, "missing HQSch path");
  if (!fs.existsSync(abs)) throw boardError(404, "board not found: " + abs);

  const src = fs.readFileSync(abs, "utf8");
  let root: SExpr;
  try {
    root = parseSexpr(src);
  } catch (e) {
    throw boardError(400, "invalid HQSch sexpr: " + (e instanceof Error ? e.message : String(e)));
  }
  if (!isList(root)) throw boardError(400, "root must be (hqsch …)");

  const pageNameOpt =
    input.page !== undefined && input.page !== null ? String(input.page) : undefined;
  const schNameOpt =
    input.schematic !== undefined && input.schematic !== null
      ? String(input.schematic)
      : input.sch !== undefined && input.sch !== null
        ? String(input.sch)
        : undefined;
  const { name: pageName, schematic: schName } = resolvePage(
    root,
    pageNameOpt,
    schNameOpt
  );

  const snap = asBool(
    input.snap_to_grid !== undefined ? input.snap_to_grid : input.snapToGrid,
    true
  );
  const grid =
    input.grid !== undefined && input.grid !== null
      ? asFiniteNumber(input.grid, "grid")
      : DEFAULT_GRID_MIL;
  if (grid <= 0) throw boardError(400, "grid must be > 0");

  let pts = parsePoints(input).map((p) => ({
    x: snapCoord(p.x, grid, snap),
    y: snapCoord(p.y, grid, snap),
  }));
  for (let i = 1; i < pts.length; i++) assertOrtho(pts[i - 1], pts[i]);

  let netName = "";
  if (input.net !== undefined && input.net !== null && String(input.net).trim() !== "") {
    netName = String(input.net).trim();
  }

  const idAcc = { maxId: 0 };
  walkIds(root, idAcc);

  const span = findPageSpan(src, pageName, schName);
  const insertAt = findWireInsertPos(src, span.open, span.close);
  const indent = detectIndent(src, insertAt);

  const segments: SchWireSegmentView[] = [];
  let blocks = "";
  let cursor = idAcc.maxId;

  for (let i = 1; i < pts.length; i++) {
    const aScene = pts[i - 1];
    const bScene = pts[i];
    const ids = nextIds(cursor);
    cursor = Number(ids.tlast);
    const nm = netName || ids.autoNet;
    if (!netName) netName = nm;
    const aFile = sceneToFile(aScene);
    const bFile = sceneToFile(bScene);
    blocks += formatWireBlock(indent, ids.id, nm, ids.tlast, aFile, bFile);
    segments.push({
      id: ids.id,
      net: nm,
      start: aScene,
      end: bScene,
      fileStart: aFile,
      fileEnd: bFile,
    });
  }

  // Keep a newline before page-closing `)` when inserting at close.
  const before = src.slice(0, insertAt);
  const after = src.slice(insertAt);
  const needLeadingNl = !before.endsWith("\n");
  const next = before + (needLeadingNl ? "\n" : "") + blocks + after;
  fs.writeFileSync(abs, next, "utf8");

  return { schematic: schName, page: pageName, net: netName, segments };
}

/** 测试/调试用：只做坐标与正交校验，不写盘。 */
export function normalizeSchWireGeometry(input: PlaceSchWireInput): {
  points: SchPt[];
  filePoints: SchPt[];
} {
  const snap = asBool(
    input.snap_to_grid !== undefined ? input.snap_to_grid : input.snapToGrid,
    true
  );
  const grid =
    input.grid !== undefined && input.grid !== null
      ? asFiniteNumber(input.grid, "grid")
      : DEFAULT_GRID_MIL;
  const points = parsePoints(input).map((p) => ({
    x: snapCoord(p.x, grid, snap),
    y: snapCoord(p.y, grid, snap),
  }));
  for (let i = 1; i < points.length; i++) assertOrtho(points[i - 1], points[i]);
  return {
    points,
    filePoints: points.map(sceneToFile),
  };
}

export function listSchPages(
  filePath: string
): { schematic: string; page: string }[] {
  const src = fs.readFileSync(filePath, "utf8");
  const root = parseSexpr(src);
  if (!isList(root) || root.tag !== "hqsch") return [];
  const out: { schematic: string; page: string }[] = [];
  for (const sch of listSchematics(root)) {
    const schName = listName(sch) || "";
    for (const p of children(sch, "page")) {
      out.push({ schematic: schName, page: listName(p) || "" });
    }
  }
  return out;
}

export function countSchWires(
  filePath: string,
  pageName?: string,
  schematicName?: string
): number {
  const src = fs.readFileSync(filePath, "utf8");
  const root = parseSexpr(src);
  if (!isList(root)) return 0;
  const { page } = resolvePage(root, pageName, schematicName);
  let n = 0;
  for (const net of children(page, "net")) n += children(net, "wire").length;
  for (const bus of children(page, "bus")) n += children(bus, "wire").length;
  return n;
}

/** 读取页内第一条导线的 nm（若有）。 */
export function peekWireNet(
  filePath: string,
  pageName?: string,
  schematicName?: string
): string | null {
  const src = fs.readFileSync(filePath, "utf8");
  const root = parseSexpr(src);
  if (!isList(root)) return null;
  const { page } = resolvePage(root, pageName, schematicName);
  for (const net of children(page, "net")) {
    for (const w of children(net, "wire")) {
      return atomChild(w, "nm") || listName(net) || "";
    }
  }
  return null;
}

export function readWireById(
  filePath: string,
  wireId: number,
  pageName?: string,
  schematicName?: string
): { nm: string; start: SchPt; end: SchPt } | null {
  const src = fs.readFileSync(filePath, "utf8");
  const root = parseSexpr(src);
  if (!isList(root)) return null;
  const { page } = resolvePage(root, pageName, schematicName);
  const scan = (container: SList) => {
    for (const w of children(container, "wire")) {
      if (numChild(w, "id") === wireId) {
        const a = w.kids.find((k) => isList(k) && k.tag === "start") as SList | undefined;
        const b = w.kids.find((k) => isList(k) && k.tag === "end") as SList | undefined;
        if (!a || !b || a.kids.length < 2 || b.kids.length < 2) return null;
        return {
          nm: atomChild(w, "nm") || "",
          start: { x: Number(a.kids[0]), y: Number(a.kids[1]) },
          end: { x: Number(b.kids[0]), y: Number(b.kids[1]) },
        };
      }
    }
    return null;
  };
  for (const net of children(page, "net")) {
    const hit = scan(net);
    if (hit) return hit;
  }
  for (const bus of children(page, "bus")) {
    const hit = scan(bus);
    if (hit) return hit;
  }
  return null;
}

export type DeleteSchWireInput = {
  schematic?: string;
  sch?: string;
  page?: string;
  /** 单条导线 id（与 place 返回的 segments[].id 一致） */
  id?: unknown;
  /** 批量删除 */
  ids?: unknown;
  /** 可选：按端点匹配（mil，Y 向下）；与 id 二选一 */
  x1?: unknown;
  y1?: unknown;
  x2?: unknown;
  y2?: unknown;
};

export type DeleteSchWireResult = {
  schematic: string;
  page: string;
  deleted: SchWireSegmentView[];
};

type WireTextHit = {
  wireOpen: number;
  wireClose: number;
  containerOpen: number;
  containerClose: number;
  wireCount: number;
  id: number;
  net: string;
  fileStart: SchPt;
  fileEnd: SchPt;
};

/** 在 page 文本范围内扫描 `(net|bus … (wire …))`。 */
function scanWireTextHits(
  src: string,
  pageOpen: number,
  pageClose: number
): WireTextHit[] {
  const hits: WireTextHit[] = [];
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
    if (ch === "(" && (body.startsWith("(net", i) || body.startsWith("(bus", i))) {
      const tagLen = body.startsWith("(net", i) ? 4 : 4;
      const after = body[i + tagLen];
      if (after === " " || after === "\t" || after === "\n" || after === "\r" || after === '"') {
        const containerOpen = pageOpen + i;
        const containerClose = findMatchingClose(src, containerOpen);
        const region = src.slice(containerOpen, containerClose + 1);
        const wires: { open: number; close: number; id: number; net: string; start: SchPt; end: SchPt }[] =
          [];
        let j = 0;
        while (j < region.length) {
          const c = region[j];
          if (c === '"') {
            j++;
            while (j < region.length) {
              if (region[j] === "\\") {
                j += 2;
                continue;
              }
              if (region[j] === '"') {
                j++;
                break;
              }
              j++;
            }
            continue;
          }
          if (c === "(" && region.startsWith("(wire", j)) {
            const afterW = region[j + 5];
            if (
              afterW === " " ||
              afterW === "\t" ||
              afterW === "\n" ||
              afterW === "\r" ||
              afterW === undefined
            ) {
              const wOpen = containerOpen + j;
              const wClose = findMatchingClose(src, wOpen);
              const wText = src.slice(wOpen, wClose + 1);
              const idM = /\(id\s+(-?\d+)\)/.exec(wText);
              const nmM = /\(nm\s+("(?:\\.|[^"])*"|[^\s)]+)\)/.exec(wText);
              const startM = /\(start\s+([-\d.eE]+)\s+([-\d.eE]+)/.exec(wText);
              const endM = /\(end\s+([-\d.eE]+)\s+([-\d.eE]+)/.exec(wText);
              if (idM && startM && endM) {
                let nm = nmM ? nmM[1] : "";
                if (nm.startsWith('"') && nm.endsWith('"')) {
                  nm = nm.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
                }
                wires.push({
                  open: wOpen,
                  close: wClose,
                  id: Number(idM[1]),
                  net: nm,
                  start: { x: Number(startM[1]), y: Number(startM[2]) },
                  end: { x: Number(endM[1]), y: Number(endM[2]) },
                });
              }
              j = wClose - containerOpen + 1;
              continue;
            }
          }
          j++;
        }
        for (const w of wires) {
          hits.push({
            wireOpen: w.open,
            wireClose: w.close,
            containerOpen,
            containerClose,
            wireCount: wires.length,
            id: w.id,
            net: w.net,
            fileStart: w.start,
            fileEnd: w.end,
          });
        }
        i = containerClose - pageOpen + 1;
        continue;
      }
    }
    i++;
  }
  return hits;
}

function expandRemoveSpan(src: string, open: number, close: number): { from: number; to: number } {
  let from = open;
  let to = close + 1;
  // 吃掉块前换行与缩进空白
  let k = from;
  while (k > 0 && (src[k - 1] === " " || src[k - 1] === "\t")) k--;
  if (k > 0 && src[k - 1] === "\n") from = k - 1;
  else if (k > 0 && src[k - 1] === "\r" && k > 1 && src[k - 2] === "\n") from = k - 2;
  // 块后若还有同行空白则不额外吃；下一行留给剩余内容
  return { from, to };
}

function ptsEqual(a: SchPt, b: SchPt, eps = 1e-6): boolean {
  return Math.abs(a.x - b.x) <= eps && Math.abs(a.y - b.y) <= eps;
}

function segmentMatches(
  hit: WireTextHit,
  a: SchPt,
  b: SchPt
): boolean {
  return (
    (ptsEqual(hit.fileStart, a) && ptsEqual(hit.fileEnd, b)) ||
    (ptsEqual(hit.fileStart, b) && ptsEqual(hit.fileEnd, a))
  );
}

function parseDeleteIds(input: DeleteSchWireInput): number[] {
  const out: number[] = [];
  const push = (v: unknown) => {
    const n = asFiniteNumber(v, "id");
    if (!Number.isInteger(n)) throw boardError(400, "id must be an integer");
    out.push(n);
  };
  if (input.id !== undefined && input.id !== null && input.id !== "") {
    push(input.id);
  }
  if (Array.isArray(input.ids)) {
    for (const v of input.ids) push(v);
  }
  return [...new Set(out)];
}

/**
 * 删除原理图导线（按 id / ids，或按端点 x1,y1,x2,y2）。
 * 若父 net/bus 仅含该 wire，则整块移除；否则只删 wire 子节点。
 */
export function deleteSchWire(filePath: string, input: DeleteSchWireInput): DeleteSchWireResult {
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
  const span = findPageSpan(src, pageName, schName);
  const hits = scanWireTextHits(src, span.open, span.close);

  const ids = parseDeleteIds(input);
  let targets: WireTextHit[] = [];

  if (ids.length) {
    for (const id of ids) {
      const hit = hits.find((h) => h.id === id);
      if (!hit) throw boardError(404, "wire not found: id=" + id);
      targets.push(hit);
    }
  } else if (
    input.x1 !== undefined ||
    input.y1 !== undefined ||
    input.x2 !== undefined ||
    input.y2 !== undefined
  ) {
    const a = sceneToFile({
      x: asFiniteNumber(input.x1, "x1"),
      y: asFiniteNumber(input.y1, "y1"),
    });
    const b = sceneToFile({
      x: asFiniteNumber(input.x2, "x2"),
      y: asFiniteNumber(input.y2, "y2"),
    });
    const hit = hits.find((h) => segmentMatches(h, a, b));
    if (!hit) {
      throw boardError(
        404,
        "wire not found at (" + input.x1 + "," + input.y1 + ")-(" + input.x2 + "," + input.y2 + ")"
      );
    }
    targets.push(hit);
  } else {
    throw boardError(400, "provide id / ids or x1,y1,x2,y2");
  }

  // 去重，按文件位置从后往前删，避免偏移
  const uniq = new Map<number, WireTextHit>();
  for (const t of targets) uniq.set(t.wireOpen, t);
  const ordered = [...uniq.values()].sort((a, b) => b.wireOpen - a.wireOpen);

  const deleted: SchWireSegmentView[] = [];
  // 同一 container 连续删多条时，若最终会空则整块删；先按 container 聚合
  const byContainer = new Map<number, WireTextHit[]>();
  for (const t of ordered) {
    const list = byContainer.get(t.containerOpen) || [];
    list.push(t);
    byContainer.set(t.containerOpen, list);
  }

  // 从后往前处理 container
  const containers = [...byContainer.entries()].sort((a, b) => b[0] - a[0]);
  for (const [, group] of containers) {
    const first = group[0];
    const deleteAll = group.length >= first.wireCount;
    if (deleteAll) {
      const rem = expandRemoveSpan(src, first.containerOpen, first.containerClose);
      for (const t of group) {
        deleted.push({
          id: t.id,
          net: t.net,
          start: fileToScene(t.fileStart),
          end: fileToScene(t.fileEnd),
          fileStart: t.fileStart,
          fileEnd: t.fileEnd,
        });
      }
      src = src.slice(0, rem.from) + src.slice(rem.to);
    } else {
      const wires = [...group].sort((a, b) => b.wireOpen - a.wireOpen);
      for (const t of wires) {
        const rem = expandRemoveSpan(src, t.wireOpen, t.wireClose);
        deleted.push({
          id: t.id,
          net: t.net,
          start: fileToScene(t.fileStart),
          end: fileToScene(t.fileEnd),
          fileStart: t.fileStart,
          fileEnd: t.fileEnd,
        });
        src = src.slice(0, rem.from) + src.slice(rem.to);
      }
    }
  }

  // 按删除顺序（用户传入顺序）再排一次返回
  deleted.reverse();
  fs.writeFileSync(abs, src, "utf8");
  return { schematic: schName, page: pageName, deleted };
}

export { fileToScene, sceneToFile };
