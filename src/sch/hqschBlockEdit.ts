/**
 * HQSch 新建 / 删除 / 列举层次块（页面上的 drawn）。
 * API 坐标：mil，Y 向下，(x,y) 为方框左上角；落盘 Y 向上，(min) 为左上、(max) 为右下。
 * cview 不存在时写出空白原理图 PAGE1，项目树和页下拉随 scene.reload 多一页；
 * 删掉最后一块且该原理图没有图元时，把这张原理图删掉。
 */
import fs from "fs";
import {
  atomChild,
  children,
  isList,
  listName,
  numChild,
  parseSexpr,
  pointChild,
  type SList,
} from "./sexpr";
import { boardError } from "../board/boardEdit";
import { buildEmptyPageBlock } from "./createHqsch";
import {
  asBool,
  asFiniteNumber,
  expandRemoveSpan,
  fileToScene,
  findMatchingClose,
  findPageSpan,
  fmtNum,
  qAtom,
  resolvePage,
  sceneToFile,
  snapCoord,
  walkIds,
} from "./hqschSymbolEdit";

const DEFAULT_GRID_MIL = 10;
const DEFAULT_W = 200;
const DEFAULT_H = 200;

export type SchBlockPin = {
  id: number;
  name: string;
  type: number;
  x: number;
  y: number;
};

export type SchBlockItem = {
  schematic: string;
  page: string;
  id: number;
  guid: number;
  ref: string;
  value: string;
  cview: string;
  x: number;
  y: number;
  w: number;
  h: number;
  pins: SchBlockPin[];
};

export type PlaceSchBlockInput = {
  schematic?: string;
  sch?: string;
  page?: string;
  /** 块引用（ref）。亦接受 name。 */
  ref?: unknown;
  name?: unknown;
  /** 指向的原理图（cview）。亦接受 cview / schematicName。 */
  cview?: unknown;
  schematicName?: unknown;
  value?: unknown;
  x?: unknown;
  y?: unknown;
  w?: unknown;
  width?: unknown;
  h?: unknown;
  height?: unknown;
  pins?: unknown;
  snap_to_grid?: unknown;
  snapToGrid?: unknown;
  grid?: unknown;
};

export type PlaceSchBlockResult = SchBlockItem & {
  /** cview 原先不在文件里，本次写出了空白原理图和 PAGE1。 */
  schematicCreated: boolean;
  /** 新原理图的页名；未新建时为空。 */
  childPage: string;
};

export type DeleteSchBlockInput = {
  schematic?: string;
  sch?: string;
  page?: string;
  id?: unknown;
  ref?: unknown;
  name?: unknown;
  cview?: unknown;
};

export type DeleteSchBlockResult = {
  schematic: string;
  page: string;
  deleted: { id: number; ref: string; cview: string }[];
  /** 已无块引用、且页面为空时删掉的原理图。有内容的原理图保留。 */
  removedSchematics: string[];
};

export type MoveSchBlockInput = {
  schematic?: string;
  sch?: string;
  page?: string;
  id?: unknown;
  ref?: unknown;
  name?: unknown;
  cview?: unknown;
  /** 绝对左上角 mil，Y 向下。给出时忽略 dx/dy。 */
  x?: unknown;
  y?: unknown;
  /** 相对位移 mil，Y 向下。 */
  dx?: unknown;
  dy?: unknown;
  snap_to_grid?: unknown;
  snapToGrid?: unknown;
  grid?: unknown;
};

export type MoveSchBlockResult = {
  schematic: string;
  page: string;
  blocks: {
    id: number;
    ref: string;
    cview: string;
    x: number;
    y: number;
    previousX: number;
    previousY: number;
    w: number;
    h: number;
  }[];
};

type PinSpec = {
  name: string;
  type: number;
  side: "left" | "right" | "top" | "bottom" | "";
  x: number | null;
  y: number | null;
};

function textOf(v: unknown): string {
  if (v == null) return "";
  return String(v).trim();
}

function detectIndent(src: string, insertAt: number): string {
  let i = insertAt;
  while (i > 0 && src[i - 1] !== "\n") i--;
  let j = i;
  while (j < src.length && (src[j] === " " || src[j] === "\t")) j++;
  const cur = src.slice(i, j);
  return cur.length > 0 ? cur : "      ";
}

