import { readSchText, writeSchText } from "../session/schDocument";
/**
 * HQSch 页面新建 / 改名 / 删除（version-4 sexpr 就地编辑）。
 * 对齐 yuanlitu onNewPage / DeletePage。
 */
import fs from "fs";
import {
  children,
  isList,
  listName,
  parseSexpr,
  type SExpr,
  type SList,
} from "./sexpr";
import { boardError } from "../board/boardEdit";
import {
  buildEmptyPageBlock,
  normalizeSchName,
  resolvePaper,
} from "./createHqsch";

export type AddSchPageInput = {
  schematic?: string;
  sch?: string;
  /** 新页名；省略则自动 PAGE2、PAGE3… */
  page?: string;
  name?: string;
  /** A–E / A4–A0，默认 B */
  paper?: string;
};

export type AddSchPageResult = {
  schematic: string;
  page: string;
  paper: string;
  pages: string[];
};

export type RenameSchPageInput = {
  schematic?: string;
  sch?: string;
  /** 原页名 */
  page?: string;
  from?: string;
  old?: string;
  /** 新页名 */
  name?: string;
  to?: string;
  new?: string;
};

export type RenameSchPageResult = {
  schematic: string;
  from: string;
  to: string;
  pages: string[];
};

export type DeleteSchPageInput = {
  schematic?: string;
  sch?: string;
  /** 要删除的页名 */
  page?: string;
  name?: string;
};

export type DeleteSchPageResult = {
  schematic: string;
  page: string;
  pages: string[];
};

export type SchPageListItem = {
  schematic: string;
  page: string;
};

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

function findSchematicSpan(
  src: string,
  schematicName: string
): { open: number; close: number } {
  const patterns = [
    new RegExp("\\(schematic\\s+" + escapeRegExp(schematicName) + "(?=\\s|\\))"),
    new RegExp('\\(schematic\\s+"' + escapeRegExp(schematicName) + '"(?=\\s|\\))'),
  ];
  let schOpen = -1;
  for (const re of patterns) {
    const m = re.exec(src);
    if (m) {
      schOpen = m.index;
      break;
    }
  }
  if (schOpen < 0) {
    throw boardError(404, "schematic text span not found: " + schematicName);
  }
  return { open: schOpen, close: findMatchingClose(src, schOpen) };
}

function findPageSpan(
  src: string,
  pageName: string,
  schematicName: string
): { open: number; close: number } {
  const sch = findSchematicSpan(src, schematicName);
  const region = src.slice(sch.open, sch.close + 1);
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
  const open = sch.open + rel;
  return { open, close: findMatchingClose(src, open) };
}

