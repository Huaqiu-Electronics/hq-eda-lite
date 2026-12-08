/**
 * HQSch 纸面基础图元：线段、矩形、多段线、圆（ellipseinst）、圆弧、文字。
 * API 坐标 mil、Y 向下；落盘 Y 向上（与导线/元件一致）。
 */
import fs from "fs";
import {
  atomChild,
  child,
  children,
  colorChild,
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
  type SchPt,
} from "./hqschSymbolEdit";

const DEFAULT_GRID_MIL = 10;

export type SchGraphicKind =
  | "line"
  | "rect"
  | "polyline"
  | "circle"
  | "arc"
  | "text";

const INST_TAGS: Record<SchGraphicKind, string> = {
  line: "lineinst",
  rect: "rectinst",
  polyline: "polylineinst",
  circle: "ellipseinst",
  arc: "arcinst",
  text: "textinst",
};

const GEOM_TAGS: Record<SchGraphicKind, string> = {
  line: "line",
  rect: "rect",
  polyline: "polyline",
  circle: "ellipse",
  arc: "arc",
  text: "text",
};

export type SchGraphicItem = {
  schematic: string;
  page: string;
  id: number;
  kind: SchGraphicKind;
  name: string;
  rot: number;
  at: SchPt;
  lw: number;
  color: string | null;
  filled: boolean;
  start?: SchPt;
  end?: SchPt;
  min?: SchPt;
  max?: SchPt;
  points?: SchPt[];
  text?: string;
  fontId?: number;
  tj?: number;
};

type GfxCommonInput = {
  schematic?: string;
  sch?: string;
  page?: string;
  lw?: unknown;
  lineWidth?: unknown;
  color?: unknown;
  filled?: unknown;
  rot?: unknown;
  snap_to_grid?: unknown;
  snapToGrid?: unknown;
  grid?: unknown;
};

export type PlaceSchGraphicInput = GfxCommonInput & {
  kind: unknown;
  type?: unknown;
  x1?: unknown;
  y1?: unknown;
  x2?: unknown;
  y2?: unknown;
  start?: unknown;
  end?: unknown;
  min?: unknown;
  max?: unknown;
  x?: unknown;
  y?: unknown;
  w?: unknown;
  width?: unknown;
  h?: unknown;
  height?: unknown;
  points?: unknown;
  text?: unknown;
  s?: unknown;
  fontId?: unknown;
  fid?: unknown;
  tj?: unknown;
};

export type UpdateSchGraphicInput = GfxCommonInput &
  Partial<PlaceSchGraphicInput> & {
    id: unknown;
  };

export type DeleteSchGraphicInput = {
  schematic?: string;
  sch?: string;
  page?: string;
  id?: unknown;
  ids?: unknown;
};

function ptFromUnknown(v: unknown, label: string): SchPt {
  if (Array.isArray(v) && v.length >= 2) {
    return {
      x: asFiniteNumber(v[0], label + "[0]"),
      y: asFiniteNumber(v[1], label + "[1]"),
    };
  }
  throw boardError(400, label + " must be [x,y]");
}

function parseKind(v: unknown): SchGraphicKind {
  const s = String(v || "").trim().toLowerCase();
  if (s === "line" || s === "线段") return "line";
  if (s === "rect" || s === "rectangle" || s === "矩形") return "rect";
  if (s === "polyline" || s === "poly" || s === "多段线") return "polyline";
  if (s === "circle" || s === "ellipse" || s === "圆") return "circle";
  if (s === "arc" || s === "圆弧") return "arc";
  if (s === "text" || s === "文字") return "text";
  throw boardError(400, "unknown graphic kind: " + s);
}

function kindFromInstTag(tag: string): SchGraphicKind | null {
  if (tag === "lineinst") return "line";
  if (tag === "rectinst") return "rect";
  if (tag === "polylineinst") return "polyline";
  if (tag === "ellipseinst") return "circle";
  if (tag === "arcinst") return "arc";
  if (tag === "textinst") return "text";
  return null;
}