function pinSide(raw: unknown): PinSpec["side"] {
  const s = textOf(raw).toLowerCase();
  if (!s) return "";
  if (s === "left" || s === "l") return "left";
  if (s === "right" || s === "r") return "right";
  if (s === "top" || s === "up" || s === "t") return "top";
  if (s === "bottom" || s === "down" || s === "b") return "bottom";
  throw boardError(400, "pin side must be left|right|top|bottom");
}

function parsePins(raw: unknown): PinSpec[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw boardError(400, "pins must be an array");
  return raw.map((item, i) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw boardError(400, "pins[" + i + "] must be an object");
    }
    const o = item as Record<string, unknown>;
    const name = textOf(o.name ?? o.nm);
    if (!name) throw boardError(400, "pins[" + i + "].name is required");
    const type =
      o.type === undefined || o.type === null || textOf(o.type) === ""
        ? 1
        : Math.trunc(asFiniteNumber(o.type, "pins[" + i + "].type"));
    const hasX = o.x !== undefined && o.x !== null && textOf(o.x) !== "";
    const hasY = o.y !== undefined && o.y !== null && textOf(o.y) !== "";
    return {
      name,
      type,
      side: pinSide(o.side),
      x: hasX ? asFiniteNumber(o.x, "pins[" + i + "].x") : null,
      y: hasY ? asFiniteNumber(o.y, "pins[" + i + "].y") : null,
    };
  });
}

function blockBox(drawn: SList): { x: number; y: number; w: number; h: number } | null {
  const min = pointChild(drawn, "min");
  const max = pointChild(drawn, "max");
  if (!min || !max) return null;
  const left = Math.min(min.x, max.x);
  const right = Math.max(min.x, max.x);
  const top = Math.max(min.y, max.y);
  const bottom = Math.min(min.y, max.y);
  const origin = fileToScene({ x: left, y: top });
  return { x: origin.x, y: origin.y, w: right - left, h: top - bottom };
}

function blockPins(drawn: SList): SchBlockPin[] {
  const out: SchBlockPin[] = [];
  for (const pi of children(drawn, "portinst").concat(children(drawn, "portinstbus"))) {
    const hot = pointChild(pi, "hot") || pointChild(pi, "start");
    if (!hot) continue;
    const scene = fileToScene(hot);
    out.push({
      id: numChild(pi, "id", 0),
      name: atomChild(pi, "nm") || "",
      type: numChild(pi, "type", 0),
      x: scene.x,
      y: scene.y,
    });
  }
  return out;
}

function toItem(schematic: string, page: string, drawn: SList): SchBlockItem | null {
  const box = blockBox(drawn);
  if (!box) return null;
  return {
    schematic,
    page,
    id: numChild(drawn, "id", 0),
    guid: numChild(drawn, "guid", 0),
    ref: atomChild(drawn, "ref") || atomChild(drawn, "nm") || "",
    value: atomChild(drawn, "value") || "",
    cview: atomChild(drawn, "cview") || "",
    ...box,
    pins: blockPins(drawn),
  };
}

/** 列举纸面层次块。坐标 mil，Y 向下。 */
export function listSchBlocks(
  filePath: string,
  opts?: { schematic?: string; page?: string; ref?: string; cview?: string }
): SchBlockItem[] {
  const abs = String(filePath || "").trim();
  const src = fs.readFileSync(abs, "utf8");
  const root = parseSexpr(src);
  if (!isList(root) || root.tag !== "hqsch") return [];
  const wantSch = opts?.schematic?.trim() || "";
  const wantPage = opts?.page?.trim() || "";
  const wantRef = opts?.ref?.trim() || "";
  const wantView = opts?.cview?.trim() || "";
  const out: SchBlockItem[] = [];
  for (const sch of children(root, "schematic")) {
    const schematic = listName(sch) || "";
    if (wantSch && schematic !== wantSch) continue;
    for (const page of children(sch, "page")) {
      const pageName = listName(page) || "";
      if (wantPage && pageName !== wantPage) continue;
      for (const drawn of children(page, "drawn")) {
        const item = toItem(schematic, pageName, drawn);
        if (!item) continue;
        if (wantRef && item.ref !== wantRef) continue;
        if (wantView && item.cview !== wantView) continue;
        out.push(item);
      }
    }
  }
  return out;
}