function qAtom(s: string): string {
  if (s === "") return '""';
  if (/^[A-Za-z0-9_+\-./]+$/.test(s)) return s;
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

function validatePageName(name: string): string {
  const n = normalizeSchName(name, "");
  if (!n) throw boardError(400, "page name cannot be empty");
  if (!/^[A-Za-z][\w.\-+]*$/.test(n)) {
    throw boardError(400, "invalid page name: " + name);
  }
  return n;
}

function resolveSchematicName(root: SList, want?: string): string {
  const schematics = children(root, "schematic");
  if (!schematics.length) throw boardError(400, "no schematic in HQSch");
  const w = String(want || "").trim();
  if (!w) return listName(schematics[0]) || "SCHEMATIC1";
  const hit = schematics.find((s) => listName(s) === w);
  if (!hit) throw boardError(404, "schematic not found: " + w);
  return listName(hit) || w;
}

function pagesInSchematic(root: SList, schematic: string): string[] {
  const sch = children(root, "schematic").find((s) => listName(s) === schematic);
  if (!sch) return [];
  return children(sch, "page")
    .map((p) => listName(p) || "")
    .filter(Boolean);
}

function nextAutoPageName(existing: string[]): string {
  let n = 1;
  const set = new Set(existing);
  while (set.has("PAGE" + n)) n++;
  return "PAGE" + n;
}

function bumpPageNum(src: string, delta: number): string {
  const re = /\(pagenum\s+(\d+)\)/;
  const m = re.exec(src);
  if (!m || m.index == null) return src;
  const cur = Number(m[1]);
  if (!Number.isFinite(cur)) return src;
  const next = Math.max(0, cur + delta);
  return src.slice(0, m.index) + "(pagenum " + next + ")" + src.slice(m.index + m[0].length);
}

function loadRoot(abs: string): { src: string; root: SList } {
  if (!abs) throw boardError(400, "missing HQSch path");
  if (!fs.existsSync(abs)) throw boardError(404, "board not found: " + abs);
  const src = readSchText(abs);
  let root: SExpr;
  try {
    root = parseSexpr(src);
  } catch (e) {
    throw boardError(400, "invalid HQSch sexpr: " + (e instanceof Error ? e.message : String(e)));
  }
  if (!isList(root) || root.tag !== "hqsch") {
    throw boardError(400, "root must be (hqsch …)");
  }
  return { src, root };
}

/** 列举所有 schematic/page。 */
export function listSchPages(filePath: string): SchPageListItem[] {
  const { root } = loadRoot(String(filePath || "").trim());
  const out: SchPageListItem[] = [];
  for (const sch of children(root, "schematic")) {
    const schematic = listName(sch) || "";
    for (const page of children(sch, "page")) {
      const name = listName(page) || "";
      if (schematic && name) out.push({ schematic, page: name });
    }
  }
  return out;
}

/** 在指定 schematic 下新建空白页。 */
export function addSchPage(filePath: string, input: AddSchPageInput = {}): AddSchPageResult {
  const abs = String(filePath || "").trim();
  const { src, root } = loadRoot(abs);
  const schWant =
    input.schematic !== undefined && input.schematic !== null
      ? String(input.schematic)
      : input.sch !== undefined && input.sch !== null
        ? String(input.sch)
        : undefined;
  const schematic = resolveSchematicName(root, schWant);
  const existing = pagesInSchematic(root, schematic);
  const rawName =
    input.page !== undefined && input.page !== null && String(input.page).trim()
      ? String(input.page)
      : input.name !== undefined && input.name !== null && String(input.name).trim()
        ? String(input.name)
        : nextAutoPageName(existing);
  const page = validatePageName(rawName);
  if (existing.includes(page)) {
    throw boardError(409, "page already exists: " + page + " in " + schematic);
  }
  const paper = resolvePaper(input.paper);
  const span = findSchematicSpan(src, schematic);
  // 插在 schematic 闭合 `)` 前
  const insertAt = span.close;
  const before = src.slice(0, insertAt);
  const after = src.slice(insertAt);
  const needNl = !before.endsWith("\n");
  const block = buildEmptyPageBlock(page, { paper: paper.paper, indent: "    " });
  let next = before + (needNl ? "\n" : "") + block + after;
  next = bumpPageNum(next, 1);
  writeSchText(abs, next);
  return {
    schematic,
    page,
    paper: paper.paper,
    pages: [...existing, page],
  };
}

/** 重命名指定 schematic 下的页面。 */
export function renameSchPage(
  filePath: string,
  input: RenameSchPageInput
): RenameSchPageResult {
  const abs = String(filePath || "").trim();
  const { src, root } = loadRoot(abs);
  const schWant =
    input.schematic !== undefined && input.schematic !== null
      ? String(input.schematic)
      : input.sch !== undefined && input.sch !== null
        ? String(input.sch)
        : undefined;
  const schematic = resolveSchematicName(root, schWant);
  const fromRaw =
    (input.page != null && String(input.page).trim()) ||
    (input.from != null && String(input.from).trim()) ||
    (input.old != null && String(input.old).trim()) ||
    "";
  const toRaw =
    (input.name != null && String(input.name).trim()) ||
    (input.to != null && String(input.to).trim()) ||
    (input.new != null && String(input.new).trim()) ||
    "";
  if (!fromRaw) throw boardError(400, "missing page / from");
  if (!toRaw) throw boardError(400, "missing name / to");
  const from = validatePageName(fromRaw);
  const to = validatePageName(toRaw);
  if (from === to) {
    return {
      schematic,
      from,
      to,
      pages: pagesInSchematic(root, schematic),
    };
  }
  const existing = pagesInSchematic(root, schematic);
  if (!existing.includes(from)) {
    throw boardError(404, "page not found: " + from + " in " + schematic);
  }
  if (existing.includes(to)) {
    throw boardError(409, "page already exists: " + to + " in " + schematic);
  }
  const span = findPageSpan(src, from, schematic);
  // 只改开头 `(page NAME` / `(page "NAME"`，不碰页内其它内容
  const head = src.slice(span.open, Math.min(span.open + 160, span.close + 1));
  const exact = new RegExp(
    "^\\(page\\s+(?:" + escapeRegExp(from) + '|"' + escapeRegExp(from) + '")'
  );
  const hm = exact.exec(head);
  if (!hm) throw boardError(500, "page header name mismatch");
  const rebuilt =
    src.slice(0, span.open) +
    "(page " +
    qAtom(to) +
    src.slice(span.open + hm[0].length);
  writeSchText(abs, rebuilt);
  return {
    schematic,
    from,
    to,
    pages: existing.map((p) => (p === from ? to : p)),
  };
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

/**
 * 删除指定 schematic 下的页面。不允许删掉该 schematic 的最后一页。
 * 对齐 yuanlitu `VxDesign::DeletePage`（编辑后由 HTTP 层 SSE 推送）。
 */
export function deleteSchPage(
  filePath: string,
  input: DeleteSchPageInput
): DeleteSchPageResult {
  const abs = String(filePath || "").trim();
  const { src, root } = loadRoot(abs);
  const schWant =
    input.schematic !== undefined && input.schematic !== null
      ? String(input.schematic)
      : input.sch !== undefined && input.sch !== null
        ? String(input.sch)
        : undefined;
  const schematic = resolveSchematicName(root, schWant);
  const pageRaw =
    (input.page != null && String(input.page).trim()) ||
    (input.name != null && String(input.name).trim()) ||
    "";
  if (!pageRaw) throw boardError(400, "missing page / name");
  const page = validatePageName(pageRaw);
  const existing = pagesInSchematic(root, schematic);
  if (!existing.includes(page)) {
    throw boardError(404, "page not found: " + page + " in " + schematic);
  }
  if (existing.length <= 1) {
    throw boardError(409, "cannot delete the last page in " + schematic);
  }
  const span = findPageSpan(src, page, schematic);
  const rem = expandRemoveSpan(src, span.open, span.close);
  let next = src.slice(0, rem.from) + src.slice(rem.to);
  next = bumpPageNum(next, -1);
  writeSchText(abs, next);
  return {
    schematic,
    page,
    pages: existing.filter((p) => p !== page),
  };
}
