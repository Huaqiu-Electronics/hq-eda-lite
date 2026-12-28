import { readSchText, writeSchText } from "../session/schDocument";
/**
 * 纸面 part / 连接符号实例上的 (attrs (attr KEY VALUE …)) 列举与增删改。
 * API 坐标 mil、Y 向下；(at …) 落盘为文件 Y 向上。
 */
import fs from "fs";
import {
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
import {
  asFiniteNumber,
  fileToScene,
  findMatchingClose,
  findPageSpan,
  fmtNum,
  qAtom,
  resolveSymbolKind,
  sceneToFile,
  type SchPt,
  type SchSymbolKind,
} from "./hqschSymbolEdit";

export type SchInstAttrItem = {
  key: string;
  value: string;
  x: number;
  y: number;
  dt: number;
  tj: number;
  fid: number;
};

export type SchPartAttrsRow = {
  schematic: string;
  page: string;
  id: number;
  ref: string;
  pkg: string;
  attributes: SchInstAttrItem[];
};

export type SchSymbolAttrsRow = {
  schematic: string;
  page: string;
  id: number;
  kind: SchSymbolKind;
  symbol: string;
  net: string;
  attributes: SchInstAttrItem[];
};

type AttrFileRow = {
  key: string;
  value: string;
  atFile: SchPt;
  dt: number;
  tj: number;
  fid: number;
};

type LocatedPart = {
  schematic: string;
  page: string;
  id: number;
  ref: string;
  open: number;
  close: number;
};

type LocatedSymbol = {
  schematic: string;
  page: string;
  id: number;
  kind: SchSymbolKind;
  symbol: string;
  open: number;
  close: number;
};

type CommonLocate = {
  schematic?: string;
  sch?: string;
  page?: string;
  id?: unknown;
  ref?: unknown;
};

type AttrWriteInput = {
  key: unknown;
  value?: unknown;
  x?: unknown;
  y?: unknown;
  at?: unknown;
  dt?: unknown;
  tj?: unknown;
  fid?: unknown;
};

function unquoteAtom(s: string): string {
  if (s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return s;
}

function parseKey(v: unknown): string {
  const s = String(v ?? "").trim();
  if (!s) throw boardError(400, "missing key");
  return s;
}

/** part 实例 attr(at) 为相对元件的局部 mil；API 的 y 与列举一致，为 -局部 y（同 Value 列表 y=-30 对应局部 30）。 */
function parsePartAttrAt(input: AttrWriteInput, base?: AttrFileRow): SchPt {
  if (input.at !== undefined) {
    const a = input.at;
    if (Array.isArray(a) && a.length >= 2) {
      return {
        x: asFiniteNumber(a[0], "at[0]"),
        y: -asFiniteNumber(a[1], "at[1]"),
      };
    }
  }
  if (input.x !== undefined && input.y !== undefined) {
    return {
      x: asFiniteNumber(input.x, "x"),
      y: -asFiniteNumber(input.y, "y"),
    };
  }
  if (base) return { ...base.atFile };
  return { x: 0, y: 0 };
}

/** 连接符号 attr(at) 为页绝对坐标（mil，Y 向上落盘）。 */
function parseSymbolAttrAt(input: AttrWriteInput, base?: AttrFileRow): SchPt {
  if (input.at !== undefined) {
    const a = input.at;
    if (Array.isArray(a) && a.length >= 2) {
      return sceneToFile({
        x: asFiniteNumber(a[0], "at[0]"),
        y: asFiniteNumber(a[1], "at[1]"),
      });
    }
  }
  if (input.x !== undefined && input.y !== undefined) {
    return sceneToFile({
      x: asFiniteNumber(input.x, "x"),
      y: asFiniteNumber(input.y, "y"),
    });
  }
  if (base) return { ...base.atFile };
  return { x: 0, y: 0 };
}

function attrFromNode(a: SList): AttrFileRow | null {
  if (a.tag !== "attr") return null;
  const key = typeof a.kids[0] === "string" ? String(a.kids[0]) : "";
  if (!key) return null;
  const value = typeof a.kids[1] === "string" ? String(a.kids[1]) : "";
  const at0 = pointChild(a, "at") || { x: 0, y: 0 };
  return {
    key,
    value,
    atFile: at0,
    dt: numChild(a, "dt", key === "Part Reference" || key === "Value" || key === "Name" ? 1 : 0),
    tj: numChild(a, "tj", 2),
    fid: numChild(a, "fid", 0),
  };
}

function attrToApi(row: AttrFileRow): SchInstAttrItem {
  const at = fileToScene(row.atFile);
  return {
    key: row.key,
    value: row.value,
    x: at.x,
    y: at.y,
    dt: row.dt,
    tj: row.tj,
    fid: row.fid,
  };
}

function readAttrsFromInstText(instText: string): AttrFileRow[] {
  let expr: SExpr;
  try {
    expr = parseSexpr(instText);
  } catch {
    return [];
  }
  if (!isList(expr)) return [];
  const attrs = expr.kids.find((k) => isList(k) && k.tag === "attrs") as SList | undefined;
  if (!attrs) return [];
  const out: AttrFileRow[] = [];
  for (const k of attrs.kids) {
    if (!isList(k)) continue;
    const row = attrFromNode(k);
    if (row) out.push(row);
  }
  return out;
}

function formatAttrLine(pad3: string, row: AttrFileRow): string {
  const val = row.value !== "" ? " " + qAtom(row.value) : "";
  return (
    pad3 +
    "(attr " +
    qAtom(row.key) +
    val +
    " (at " +
    fmtNum(row.atFile.x) +
    " " +
    fmtNum(row.atFile.y) +
    " 1) (tj " +
    row.tj +
    ") (dt " +
    row.dt +
    ") (fid " +
    row.fid +
    ") (c 0 0 0 0))"
  );
}

function replaceAttrsInInst(instText: string, rows: AttrFileRow[]): string {
  const blockRe = /\n(\s+)\(attrs\b/;
  const m = blockRe.exec(instText);
  if (m && m.index != null) {
    const pad2 = m[1];
    const pad3 = pad2 + "  ";
    const attrsOpen = m.index + m[0].indexOf("(attrs");
    const attrsClose = findMatchingClose(instText, attrsOpen);
    const inner = rows.map((r) => formatAttrLine(pad3, r)).join("\n");
    const newBlock =
      "\n" + pad2 + "(attrs" + (inner ? "\n" + inner + "\n" + pad2 : " ") + ")";
    return instText.slice(0, attrsOpen) + newBlock + instText.slice(attrsClose + 1);
  }
  const insertBefore = instText.search(/\n(\s+)\((clib|portinst)\b/);
  const pad2 = insertBefore >= 0 ? (/\n(\s+)\(/.exec(instText.slice(insertBefore)) || [,"      "])[1] : "        ";
  const pad3 = pad2 + "  ";
  const inner = rows.map((r) => formatAttrLine(pad3, r)).join("\n");
  const newBlock = "\n" + pad2 + "(attrs\n" + inner + "\n" + pad2 + ")\n";
  if (insertBefore >= 0) {
    return instText.slice(0, insertBefore) + newBlock + instText.slice(insertBefore + 1);
  }
  const close = findMatchingClose(instText, 0);
  return instText.slice(0, close) + newBlock + instText.slice(close);
}

function syncPartScalars(instText: string, key: string, value: string): string {
  if (key !== "Part Reference" && key !== "Value") return instText;
  let text = instText;
  if (key === "Part Reference") {
    text = text.replace(
      /\(ref\s+("(?:\\.|[^"])*"|[^\s)]+)\)/,
      "(ref " + qAtom(value) + ")"
    );
    text = text.replace(
      /^\(part\s+("(?:\\.|[^"])*"|[^\s)]+)/,
      "(part " + qAtom(value)
    );
  }
  if (key === "Value") {
    text = text.replace(
      /\(value\s+("(?:\\.|[^"])*"|[^\s)]+)\)/,
      "(value " + qAtom(value) + ")"
    );
  }
  return text;
}

function scanPartSpans(
  src: string,
  pageOpen: number,
  pageClose: number
): { open: number; close: number; id: number; ref: string }[] {
  const hits: { open: number; close: number; id: number; ref: string }[] = [];
  const body = src.slice(pageOpen, pageClose + 1);
  let i = 0;
  while (i < body.length) {
    if (body[i] === '"') {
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
    if (body[i] === "(" && body.startsWith("(part", i)) {
      const after = body[i + 5];
      if (after === " " || after === "\t" || after === "\n" || after === "\r" || after === '"') {
        const open = pageOpen + i;
        const close = findMatchingClose(src, open);
        const text = src.slice(open, close + 1);
        const idM = /\(id\s+(-?\d+)\)/.exec(text);
        const refM = /\(ref\s+("(?:\\.|[^"])*"|[^\s)]+)\)/.exec(text);
        const headM = /^\(part\s+("(?:\\.|[^"])*"|[^\s)]+)/.exec(text);
        hits.push({
          open,
          close,
          id: idM ? Number(idM[1]) : 0,
          ref: refM ? unquoteAtom(refM[1]) : headM ? unquoteAtom(headM[1]) : "",
        });
        i = close - pageOpen + 1;
        continue;
      }
    }
    i++;
  }
  return hits;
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
}[] {
  const hits: {
    open: number;
    close: number;
    id: number;
    kind: SchSymbolKind;
    symbol: string;
  }[] = [];
  const body = src.slice(pageOpen, pageClose + 1);
  let i = 0;
  while (i < body.length) {
    if (body[i] === '"') {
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
      if (body[i] === "(" && body.startsWith(tag, i)) {
        const after = body[i + tag.length];
        if (after === " " || after === "\t" || after === "\n" || after === "\r") {
          const open = pageOpen + i;
          const close = findMatchingClose(src, open);
          const text = src.slice(open, close + 1);
          if (/\(id\s+-?\d+\)/.test(text) && /\(sym\s+/.test(text)) {
            const idM = /\(id\s+(-?\d+)\)/.exec(text);
            const symM = /\(sym\s+("(?:\\.|[^"])*"|[^\s)]+)\)/.exec(text);
            hits.push({
              open,
              close,
              id: idM ? Number(idM[1]) : 0,
              kind,
              symbol: symM ? unquoteAtom(symM[1]) : "",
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

function schWant(input: { schematic?: string; sch?: string }): string {
  return (
    (input.schematic !== undefined ? String(input.schematic) : "") ||
    (input.sch !== undefined ? String(input.sch) : "") ||
    ""
  ).trim();
}

function locatePart(
  src: string,
  root: SList,
  input: CommonLocate
): LocatedPart | null {
  const wantSch = schWant(input);
  const wantPage = input.page !== undefined ? String(input.page) : "";
  const id =
    input.id !== undefined && input.id !== null && String(input.id).trim() !== ""
      ? asFiniteNumber(input.id, "id")
      : null;
  const ref =
    input.ref !== undefined && input.ref !== null && String(input.ref).trim()
      ? String(input.ref).trim()
      : "";
  if (id == null && !ref) throw boardError(400, "provide id or ref");
  for (const sch of children(root, "schematic")) {
    const schematic = listName(sch) || "";
    if (wantSch && schematic !== wantSch) continue;
    for (const page of children(sch, "page")) {
      const pageName = listName(page) || "";
      if (wantPage && pageName !== wantPage) continue;
      const span = findPageSpan(src, pageName, schematic);
      for (const hit of scanPartSpans(src, span.open, span.close)) {
        if ((id != null && hit.id === id) || (ref && hit.ref === ref)) {
          return { schematic, page: pageName, id: hit.id, ref: hit.ref, open: hit.open, close: hit.close };
        }
      }
    }
  }
  return null;
}

function locateSymbol(
  src: string,
  root: SList,
  input: CommonLocate & { kind?: unknown }
): LocatedSymbol | null {
  const wantSch = schWant(input);
  const wantPage = input.page !== undefined ? String(input.page) : "";
  const id = asFiniteNumber(input.id, "id");
  const wantKind = input.kind ? resolveSymbolKind(input.kind) : null;
  for (const sch of children(root, "schematic")) {
    const schematic = listName(sch) || "";
    if (wantSch && schematic !== wantSch) continue;
    for (const page of children(sch, "page")) {
      const pageName = listName(page) || "";
      if (wantPage && pageName !== wantPage) continue;
      const span = findPageSpan(src, pageName, schematic);
      for (const hit of scanSymbolSpans(src, span.open, span.close)) {
        if (wantKind && hit.kind !== wantKind) continue;
        if (hit.id === id) {
          return {
            schematic,
            page: pageName,
            id: hit.id,
            kind: hit.kind,
            symbol: hit.symbol,
            open: hit.open,
            close: hit.close,
          };
        }
      }
    }
  }
  return null;
}

function readBoard(filePath: string): { abs: string; src: string; root: SList } {
  const abs = String(filePath || "").trim();
  if (!abs || !fs.existsSync(abs)) throw boardError(404, "board not found: " + abs);
  const src = readSchText(abs);
  const root = parseSexpr(src);
  if (!isList(root) || root.tag !== "hqsch") throw boardError(400, "invalid HQSch");
  return { abs, src, root };
}

function partMetaFromText(text: string): { ref: string; pkg: string } {
  const refM = /\(ref\s+("(?:\\.|[^"])*"|[^\s)]+)\)/.exec(text);
  const pkgM = /\(pkg\s+("(?:\\.|[^"])*"|[^\s)]+)\)/.exec(text);
  const headM = /^\(part\s+("(?:\\.|[^"])*"|[^\s)]+)/.exec(text);
  return {
    ref: refM ? unquoteAtom(refM[1]) : headM ? unquoteAtom(headM[1]) : "",
    pkg: pkgM ? unquoteAtom(pkgM[1]) : "",
  };
}

function netFromAttrs(rows: AttrFileRow[]): string {
  for (const r of rows) {
    if (r.key === "Name") return r.value;
  }
  return "";
}

export function listSchPartAttrs(
  filePath: string,
  opts?: CommonLocate & { key?: string }
): SchPartAttrsRow[] {
  const { src, root } = readBoard(filePath);
  const wantSch = schWant(opts || {});
  const wantPage = opts?.page !== undefined ? String(opts.page) : "";
  const wantKey = opts?.key?.trim() || "";
  const wantId =
    opts?.id !== undefined && String(opts.id).trim() !== ""
      ? asFiniteNumber(opts.id, "id")
      : null;
  const wantRef = opts?.ref !== undefined ? String(opts.ref).trim() : "";
  const out: SchPartAttrsRow[] = [];
  for (const sch of children(root, "schematic")) {
    const schematic = listName(sch) || "";
    if (wantSch && schematic !== wantSch) continue;
    for (const page of children(sch, "page")) {
      const pageName = listName(page) || "";
      if (wantPage && pageName !== wantPage) continue;
      const span = findPageSpan(src, pageName, schematic);
      for (const hit of scanPartSpans(src, span.open, span.close)) {
        if (wantId != null && hit.id !== wantId) continue;
        if (wantRef && hit.ref !== wantRef) continue;
        const text = src.slice(hit.open, hit.close + 1);
        const meta = partMetaFromText(text);
        let attrs = readAttrsFromInstText(text).map(attrToApi);
        if (wantKey) attrs = attrs.filter((a) => a.key === wantKey);
        out.push({
          schematic,
          page: pageName,
          id: hit.id,
          ref: meta.ref || hit.ref,
          pkg: meta.pkg,
          attributes: attrs,
        });
      }
    }
  }
  return out;
}

export function listSchSymbolAttrs(
  filePath: string,
  opts?: CommonLocate & { kind?: string; key?: string }
): SchSymbolAttrsRow[] {
  const { src, root } = readBoard(filePath);
  const wantSch = schWant(opts || {});
  const wantPage = opts?.page !== undefined ? String(opts.page) : "";
  const wantKind = opts?.kind ? resolveSymbolKind(opts.kind) : null;
  const wantKey = opts?.key?.trim() || "";
  const wantId =
    opts?.id !== undefined && String(opts.id).trim() !== ""
      ? asFiniteNumber(opts.id, "id")
      : null;
  const out: SchSymbolAttrsRow[] = [];
  for (const sch of children(root, "schematic")) {
    const schematic = listName(sch) || "";
    if (wantSch && schematic !== wantSch) continue;
    for (const page of children(sch, "page")) {
      const pageName = listName(page) || "";
      if (wantPage && pageName !== wantPage) continue;
      const span = findPageSpan(src, pageName, schematic);
      for (const hit of scanSymbolSpans(src, span.open, span.close)) {
        if (wantKind && hit.kind !== wantKind) continue;
        if (wantId != null && hit.id !== wantId) continue;
        const text = src.slice(hit.open, hit.close + 1);
        const fileAttrs = readAttrsFromInstText(text);
        let attrs = fileAttrs.map(attrToApi);
        if (wantKey) attrs = attrs.filter((a) => a.key === wantKey);
        out.push({
          schematic,
          page: pageName,
          id: hit.id,
          kind: hit.kind,
          symbol: hit.symbol,
          net: netFromAttrs(fileAttrs) || hit.symbol,
          attributes: attrs,
        });
      }
    }
  }
  return out;
}

function buildNewAttrFixed(
  input: AttrWriteInput,
  requireValue: boolean,
  parseAt: (input: AttrWriteInput, base?: AttrFileRow) => SchPt
): AttrFileRow {
  const key = parseKey(input.key);
  const value =
    input.value !== undefined && input.value !== null ? String(input.value) : "";
  if (requireValue && !value.trim()) throw boardError(400, "missing value");
  const dt =
    input.dt !== undefined ? asFiniteNumber(input.dt, "dt") : 1;
  return {
    key,
    value,
    atFile: parseAt(input),
    dt,
    tj: input.tj !== undefined ? asFiniteNumber(input.tj, "tj") : 2,
    fid: input.fid !== undefined ? asFiniteNumber(input.fid, "fid") : 0,
  };
}

function writePartAttrs(
  abs: string,
  src: string,
  root: SList,
  locate: CommonLocate,
  mutate: (rows: AttrFileRow[], instText: string) => AttrFileRow[]
): SchPartAttrsRow {
  const hit = locatePart(src, root, locate);
  if (!hit) throw boardError(404, "part not found");
  const text = src.slice(hit.open, hit.close + 1);
  const rows = readAttrsFromInstText(text);
  const nextRows = mutate(rows, text);
  let nextText = replaceAttrsInInst(text, nextRows);
  for (const r of nextRows) {
    nextText = syncPartScalars(nextText, r.key, r.value);
  }
  src = src.slice(0, hit.open) + nextText + src.slice(hit.close + 1);
  writeSchText(abs, src);
  const listed = listSchPartAttrs(abs, {
    schematic: hit.schematic,
    page: hit.page,
    id: hit.id,
  });
  const row = listed[0];
  if (!row) throw boardError(500, "part attrs update failed");
  return row;
}

export function addSchPartAttr(
  filePath: string,
  input: CommonLocate & AttrWriteInput
): SchPartAttrsRow {
  const { abs, src, root } = readBoard(filePath);
  const add = buildNewAttrFixed(input, true, parsePartAttrAt);
  return writePartAttrs(abs, src, root, input, (rows) => {
    if (rows.some((r) => r.key === add.key)) {
      throw boardError(409, "attribute already exists: " + add.key);
    }
    return [...rows, add];
  });
}

export function updateSchPartAttr(
  filePath: string,
  input: CommonLocate & AttrWriteInput
): SchPartAttrsRow {
  const { abs, src, root } = readBoard(filePath);
  const key = parseKey(input.key);
  return writePartAttrs(abs, src, root, input, (rows) => {
    const idx = rows.findIndex((r) => r.key === key);
    if (idx < 0) throw boardError(404, "attribute not found: " + key);
    const base = rows[idx];
    const value =
      input.value !== undefined && input.value !== null
        ? String(input.value)
        : base.value;
    const next: AttrFileRow = {
      key,
      value,
      atFile: parsePartAttrAt(input, base),
      dt: input.dt !== undefined ? asFiniteNumber(input.dt, "dt") : base.dt,
      tj: input.tj !== undefined ? asFiniteNumber(input.tj, "tj") : base.tj,
      fid: input.fid !== undefined ? asFiniteNumber(input.fid, "fid") : base.fid,
    };
    const copy = rows.slice();
    copy[idx] = next;
    return copy;
  });
}

export function deleteSchPartAttr(
  filePath: string,
  input: CommonLocate & { key?: unknown; keys?: unknown }
): { deleted: SchInstAttrItem[]; part: SchPartAttrsRow } {
  const { abs, src, root } = readBoard(filePath);
  const keys: string[] = [];
  if (input.key !== undefined) keys.push(parseKey(input.key));
  if (Array.isArray(input.keys)) {
    for (let i = 0; i < input.keys.length; i++) {
      keys.push(parseKey(input.keys[i]));
    }
  }
  if (!keys.length) throw boardError(400, "provide key or keys");
  const deleted: SchInstAttrItem[] = [];
  const part = writePartAttrs(abs, src, root, input, (rows) => {
    const remain: AttrFileRow[] = [];
    for (const r of rows) {
      if (keys.includes(r.key)) deleted.push(attrToApi(r));
      else remain.push(r);
    }
    if (!deleted.length) throw boardError(404, "attribute not found");
    return remain;
  });
  return { deleted, part };
}

function writeSymbolAttrs(
  abs: string,
  src: string,
  root: SList,
  locate: CommonLocate & { kind?: unknown },
  mutate: (rows: AttrFileRow[]) => AttrFileRow[]
): SchSymbolAttrsRow {
  if (locate.id === undefined || String(locate.id).trim() === "") {
    throw boardError(400, "symbol attrs require id");
  }
  const hit = locateSymbol(src, root, locate);
  if (!hit) throw boardError(404, "symbol not found: id=" + locate.id);
  const text = src.slice(hit.open, hit.close + 1);
  const rows = readAttrsFromInstText(text);
  const nextRows = mutate(rows);
  const nextText = replaceAttrsInInst(text, nextRows);
  src = src.slice(0, hit.open) + nextText + src.slice(hit.close + 1);
  writeSchText(abs, src);
  const listed = listSchSymbolAttrs(abs, {
    schematic: hit.schematic,
    page: hit.page,
    id: hit.id,
  });
  const row = listed[0];
  if (!row) throw boardError(500, "symbol attrs update failed");
  return row;
}

export function addSchSymbolAttr(
  filePath: string,
  input: CommonLocate & AttrWriteInput & { kind?: unknown }
): SchSymbolAttrsRow {
  const { abs, src, root } = readBoard(filePath);
  const add = buildNewAttrFixed(input, true, parseSymbolAttrAt);
  return writeSymbolAttrs(abs, src, root, input, (rows) => {
    if (rows.some((r) => r.key === add.key)) {
      throw boardError(409, "attribute already exists: " + add.key);
    }
    return [...rows, add];
  });
}

export function updateSchSymbolAttr(
  filePath: string,
  input: CommonLocate & AttrWriteInput & { kind?: unknown }
): SchSymbolAttrsRow {
  const { abs, src, root } = readBoard(filePath);
  const key = parseKey(input.key);
  return writeSymbolAttrs(abs, src, root, input, (rows) => {
    const idx = rows.findIndex((r) => r.key === key);
    if (idx < 0) throw boardError(404, "attribute not found: " + key);
    const base = rows[idx];
    const value =
      input.value !== undefined && input.value !== null
        ? String(input.value)
        : base.value;
    const next: AttrFileRow = {
      key,
      value,
      atFile: parseSymbolAttrAt(input, base),
      dt: input.dt !== undefined ? asFiniteNumber(input.dt, "dt") : base.dt,
      tj: input.tj !== undefined ? asFiniteNumber(input.tj, "tj") : base.tj,
      fid: input.fid !== undefined ? asFiniteNumber(input.fid, "fid") : base.fid,
    };
    const copy = rows.slice();
    copy[idx] = next;
    return copy;
  });
}

export function deleteSchSymbolAttr(
  filePath: string,
  input: CommonLocate & { kind?: unknown; key?: unknown; keys?: unknown }
): { deleted: SchInstAttrItem[]; symbol: SchSymbolAttrsRow } {
  const { abs, src, root } = readBoard(filePath);
  const keys: string[] = [];
  if (input.key !== undefined) keys.push(parseKey(input.key));
  if (Array.isArray(input.keys)) {
    for (let i = 0; i < input.keys.length; i++) {
      keys.push(parseKey(input.keys[i]));
    }
  }
  if (!keys.length) throw boardError(400, "provide key or keys");
  const deleted: SchInstAttrItem[] = [];
  const symbol = writeSymbolAttrs(abs, src, root, input, (rows) => {
    const remain: AttrFileRow[] = [];
    for (const r of rows) {
      if (keys.includes(r.key)) deleted.push(attrToApi(r));
      else remain.push(r);
    }
    if (!deleted.length) throw boardError(404, "attribute not found");
    if (remain.length === 0) {
      throw boardError(400, "cannot remove all symbol attributes");
    }
    return remain;
  });
  return { deleted, symbol };
}