function layoutPin(
  spec: PinSpec,
  left: number,
  right: number,
  top: number,
  bottom: number,
  slot: { left: number; right: number; top: number; bottom: number },
  grid: number,
  snap: boolean
): { x: number; y: number } {
  if (spec.x != null && spec.y != null) {
    const file = sceneToFile({
      x: snapCoord(spec.x, grid, snap),
      y: snapCoord(spec.y, grid, snap),
    });
    return file;
  }
  const side = spec.side || "left";
  const step = grid > 0 ? grid * 2 : 20;
  if (side === "right") {
    const y = top - step - slot.right * step;
    slot.right++;
    return { x: right, y };
  }
  if (side === "top") {
    const x = left + step + slot.top * step;
    slot.top++;
    return { x, y: top };
  }
  if (side === "bottom") {
    const x = left + step + slot.bottom * step;
    slot.bottom++;
    return { x, y: bottom };
  }
  const y = top - step - slot.left * step;
  slot.left++;
  return { x: left, y };
}

function formatBlock(indent: string, block: SchBlockItem, file: {
  left: number;
  right: number;
  top: number;
  bottom: number;
  refId: number;
  valId: number;
  pinFile: { x: number; y: number }[];
}): string {
  const pad = indent;
  const p2 = indent + "  ";
  const p3 = indent + "    ";
  const lines: string[] = [];
  lines.push(pad + "(drawn");
  lines.push(p2 + "(c 0.082353 0.403922 0.701961 1)");
  lines.push(
    p2 +
      "(id " +
      block.id +
      ") (guid " +
      block.guid +
      ') (dev "") (lib "")'
  );
  lines.push(p2 + "(at " + fmtNum(file.left) + " " + fmtNum(file.top) + " 1)");
  lines.push(p2 + "(mirror 0) (nm " + qAtom(block.ref) + ") (rot 0)");
  lines.push(p2 + "(min " + fmtNum(file.left) + " " + fmtNum(file.top) + " 1)");
  lines.push(p2 + "(max " + fmtNum(file.right) + " " + fmtNum(file.bottom) + " 1)");
  lines.push(p2 + "(attrs");
  lines.push(
    p3 +
      "(attr Reference " +
      qAtom(block.ref) +
      " (id " +
      file.refId +
      ") (at " +
      fmtNum(file.left) +
      " " +
      fmtNum(file.top + 11) +
      " 1) (dt 1) (fid 13) (c 0.058824 0.152941 0.568627 1))"
  );
  lines.push(
    p3 +
      "(attr Value " +
      qAtom(block.value) +
      " (id " +
      file.valId +
      ") (at " +
      fmtNum(file.left) +
      " " +
      fmtNum(file.bottom) +
      " 1) (dt 1) (fid 13) (c 0.058824 0.152941 0.568627 1))"
  );
  lines.push(p2 + ")");
  lines.push(
    p2 +
      '(clib "") (cview ' +
      qAtom(block.cview) +
      ") (cvtype 1) (prim 2)"
  );
  lines.push(
    p2 +
      "(value " +
      qAtom(block.value) +
      ") (ref " +
      qAtom(block.ref) +
      ") (nmchg 0) (al 1)"
  );
  block.pins.forEach((pin, i) => {
    const hot = file.pinFile[i];
    lines.push(p2 + "(portinst");
    lines.push(p3 + "(placed 1) (id " + pin.id + ") (guid 0) (pos 0)");
    lines.push(p3 + "(hot " + fmtNum(hot.x) + " " + fmtNum(hot.y) + " 1)");
    lines.push(p3 + "(nm " + qAtom(pin.name) + ")");
    lines.push(p3 + "(start " + fmtNum(hot.x) + " " + fmtNum(hot.y) + " 1)");
    lines.push(p3 + "(type " + pin.type + ") (shape 0)");
    lines.push(p2 + ")");
  });
  lines.push(pad + ")");
  return "\n" + lines.join("\n");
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

function findSchematicSpan(src: string, name: string): { open: number; close: number } | null {
  const patterns = [
    new RegExp("\\(schematic\\s+" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?=\\s|\\))"),
    new RegExp('\\(schematic\\s+"' + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + '"(?=\\s|\\))'),
  ];
  for (const re of patterns) {
    const m = re.exec(src);
    if (m && m.index != null) {
      return { open: m.index, close: findMatchingClose(src, m.index) };
    }
  }
  return null;
}