function geomNode(inst: SList, kind: SchGraphicKind): SList {
  const g = child(inst, GEOM_TAGS[kind]);
  return g || inst;
}

function strokeBlock(lw: number, color: string | null, al = 4): string {
  const c = color || "0 0 0 0";
  return "(ls 0) (lw " + fmtNum(lw) + ") (al " + al + ") (c " + c + ")";
}

function ptFile(tag: string, p: SchPt): string {
  return "(" + tag + " " + fmtNum(p.x) + " " + fmtNum(p.y) + " 1)";
}

function detectIndent(src: string, insertAt: number): string {
  let i = insertAt;
  while (i > 0 && src[i - 1] !== "\n") i--;
  const lineStart = i;
  let j = lineStart;
  while (j < src.length && (src[j] === " " || src[j] === "\t")) j++;
  const cur = src.slice(lineStart, j);
  if (cur.length > 0) return cur;
  return "      ";
}

function findGfxInsertPos(src: string, open: number, close: number): number {
  const body = src.slice(open, close);
  const occ = body.search(/\(occ\s/);
  if (occ >= 0) return open + occ;
  const title = body.search(/\(titleblk\s/);
  if (title >= 0) return open + title;
  return close;
}

function nextGraphicId(maxId: number): number {
  return Math.max(10_000_000, Math.floor(maxId) + 1);
}

function parseGraphicInst(
  inst: SList,
  schematic: string,
  pageName: string
): SchGraphicItem | null {
  const kind = kindFromInstTag(inst.tag);
  if (!kind) return null;
  const id = numChild(inst, "id", 0);
  if (!id) return null;
  const body = geomNode(inst, kind);
  const at0 = pointChild(inst, "at") || { x: 0, y: 0 };
  const at = fileToScene(at0);
  const lw = numChild(body, "lw", 1);
  const color = colorChild(body, "c");
  const filled = numChild(body, "fs", 1) === 0;
  const item: SchGraphicItem = {
    schematic,
    page: pageName,
    id,
    kind,
    name: atomChild(inst, "nm") || "",
    rot: numChild(inst, "rot", 0),
    at,
    lw,
    color,
    filled,
  };
  if (kind === "line") {
    const a0 = pointChild(body, "start");
    const b0 = pointChild(body, "end");
    if (!a0 || !b0) return null;
    item.start = fileToScene(a0);
    item.end = fileToScene(b0);
  } else if (kind === "rect" || kind === "circle" || kind === "arc") {
    const a0 = pointChild(body, "min");
    const b0 = pointChild(body, "max");
    if (!a0 || !b0) return null;
    item.min = fileToScene(a0);
    item.max = fileToScene(b0);
    if (kind === "arc") {
      const s0 = pointChild(body, "start");
      const e0 = pointChild(body, "end");
      if (s0) item.start = fileToScene(s0);
      if (e0) item.end = fileToScene(e0);
    }
  } else if (kind === "polyline") {
    const ptsNode = child(body, "pts");
    if (!ptsNode) return null;
    const pts: SchPt[] = [];
    for (const k of ptsNode.kids) {
      if (!isList(k) || k.tag !== "xy") continue;
      const x = Number(k.kids[0]);
      const y = Number(k.kids[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      pts.push(fileToScene({ x, y }));
    }
    if (pts.length < 2) return null;
    item.points = pts;
  } else if (kind === "text") {
    const s = atomChild(body, "s") || "";
    if (!s) return null;
    item.text = s;
    item.tj = numChild(body, "tj", 0);
    item.fontId = numChild(body, "fid", 0);
    const min = pointChild(body, "min");
    const max = pointChild(body, "max");
    const loc = pointChild(body, "at");
    if (min) {
      item.min = fileToScene(min);
      item.max = max ? fileToScene(max) : undefined;
    } else if (loc) {
      item.min = fileToScene(loc);
    }
  }
  return item;
}

function collectGraphics(page: SList, schematic: string, pageName: string): SchGraphicItem[] {
  const out: SchGraphicItem[] = [];
  for (const tag of Object.values(INST_TAGS)) {
    for (const inst of children(page, tag)) {
      const row = parseGraphicInst(inst, schematic, pageName);
      if (row) out.push(row);
    }
  }
  return out;
}

function findInstSpanById(
  src: string,
  pageOpen: number,
  pageClose: number,
  id: number
): { open: number; close: number; kind: SchGraphicKind } | null {
  const body = src.slice(pageOpen, pageClose + 1);
  for (const tag of Object.values(INST_TAGS)) {
    let i = 0;
    while (i < body.length) {
      const rel = body.indexOf("(" + tag, i);
      if (rel < 0) break;
      const open = pageOpen + rel;
      const close = findMatchingClose(src, open);
      const slice = src.slice(open, close + 1);
      const m = /\(id\s+(-?\d+)\)/.exec(slice);
      if (m && Number(m[1]) === id) {
        const kind = kindFromInstTag(tag);
        if (kind) return { open, close, kind };
      }
      i = rel + 1;
    }
  }
  return null;
}

function findInstSpanGlobal(
  src: string,
  id: number,
  wantSch: string,
  wantPage: string
): { open: number; close: number; kind: SchGraphicKind; schematic: string; page: string } | null {
  const root = parseSexpr(src);
  if (!isList(root) || root.tag !== "hqsch") return null;
  for (const sch of children(root, "schematic")) {
    const schematic = listName(sch) || "";
    if (wantSch && schematic !== wantSch) continue;
    for (const page of children(sch, "page")) {
      const pageName = listName(page) || "";
      if (wantPage && pageName !== wantPage) continue;
      const span = findPageSpan(src, pageName, schematic);
      const hit = findInstSpanById(src, span.open, span.close, id);
      if (hit) return { ...hit, schematic, page: pageName };
    }
  }
  return null;
}

type GfxSpec = {
  kind: SchGraphicKind;
  lw: number;
  color: string | null;
  filled: boolean;
  rot: number;
  atFile: SchPt;
  start?: SchPt;
  end?: SchPt;
  min?: SchPt;
  max?: SchPt;
  points?: SchPt[];
  text?: string;
  fontId: number;
  tj: number;
};

function resolveColor(input: GfxCommonInput): string | null {
  if (input.color === undefined || input.color === null) return null;
  if (typeof input.color === "string") {
    const s = input.color.trim();
    if (/^#?[0-9a-fA-F]{6}$/.test(s)) {
      const hex = s.replace("#", "");
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      return r + " " + g + " " + b + " 0";
    }
    if (/^\d+\s+\d+\s+\d+/.test(s)) return s;
  }
  if (Array.isArray(input.color) && input.color.length >= 3) {
    return (
      asFiniteNumber(input.color[0], "color[0]") +
      " " +
      asFiniteNumber(input.color[1], "color[1]") +
      " " +
      asFiniteNumber(input.color[2], "color[2]") +
      " 0"
    );
  }
  return null;
}

function buildGfxSpec(input: PlaceSchGraphicInput | UpdateSchGraphicInput, base?: GfxSpec): GfxSpec {
  const kind = input.kind !== undefined ? parseKind(input.kind) : base?.kind;
  if (!kind) throw boardError(400, "missing kind");
  const snap = asBool(input.snap_to_grid ?? input.snapToGrid, true);
  const grid = asFiniteNumber(input.grid ?? DEFAULT_GRID_MIL, "grid");
  const snapPt = (p: SchPt) => ({
    x: snapCoord(p.x, grid, snap),
    y: snapCoord(p.y, grid, snap),
  });
  const lw = asFiniteNumber(
    input.lw ?? input.lineWidth ?? base?.lw ?? 2,
    "lw"
  );
  const color = input.color !== undefined ? resolveColor(input) : base?.color ?? null;
  const filled =
    input.filled !== undefined ? asBool(input.filled, false) : base?.filled ?? false;
  const rot = asFiniteNumber(input.rot ?? base?.rot ?? 0, "rot");
  const fontId = asFiniteNumber(
    (input as PlaceSchGraphicInput).fontId ??
      (input as PlaceSchGraphicInput).fid ??
      base?.fontId ??
      18,
    "fontId"
  );
  const tj = asFiniteNumber((input as PlaceSchGraphicInput).tj ?? base?.tj ?? 0, "tj");

  const spec: GfxSpec = {
    kind,
    lw,
    color,
    filled,
    rot,
    atFile: base?.atFile || { x: 0, y: 0 },
    fontId,
    tj,
  };

  if (kind === "line") {
    if (
      base?.start &&
      base.end &&
      input.x1 === undefined &&
      input.start === undefined
    ) {
      spec.start = { ...base.start };
      spec.end = { ...base.end };
      spec.atFile = { ...base.atFile };
    } else if (input.start !== undefined && input.end !== undefined) {
      const a = snapPt(ptFromUnknown(input.start, "start"));
      const b = snapPt(ptFromUnknown(input.end, "end"));
      spec.start = sceneToFile(a);
      spec.end = sceneToFile(b);
      spec.atFile = { ...spec.start };
    } else {
      const a = snapPt({
        x: asFiniteNumber(input.x1, "x1"),
        y: asFiniteNumber(input.y1, "y1"),
      });
      const b = snapPt({
        x: asFiniteNumber(input.x2, "x2"),
        y: asFiniteNumber(input.y2, "y2"),
      });
      spec.start = sceneToFile(a);
      spec.end = sceneToFile(b);
      spec.atFile = { ...spec.start };
    }
  } else if (kind === "rect" || kind === "circle" || kind === "arc") {
    let minS: SchPt;
    let maxS: SchPt;
    if (input.min !== undefined && input.max !== undefined) {
      minS = snapPt(ptFromUnknown(input.min, "min"));
      maxS = snapPt(ptFromUnknown(input.max, "max"));
    } else if (
      input.x !== undefined &&
      input.y !== undefined &&
      (input.w !== undefined || input.width !== undefined) &&
      (input.h !== undefined || input.height !== undefined)
    ) {
      const x = asFiniteNumber(input.x, "x");
      const y = asFiniteNumber(input.y, "y");
      const w = asFiniteNumber(input.w ?? input.width, "w");
      const h = asFiniteNumber(input.h ?? input.height, "h");
      minS = snapPt({ x, y });
      maxS = snapPt({ x: x + w, y: y + h });
    } else if (kind === "circle" && input.x !== undefined && input.y !== undefined) {
      const cx = asFiniteNumber(input.x, "x");
      const cy = asFiniteNumber(input.y, "y");
      const r = asFiniteNumber(
        (input as PlaceSchGraphicInput).w ??
          (input as PlaceSchGraphicInput).width ??
          20,
        "w"
      );
      minS = snapPt({ x: cx - r, y: cy - r });
      maxS = snapPt({ x: cx + r, y: cy + r });
    } else if (base?.min && base.max) {
      minS = fileToScene(base.min);
      maxS = fileToScene(base.max);
    } else {
      throw boardError(400, "provide min/max or x,y,w,h");
    }
    spec.min = sceneToFile(minS);
    spec.max = sceneToFile(maxS);
  if (kind === "arc") {
      if (input.start !== undefined && input.end !== undefined) {
        spec.start = sceneToFile(snapPt(ptFromUnknown(input.start, "start")));
        spec.end = sceneToFile(snapPt(ptFromUnknown(input.end, "end")));
      } else if (base?.start && base.end) {
        spec.start = { ...base.start };
        spec.end = { ...base.end };
      } else {
        spec.start = { ...spec.min };
        spec.end = { x: spec.max.x, y: spec.min.y };
      }
    }
    spec.atFile = { ...spec.min };
  } else if (kind === "polyline") {
    const raw = input.points ?? base?.points;
    if (!Array.isArray(raw) || raw.length < 2) {
      throw boardError(400, "polyline requires points[[x,y],...] with length >= 2");
    }
    spec.points = raw.map((p, i) => sceneToFile(snapPt(ptFromUnknown(p, "points[" + i + "]"))));
    spec.atFile = { ...spec.points[0] };
  } else if (kind === "text") {
    const text = String(
      (input as PlaceSchGraphicInput).text ??
        (input as PlaceSchGraphicInput).s ??
        base?.text ??
        ""
    ).trim();
    if (!text) throw boardError(400, "text requires s / text");
    spec.text = text;
    let anchor: SchPt;
    if (input.x !== undefined && input.y !== undefined) {
      anchor = snapPt({
        x: asFiniteNumber(input.x, "x"),
        y: asFiniteNumber(input.y, "y"),
      });
    } else if (base?.min) {
      anchor = fileToScene(base.min);
    } else {
      throw boardError(400, "text requires x,y");
    }
    const fileAnchor = sceneToFile(anchor);
    spec.min = fileAnchor;
    spec.max = {
      x: fileAnchor.x + Math.max(20, text.length * 6),
      y: fileAnchor.y - 13,
    };
    spec.atFile = { x: 0, y: 0 };
  }
  return spec;
}

function formatInstBlock(indent: string, id: number, spec: GfxSpec): string {
  const pad = indent;
  const pad2 = indent + "  ";
  const pad3 = indent + "    ";
  const tag = INST_TAGS[spec.kind];
  const geom = GEOM_TAGS[spec.kind];
  const stroke = strokeBlock(spec.lw, spec.color);
  const nm =
    spec.kind === "line"
      ? "Line" + id
      : spec.kind === "text"
        ? ""
        : geom + id;
  let geomBody = "";
  if (spec.kind === "line" && spec.start && spec.end) {
    geomBody =
      pad3 +
      "(" +
      geom +
      "\n" +
      pad3 +
      "  " +
      stroke +
      "\n" +
      pad3 +
      "  " +
      ptFile("start", spec.start) +
      " " +
      ptFile("end", spec.end) +
      "\n" +
      pad3 +
      ")";
  } else if (
    (spec.kind === "rect" || spec.kind === "circle" || spec.kind === "arc") &&
    spec.min &&
    spec.max
  ) {
    const fs = spec.filled ? 0 : 1;
    geomBody =
      pad3 +
      "(" +
      geom +
      "\n" +
      pad3 +
      "  " +
      stroke +
      "\n" +
      pad3 +
      "  (fs " +
      fs +
      ") (hs 0) (al2 4)\n" +
      pad3 +
      "  (fc 0 0 0 0)\n" +
      pad3 +
      "  " +
      ptFile("min", spec.min) +
      " " +
      ptFile("max", spec.max);
    if (spec.kind === "arc" && spec.start && spec.end) {
      geomBody +=
        "\n" +
        pad3 +
        "  " +
        ptFile("start", spec.start) +
        " " +
        ptFile("end", spec.end);
    }
    geomBody += "\n" + pad3 + ")";
  } else if (spec.kind === "polyline" && spec.points) {
    const xy = spec.points
      .map((p) => "(xy " + fmtNum(p.x) + " " + fmtNum(p.y) + " 1)")
      .join(" ");
    geomBody =
      pad3 +
      "(" +
      geom +
      "\n" +
      pad3 +
      "  " +
      stroke +
      "\n" +
      pad3 +
      "  (pts " +
      xy +
      ")\n" +
      pad3 +
      ")";
  } else if (spec.kind === "text" && spec.text && spec.min && spec.max) {
    geomBody =
      pad3 +
      "(" +
      geom +
      "\n" +
      pad3 +
      "  (at 0 0 1)\n" +
      pad3 +
      "  (s " +
      qAtom(spec.text) +
      ") (tj " +
      spec.tj +
      ") (al 4)\n" +
      pad3 +
      "  " +
      ptFile("min", spec.min) +
      " " +
      ptFile("max", spec.max) +
      "\n" +
      pad3 +
      "  (fid " +
      spec.fontId +
      ")\n" +
      pad3 +
      "  (c 0 0 0 0)\n" +
      pad3 +
      ")";
  } else {
    throw boardError(500, "incomplete graphic spec");
  }
  return (
    "\n" +
    pad +
    "(" +
    tag +
    "\n" +
    geomBody +
    "\n" +
    pad2 +
    "(id " +
    id +
    ") (nm " +
    qAtom(nm) +
    ") (rot " +
    spec.rot +
    ")\n" +
    pad2 +
    ptFile("at", spec.atFile) +
    "\n" +
    pad +
    ")"
  );
}

function specFromItem(item: SchGraphicItem): GfxSpec {
  return {
    kind: item.kind,
    lw: item.lw,
    color: item.color,
    filled: item.filled,
    rot: item.rot,
    atFile: sceneToFile(item.at),
    start: item.start ? sceneToFile(item.start) : undefined,
    end: item.end ? sceneToFile(item.end) : undefined,
    min: item.min ? sceneToFile(item.min) : undefined,
    max: item.max ? sceneToFile(item.max) : undefined,
    points: item.points?.map((p) => sceneToFile(p)),
    text: item.text,
    fontId: item.fontId ?? 18,
    tj: item.tj ?? 0,
  };
}

function itemToView(item: SchGraphicItem): SchGraphicItem {
  return { ...item };
}

export function listSchGraphics(
  filePath: string,
  opts?: { schematic?: string; page?: string; kind?: string; id?: number }
): SchGraphicItem[] {
  const abs = String(filePath || "").trim();
  if (!abs || !fs.existsSync(abs)) return [];
  const src = fs.readFileSync(abs, "utf8");
  let root: SExpr;
  try {
    root = parseSexpr(src);
  } catch {
    return [];
  }
  if (!isList(root) || root.tag !== "hqsch") return [];
  const wantSch = opts?.schematic?.trim() || "";
  const wantPage = opts?.page?.trim() || "";
  const wantKind = opts?.kind ? parseKind(opts.kind) : null;
  const wantId = opts?.id;
  const out: SchGraphicItem[] = [];
  for (const sch of children(root, "schematic")) {
    const schematic = listName(sch) || "";
    if (wantSch && schematic !== wantSch) continue;
    for (const page of children(sch, "page")) {
      const pageName = listName(page) || "";
      if (wantPage && pageName !== wantPage) continue;
      for (const row of collectGraphics(page, schematic, pageName)) {
        if (wantKind && row.kind !== wantKind) continue;
        if (wantId != null && row.id !== wantId) continue;
        out.push(itemToView(row));
      }
    }
  }
  return out;
}

export function placeSchGraphic(
  filePath: string,
  input: PlaceSchGraphicInput
): { schematic: string; page: string; graphic: SchGraphicItem } {
  const abs = String(filePath || "").trim();
  if (!abs || !fs.existsSync(abs)) throw boardError(404, "board not found: " + abs);
  let src = fs.readFileSync(abs, "utf8");
  const root = parseSexpr(src);
  if (!isList(root) || root.tag !== "hqsch") throw boardError(400, "invalid HQSch");
  const pageWant =
    input.page !== undefined ? String(input.page) : "";
  const schWant =
    (input.schematic ?? input.sch) !== undefined
      ? String(input.schematic ?? input.sch)
      : "";
  const resolved = resolvePage(root, pageWant || undefined, schWant || undefined);
  const span = findPageSpan(src, resolved.name, resolved.schematic);
  const acc = { maxId: 0 };
  walkIds(root, acc);
  const id = nextGraphicId(acc.maxId);
  const spec = buildGfxSpec(input);
  const insertAt = findGfxInsertPos(src, span.open, span.close);
  const indent = detectIndent(src, insertAt);
  const block = formatInstBlock(indent, id, spec);
  src = src.slice(0, insertAt) + block + src.slice(insertAt);
  fs.writeFileSync(abs, src, "utf8");
  const listed = listSchGraphics(abs, {
    schematic: resolved.schematic,
    page: resolved.name,
    id,
  });
  const graphic = listed[0];
  if (!graphic) throw boardError(500, "graphic place failed");
  return { schematic: resolved.schematic, page: resolved.name, graphic };
}

export function updateSchGraphic(
  filePath: string,
  input: UpdateSchGraphicInput
): { schematic: string; page: string; graphic: SchGraphicItem } {
  const abs = String(filePath || "").trim();
  if (!abs || !fs.existsSync(abs)) throw boardError(404, "board not found: " + abs);
  const id = asFiniteNumber(input.id, "id");
  const pageWant = input.page !== undefined ? String(input.page) : "";
  const schWant =
    (input.schematic ?? input.sch) !== undefined
      ? String(input.schematic ?? input.sch)
      : "";
  let src = fs.readFileSync(abs, "utf8");
  const hit = findInstSpanGlobal(src, id | 0, schWant.trim(), pageWant.trim());
  if (!hit) throw boardError(404, "graphic not found: id=" + id);
  const current = listSchGraphics(abs, {
    schematic: hit.schematic,
    page: hit.page,
    id,
  })[0];
  if (!current) throw boardError(404, "graphic not found: id=" + id);
  const base = specFromItem(current);
  const spec = buildGfxSpec(input, base);
  const indent = detectIndent(src, hit.open);
  const block = formatInstBlock(indent, id, spec);
  const rm = expandRemoveSpan(src, hit.open, hit.close);
  src = src.slice(0, rm.from) + block + src.slice(rm.to);
  fs.writeFileSync(abs, src, "utf8");
  const graphic = listSchGraphics(abs, {
    schematic: hit.schematic,
    page: hit.page,
    id,
  })[0];
  if (!graphic) throw boardError(500, "graphic update failed");
  return { schematic: hit.schematic, page: hit.page, graphic };
}

export function deleteSchGraphics(
  filePath: string,
  input: DeleteSchGraphicInput
): { deleted: SchGraphicItem[] } {
  const abs = String(filePath || "").trim();
  if (!abs || !fs.existsSync(abs)) throw boardError(404, "board not found: " + abs);
  const ids: number[] = [];
  if (input.id !== undefined) ids.push(asFiniteNumber(input.id, "id") | 0);
  if (Array.isArray(input.ids)) {
    for (let i = 0; i < input.ids.length; i++) {
      ids.push(asFiniteNumber(input.ids[i], "ids[" + i + "]") | 0);
    }
  }
  if (!ids.length) throw boardError(400, "provide id or ids");
  const pageWant = input.page !== undefined ? String(input.page) : "";
  const schWant =
    (input.schematic ?? input.sch) !== undefined
      ? String(input.schematic ?? input.sch)
      : "";
  let src = fs.readFileSync(abs, "utf8");
  const deleted: SchGraphicItem[] = [];
  const unique = [...new Set(ids)];
  for (const id of unique) {
    const hit = findInstSpanGlobal(src, id, schWant.trim(), pageWant.trim());
    if (!hit) continue;
    const row = listSchGraphics(abs, {
      schematic: hit.schematic,
      page: hit.page,
      id,
    })[0];
    if (row) deleted.push(row);
    const rm = expandRemoveSpan(src, hit.open, hit.close);
    src = src.slice(0, rm.from) + src.slice(rm.to);
  }
  if (!deleted.length) throw boardError(404, "graphic not found");
  fs.writeFileSync(abs, src, "utf8");
  return { deleted };
}