/** cview 还没有对应原理图时，补一张空白 PAGE1，项目树和页下拉才会多出这一页。 */
function ensureChildSchematic(src: string, name: string): { src: string; created: boolean } {
  const root = parseSexpr(src);
  if (!isList(root)) return { src, created: false };
  if (children(root, "schematic").some((s) => listName(s) === name)) {
    return { src, created: false };
  }
  const rootOpen = src.indexOf("(hqsch");
  if (rootOpen < 0) throw boardError(400, "root must be (hqsch …)");
  const rootClose = findMatchingClose(src, rootOpen);
  const page = buildEmptyPageBlock("PAGE1", { indent: "    " });
  const block = "  (schematic " + qAtom(name) + " (maxid 0)\n" + page + "  )\n";
  const before = src.slice(0, rootClose);
  const needNl = !before.endsWith("\n");
  const next = bumpPageNum(before + (needNl ? "\n" : "") + block + src.slice(rootClose), 1);
  return { src: next, created: true };
}

function countBlockRefs(root: SList, cview: string): number {
  let n = 0;
  for (const sch of children(root, "schematic")) {
    for (const page of children(sch, "page")) {
      for (const drawn of children(page, "drawn")) {
        if ((atomChild(drawn, "cview") || "") === cview) n++;
      }
    }
  }
  return n;
}

function pageHasContent(page: SList): boolean {
  if (children(page, "drawn").length) return true;
  if (children(page, "part").length) return true;
  if (children(page, "global").length) return true;
  if (children(page, "offpage").length) return true;
  if (children(page, "port").length) return true;
  if (children(page, "titleblk").length) return true;
  for (const net of children(page, "net")) {
    if (children(net, "wire").length || children(net, "bus").length) return true;
  }
  return false;
}

/** 没有任何块再指向、且各页没有图元时，删掉这张原理图。 */
function dropUnreferencedEmptySchematic(src: string, cview: string, rootName: string): { src: string; removed: boolean } {
  if (!cview || cview === rootName) return { src, removed: false };
  const root = parseSexpr(src);
  if (!isList(root)) return { src, removed: false };
  if (countBlockRefs(root, cview) > 0) return { src, removed: false };
  const sch = children(root, "schematic").find((s) => listName(s) === cview);
  if (!sch) return { src, removed: false };
  const pages = children(sch, "page");
  if (pages.some(pageHasContent)) return { src, removed: false };
  const span = findSchematicSpan(src, cview);
  if (!span) return { src, removed: false };
  const rem = expandRemoveSpan(src, span.open, span.close);
  const next = bumpPageNum(src.slice(0, rem.from) + src.slice(rem.to), -Math.max(1, pages.length));
  return { src: next, removed: true };
}

/** 在页面上新建层次块。cview 不存在时同时写出空白原理图 PAGE1。 */
export function placeSchBlock(filePath: string, input: PlaceSchBlockInput): PlaceSchBlockResult {
  const abs = String(filePath || "").trim();
  if (!abs) throw boardError(400, "missing HQSch path");
  if (!fs.existsSync(abs)) throw boardError(404, "board not found: " + abs);

  const src0 = fs.readFileSync(abs, "utf8");
  const root = parseSexpr(src0);
  if (!isList(root)) throw boardError(400, "invalid HQSch root");

  const schWant = textOf(input.schematic) || textOf(input.sch);
  const pageWant = textOf(input.page);
  const resolved = resolvePage(root, pageWant || undefined, schWant || undefined);

  const ref = textOf(input.ref) || textOf(input.name);
  if (!ref) throw boardError(400, "missing ref / name");
  const cview = textOf(input.cview) || textOf(input.schematicName);
  if (!cview) throw boardError(400, "missing cview / schematicName");
  if (cview === resolved.schematic) {
    throw boardError(400, "block schematic cannot be the current sheet");
  }
  const value = textOf(input.value) || cview;

  for (const drawn of children(resolved.page, "drawn")) {
    const existing = atomChild(drawn, "ref") || atomChild(drawn, "nm") || "";
    if (existing === ref) throw boardError(409, "block ref already exists: " + ref);
  }

  const snap = asBool(
    input.snap_to_grid !== undefined ? input.snap_to_grid : input.snapToGrid,
    true
  );
  const grid =
    input.grid !== undefined && input.grid !== null && textOf(input.grid) !== ""
      ? asFiniteNumber(input.grid, "grid")
      : DEFAULT_GRID_MIL;
  const x = snapCoord(asFiniteNumber(input.x, "x"), grid, snap);
  const y = snapCoord(asFiniteNumber(input.y, "y"), grid, snap);
  const wRaw = input.w !== undefined ? input.w : input.width;
  const hRaw = input.h !== undefined ? input.h : input.height;
  const w = snapCoord(
    wRaw === undefined || wRaw === null || textOf(wRaw) === ""
      ? DEFAULT_W
      : asFiniteNumber(wRaw, "w"),
    grid,
    snap
  );
  const h = snapCoord(
    hRaw === undefined || hRaw === null || textOf(hRaw) === ""
      ? DEFAULT_H
      : asFiniteNumber(hRaw, "h"),
    grid,
    snap
  );
  if (!(w > 0) || !(h > 0)) throw boardError(400, "w and h must be positive");

  const topLeft = sceneToFile({ x, y });
  const left = topLeft.x;
  const top = topLeft.y;
  const right = left + w;
  const bottom = top - h;

  const specs = parsePins(input.pins);
  const slot = { left: 0, right: 0, top: 0, bottom: 0 };
  const pinFile = specs.map((spec) =>
    layoutPin(spec, left, right, top, bottom, slot, grid, snap)
  );

  const idAcc = { maxId: 10_000_000 };
  walkIds(root, idAcc);
  let next = Math.floor(idAcc.maxId) + 1;
  const id = next++;
  const guid = next++;
  const refId = next++;
  const valId = next++;
  const pins: SchBlockPin[] = specs.map((spec, i) => {
    const scene = fileToScene(pinFile[i]);
    return {
      id: next++,
      name: spec.name,
      type: spec.type,
      x: scene.x,
      y: scene.y,
    };
  });

  const item: SchBlockItem = {
    schematic: resolved.schematic,
    page: resolved.name,
    id,
    guid,
    ref,
    value,
    cview,
    x,
    y,
    w,
    h,
    pins,
  };

  const span = findPageSpan(src0, resolved.name, resolved.schematic);
  const indent = detectIndent(src0, span.close);
  const block = formatBlock(indent, item, {
    left,
    right,
    top,
    bottom,
    refId,
    valId,
    pinFile,
  });
  const before = src0.slice(0, span.close);
  const after = src0.slice(span.close);
  const needNl = !before.endsWith("\n");
  let written = before + (needNl ? "\n" : "") + block + after;
  const ensured = ensureChildSchematic(written, cview);
  fs.writeFileSync(abs, ensured.src, "utf8");
  return { ...item, schematicCreated: ensured.created, childPage: ensured.created ? "PAGE1" : "" };
}

type DrawnSpan = { open: number; close: number; id: number; ref: string; cview: string };

function scanDrawnSpans(src: string, pageOpen: number, pageClose: number): DrawnSpan[] {
  const hits: DrawnSpan[] = [];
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
    if (body.startsWith("(drawn", i)) {
      const after = body[i + 6];
      if (after === " " || after === "\t" || after === "\n" || after === "\r" || after === ")") {
        const open = pageOpen + i;
        const close = findMatchingClose(src, open);
        const text = src.slice(open, close + 1);
        const idM = /\(id\s+(-?\d+)\)/.exec(text);
        const refM = /\(ref\s+("(?:\\.|[^"])*"|[^\s)]+)\)/.exec(text);
        const viewM = /\(cview\s+("(?:\\.|[^"])*"|[^\s)]+)\)/.exec(text);
        const unquote = (s: string) =>
          s.startsWith('"') && s.endsWith('"')
            ? s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\")
            : s;
        hits.push({
          open,
          close,
          id: idM ? Number(idM[1]) : 0,
          ref: refM ? unquote(refM[1]) : "",
          cview: viewM ? unquote(viewM[1]) : "",
        });
        i = close - pageOpen + 1;
        continue;
      }
    }
    i++;
  }
  return hits;
}

/** 按 id 或 ref 删除层次块。只给 id 时在全部页面里找。 */
export function deleteSchBlock(filePath: string, input: DeleteSchBlockInput): DeleteSchBlockResult {
  const abs = String(filePath || "").trim();
  if (!abs) throw boardError(400, "missing HQSch path");
  if (!fs.existsSync(abs)) throw boardError(404, "board not found: " + abs);

  let src = fs.readFileSync(abs, "utf8");
  const root = parseSexpr(src);
  if (!isList(root)) throw boardError(400, "invalid HQSch root");

  const id =
    input.id !== undefined && input.id !== null && textOf(input.id) !== ""
      ? asFiniteNumber(input.id, "id")
      : null;
  const ref = textOf(input.ref) || textOf(input.name);
  const cview = textOf(input.cview);
  if (id == null && !ref) throw boardError(400, "provide id or ref");

  const schWant = textOf(input.schematic) || textOf(input.sch);
  const pageWant = textOf(input.page);
  const pages: { schematic: string; page: string }[] = [];
  for (const sch of children(root, "schematic")) {
    const schematic = listName(sch) || "";
    if (schWant && schematic !== schWant) continue;
    for (const page of children(sch, "page")) {
      const pageName = listName(page) || "";
      if (pageWant && pageName !== pageWant) continue;
      pages.push({ schematic, page: pageName });
    }
  }
  if (!pages.length) {
    throw boardError(404, pageWant ? "page not found: " + pageWant : "schematic not found: " + schWant);
  }

  const targets: (DrawnSpan & { schematic: string; page: string })[] = [];
  for (const p of pages) {
    const span = findPageSpan(src, p.page, p.schematic);
    for (const hit of scanDrawnSpans(src, span.open, span.close)) {
      if (id != null) {
        if (hit.id === id) targets.push({ ...hit, ...p });
        continue;
      }
      if (ref && hit.ref !== ref) continue;
      if (cview && hit.cview !== cview) continue;
      if (ref) targets.push({ ...hit, ...p });
    }
  }
  if (!targets.length) {
    throw boardError(404, id != null ? "block not found: id=" + id : "block not found: " + ref);
  }

  const deleted: DeleteSchBlockResult["deleted"] = [];
  for (const t of [...targets].sort((a, b) => b.open - a.open)) {
    const rem = expandRemoveSpan(src, t.open, t.close);
    src = src.slice(0, rem.from) + src.slice(rem.to);
    deleted.push({ id: t.id, ref: t.ref, cview: t.cview });
  }
  deleted.reverse();
  const rootName = isList(root) ? atomChild(root, "root") || "" : "";
  const removedSchematics: string[] = [];
  for (const name of [...new Set(deleted.map((d) => d.cview).filter(Boolean))]) {
    const dropped = dropUnreferencedEmptySchematic(src, name, rootName);
    src = dropped.src;
    if (dropped.removed) removedSchematics.push(name);
  }
  fs.writeFileSync(abs, src, "utf8");
  const first = targets[0];
  return { schematic: first.schematic, page: first.page, deleted, removedSchematics };
}

function provided(v: unknown): boolean {
  return v !== undefined && v !== null && String(v).trim() !== "";
}

function readBoxFile(text: string): { left: number; right: number; top: number; bottom: number } {
  const min = /\(min\s+(-?[\d.]+)\s+(-?[\d.]+)/.exec(text);
  const max = /\(max\s+(-?[\d.]+)\s+(-?[\d.]+)/.exec(text);
  if (!min || !max) throw boardError(400, "block has no min/max");
  const x1 = Number(min[1]);
  const y1 = Number(min[2]);
  const x2 = Number(max[1]);
  const y2 = Number(max[2]);
  return {
    left: Math.min(x1, x2),
    right: Math.max(x1, x2),
    top: Math.max(y1, y2),
    bottom: Math.min(y1, y2),
  };
}

function moveTarget(
  currentFile: { x: number; y: number },
  input: MoveSchBlockInput
): { file: { x: number; y: number }; scene: { x: number; y: number } } {
  const hasX = provided(input.x);
  const hasY = provided(input.y);
  let scene: { x: number; y: number };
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
  scene = { x: snapCoord(scene.x, grid, snap), y: snapCoord(scene.y, grid, snap) };
  return { file: sceneToFile(scene), scene };
}

function shiftBlockPoints(text: string, dx: number, dy: number): string {
  if (dx === 0 && dy === 0) return text;
  return text.replace(
    /\((at|min|max|hot|start)\s+(-?[\d.]+)\s+(-?[\d.]+)(\s+[^)]*)?\)/g,
    (_m, tag: string, xs: string, ys: string, rest: string | undefined) => {
      const extra = rest && rest.trim() ? " " + rest.trim() : " 1";
      return (
        "(" + tag + " " + fmtNum(Number(xs) + dx) + " " + fmtNum(Number(ys) + dy) + extra + ")"
      );
    }
  );
}

/** 移动层次块。x/y 为左上角；方框、属性锚点和管脚一起平移。 */
export function moveSchBlock(filePath: string, input: MoveSchBlockInput): MoveSchBlockResult {
  const abs = String(filePath || "").trim();
  if (!abs) throw boardError(400, "missing HQSch path");
  if (!fs.existsSync(abs)) throw boardError(404, "board not found: " + abs);

  let src = fs.readFileSync(abs, "utf8");
  const root = parseSexpr(src);
  if (!isList(root)) throw boardError(400, "invalid HQSch root");

  const id = provided(input.id) ? asFiniteNumber(input.id, "id") : null;
  const ref = textOf(input.ref) || textOf(input.name);
  const cview = textOf(input.cview);
  if (id == null && !ref) throw boardError(400, "provide id or ref");

  const schWant = textOf(input.schematic) || textOf(input.sch);
  const pageWant = textOf(input.page);
  const pages: { schematic: string; page: string }[] = [];
  for (const sch of children(root, "schematic")) {
    const schematic = listName(sch) || "";
    if (schWant && schematic !== schWant) continue;
    for (const page of children(sch, "page")) {
      const pageName = listName(page) || "";
      if (pageWant && pageName !== pageWant) continue;
      pages.push({ schematic, page: pageName });
    }
  }
  if (!pages.length) {
    throw boardError(404, pageWant ? "page not found: " + pageWant : "schematic not found: " + schWant);
  }

  const targets: (DrawnSpan & { schematic: string; page: string })[] = [];
  for (const p of pages) {
    const span = findPageSpan(src, p.page, p.schematic);
    for (const hit of scanDrawnSpans(src, span.open, span.close)) {
      if (id != null) {
        if (hit.id === id) targets.push({ ...hit, ...p });
        continue;
      }
      if (ref && hit.ref !== ref) continue;
      if (cview && hit.cview !== cview) continue;
      if (ref) targets.push({ ...hit, ...p });
    }
  }
  if (!targets.length) {
    throw boardError(404, id != null ? "block not found: id=" + id : "block not found: " + ref);
  }

  const blocks: MoveSchBlockResult["blocks"] = [];
  for (const t of [...targets].sort((a, b) => b.open - a.open)) {
    const text = src.slice(t.open, t.close + 1);
    const box = readBoxFile(text);
    const origin = { x: box.left, y: box.top };
    const previous = fileToScene(origin);
    const dest = moveTarget(origin, input);
    src =
      src.slice(0, t.open) +
      shiftBlockPoints(text, dest.file.x - origin.x, dest.file.y - origin.y) +
      src.slice(t.close + 1);
    blocks.push({
      id: t.id,
      ref: t.ref,
      cview: t.cview,
      x: dest.scene.x,
      y: dest.scene.y,
      previousX: previous.x,
      previousY: previous.y,
      w: box.right - box.left,
      h: box.top - box.bottom,
    });
  }
  blocks.reverse();
  fs.writeFileSync(abs, src, "utf8");
  const first = targets[0];
  return { schematic: first.schematic, page: first.page, blocks };
}
