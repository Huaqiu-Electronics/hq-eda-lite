import { readSchText, currentSchDocument } from "../session/schDocument";
/**
 * HQSch version-4 明文 sexpr → SchPageDto 风格 scene（子集预览）。
 * 对齐 SchDtoBuild：导线 / 页标注 / part+nview / global|port|offpage / drawn 层次块 / titleblk。
 */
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
  SchNavTreeNode,
  SchPinRow,
  SchPageDto,
  SchPrim,
  SchPrimRole,
  SchSceneDoc,
  SchSelGroup,
  SchSelKind,
  SchTextAlign,
  SchTextBaseline,
} from "./types";

/** fid → 字高（设计 mil；ftable (h) 取绝对值）。 */
type FontTable = Map<number, number>;

type SymGeom = {
  name: string;
  lines: { a: Pt; b: Pt; color?: string }[];
  rects: { a: Pt; b: Pt; color?: string; fillColor?: string; filled?: boolean }[];
  ellipses: { a: Pt; b: Pt; color?: string }[];
  polys: { pts: Pt[]; color?: string; closed?: boolean }[];
  pins: {
    start: Pt;
    hot: Pt;
    name: string;
    number: string;
    pos: number;
    type: number;
  }[];
  texts: {
    at: Pt;
    text: string;
    fontHt?: number;
    align?: SchTextAlign;
    baseline?: SchTextBaseline;
  }[];
  bitmaps: { a: Pt; b: Pt; src: string }[];
  bbox: { a: Pt; b: Pt } | null;
  pinNamesVisible: boolean;
  pinNumbersVisible: boolean;
};

type PackageCell = {
  /** cache `(cell NAME …)`，多 section 时用 `MCU-B` 匹配 part `(dev B)`。 */
  name: string;
  nview: SymGeom;
  /** pin pos → 物理管脚号（来自 cell/phy pinnum）。 */
  pinNumByPos: Map<number, string>;
};

type PackageDef = {
  name: string;
  lib: string;
  homo: boolean;
  cells: PackageCell[];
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
  /** g_obPreference.pin 默认 0x400088 */
  pin: string;
  /** g_obPreference.NCMark 默认 0x3F6C9E */
  ncMark: string;
  /** g_obPreference.offPageName 字体色默认 0x3030D4 */
  offPageName: string;
};

/** Windows COLORREF (0x00BBGGRR) → #rrggbb */
function colorRefHex(ref: number): string {
  const r = ref & 0xff;
  const g = (ref >> 8) & 0xff;
  const b = (ref >> 16) & 0xff;
  const h = (n: number) => n.toString(16).padStart(2, "0");
  return "#" + h(r) + h(g) + h(b);
}

export type SchLoadOpts = {
  /** 对齐 SchDtoBuild dark；默认 light。 */
  dark?: boolean;
};

function themeColors(dark: boolean): ThemeColors {
  const pin = colorRefHex(0x400088);
  const ncMark = colorRefHex(0x3f6c9e);
  const offPageName = colorRefHex(0x3030d4);
  return dark
    ? {
        wire: "#78b4e6",
        alias: "#ff8c8c",
        ink: "#c8d2e6",
        text: "#e6e6e6",
        pageInk: "#c8c8d2",
        pin: "#b080c8",
        ncMark: "#8aa8c8",
        offPageName: "#ff7070",
      }
    : {
        wire: colorRefHex(0x800000),
        alias: colorRefHex(0x3030d4),
        ink: colorRefHex(0x000000),
        text: "#141414",
        pageInk: "#1e1e1e",
        pin,
        ncMark,
        offPageName,
      };
}

/** 深色主题下过暗的文件色抬亮，避免看不见。近黑直接换 fallback（墨色/线色）。 */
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
  // 设计里常见 (c 0 0 0 *) 黑线：抬成灰仍偏暗，直接用主题墨色。
  if (lum < 0.18) return fallback;
  const lift = (c: number) => Math.min(255, Math.round(c + (255 - c) * 0.72));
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

/**
 * 符号局部 → 预览 mil（Y 向下）。
 * 局部与 part(at) 均为文件 Y 向上。对齐 Jupiter 放符号时的 y = -y + initY：
 * 先把局部 Y 取反再加到原点，镜像和旋转在这一步之后，最后再翻到预览坐标。
 */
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

/** @returns 是否真正追加了图元（供 tagLast，避免零长线误标上一条文字）。 */
function pushLine(
  page: SchPageDto,
  a: Pt,
  b: Pt,
  color: string,
  width: number
): boolean {
  if (Math.hypot(a.x - b.x, a.y - b.y) < 0.2) return false;
  const prim: SchPrim = {
    kind: "line",
    pts: [a, b],
    color,
    width,
  };
  page.prims.push(prim);
  uniteBox(page, a);
  uniteBox(page, b);
  return true;
}

function pushText(
  page: SchPageDto,
  pos: Pt,
  text: string,
  color: string,
  fontHt: number,
  opts?: { align?: SchTextAlign; baseline?: SchTextBaseline; angle?: number }
): boolean {
  const s = String(text || "").trim();
  if (!s) return false;
  const angle = opts && opts.angle ? opts.angle : 0;
  const prim: SchPrim = {
    kind: "text",
    pts: [pos],
    text: s,
    color,
    fontHt: fontHt > 0 ? fontHt : 0,
    textAlign: opts && opts.align ? opts.align : "left",
    textBaseline: opts && opts.baseline ? opts.baseline : "alphabetic",
  };
  if (Math.abs(angle) > 0.05) prim.textAngle = angle;
  page.prims.push(prim);
  uniteBox(page, pos);
  return true;
}

/** 符号局部 +x 在预览里的方向，供本体文字旋转。度，顺时针为正。 */
function symbolTextAngle(rot: number, mir: number): number {
  const o = mapLocal({ x: 0, y: 0 }, 0, 0, rot, mir);
  const ax = mapLocal({ x: 1, y: 0 }, 0, 0, rot, mir);
  const deg = (Math.atan2(ax.y - o.y, ax.x - o.x) * 180) / Math.PI;
  if (!Number.isFinite(deg) || Math.abs(deg) < 0.05) return 0;
  return deg;
}

function tjToAlign(tj: number): SchTextAlign {
  if (tj === 2) return "center";
  if (tj === 3) return "right";
  return "left";
}

/** 文件坐标（Y 向上）下文本框顶角：与 schem_symbol_prop_text::getLocPoint 一致。 */
function textBoxTopLeftFile(
  min: Pt | null,
  max: Pt | null,
  at: Pt | null
): Pt | null {
  if (min && max) {
    return {
      x: Math.min(min.x, max.x),
      y: Math.max(min.y, max.y),
    };
  }
  return at;
}

/** 显示属性局部 at（顶角）→ 预览坐标，随 part rot/mirror。 */
function partPropPreview(
  partAt: Pt,
  off: Pt,
  rot: number,
  mir: number
): Pt {
  return mapLocal(off, partAt.x, partAt.y, rot, mir);
}

/** 页坐标文本框顶角 → 预览（Y 向下）。 */
function pageTextPreviewFromFile(loc: Pt): Pt {
  return { x: loc.x, y: flipY(loc.y) };
}

/** part 显示属性：at 为局部偏移；dt 缺省 0 = 不显示（§1.2 / §2.7）。 */
type PartDisp = {
  showRef: boolean;
  showVal: boolean;
  refOff: Pt | null;
  valOff: Pt | null;
  refAlign: SchTextAlign;
  valAlign: SchTextAlign;
  refFontHt: number;
  valFontHt: number;
};

function parsePartDisplay(
  part: SList,
  ref: string,
  value: string,
  fonts: FontTable
): PartDisp {
  let showRef = !!ref && !ref.startsWith("$");
  let showVal = !!value && !value.startsWith("$") && value.length <= 32;
  let refOff: Pt | null = null;
  let valOff: Pt | null = null;
  let refAlign: SchTextAlign = "left";
  let valAlign: SchTextAlign = "left";
  let refFontHt = 8;
  let valFontHt = 8;
  const attrs = child(part, "attrs");
  if (!attrs) {
    return {
      showRef,
      showVal,
      refOff,
      valOff,
      refAlign,
      valAlign,
      refFontHt,
      valFontHt,
    };
  }
  for (const aNode of attrs.kids) {
    if (!isList(aNode) || aNode.tag !== "attr") continue;
    const name = typeof aNode.kids[0] === "string" ? aNode.kids[0] : "";
    const hasDisp = !!(
      child(aNode, "at") ||
      child(aNode, "dt") ||
      child(aNode, "fid") ||
      child(aNode, "font") ||
      child(aNode, "tj") ||
      child(aNode, "c")
    );
    if (!hasDisp) continue;
    const dt = numChild(aNode, "dt", 0); // 省略 = 0 = DoNotDisplay
    const at = pointChild(aNode, "at");
    if (name === "Part Reference" || name === "Reference") {
      showRef = dt !== 0 && !!ref && !ref.startsWith("$");
      if (at) refOff = at;
      refAlign = tjToAlign(numChild(aNode, "tj", 0));
      refFontHt = resolveFontHt(aNode, fonts, null, null, 8);
    } else if (name === "Value") {
      showVal =
        dt !== 0 && !!value && !value.startsWith("$") && value.length <= 32;
      if (at) valOff = at;
      valAlign = tjToAlign(numChild(aNode, "tj", 0));
      valFontHt = resolveFontHt(aNode, fonts, null, null, 8);
    }
  }
  return {
    showRef,
    showVal,
    refOff,
    valOff,
    refAlign,
    valAlign,
    refFontHt,
    valFontHt,
  };
}

function parsePointList(list: SList | null): Pt | null {
  if (!list || list.kids.length < 2) return null;
  const x = Number(list.kids[0]);
  const y = Number(list.kids[1]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

/** 读根 (ftable (f N (h H) ...))；负 h 取绝对值（GDI 字符高约定）。 */
function parseFontTable(root: SList): FontTable {
  const out: FontTable = new Map();
  const ft = child(root, "ftable");
  if (!ft) return out;
  for (const k of ft.kids) {
    if (!isList(k) || k.tag !== "f") continue;
    const id = Number(k.kids[0]);
    if (!Number.isFinite(id)) continue;
    const hRaw = numChild(k, "h", 0);
    const h = Math.abs(hRaw);
    if (h > 0 && h <= 400) out.set(id, h);
  }
  return out;
}

/**
 * 字高：优先 fid→ftable（对齐华秋编辑器），否则文本框高，再否则 8。
 * SchDtoBuild 偏爱框高会把 Title 标签撑得过大。
 */
function resolveFontHt(
  node: SList,
  fonts: FontTable,
  min: Pt | null,
  max: Pt | null,
  fallback = 8
): number {
  const fidNode = child(node, "fid");
  if (fidNode && typeof fidNode.kids[0] === "string") {
    const id = Number(fidNode.kids[0]);
    if (Number.isFinite(id) && fonts.has(id)) {
      const h = fonts.get(id)!;
      if (h >= 2 && h <= 400) return h;
    }
  }
  if (min && max) {
    const rh = Math.abs(max.y - min.y);
    if (rh >= 2 && rh <= 400) return Math.min(rh, 12);
  }
  return fallback;
}

const ARC_TAU = Math.PI * 2;

/**
 * 极角射线与椭圆的交点。
 * 符号进画布时 Y 取反（GetJsonArcForSymbol 的 bChangeY），正弦落在文件 Y 的反方向。
 */
function ellipsePolarPoint(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  angle: number
): Pt {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const rrx = rx > 1e-9 ? rx : 1e-9;
  const rry = ry > 1e-9 ? ry : 1e-9;
  const invLen = Math.hypot(cos / rrx, sin / rry);
  return { x: cx + cos / invLen, y: cy - sin / invLen };
}

/** 文件坐标先翻 Y，再按 GetAngleForPoint 得到 [0, 2π)。 */
function ellipsePolarAngle(x: number, y: number, cx: number, cy: number): number {
  const dx = x - cx;
  const dy = -(y - cy);
  if (dx === 0) {
    if (dy > 0) return Math.PI / 2;
    if (dy < 0) return Math.PI * 1.5;
    return 0;
  }
  let angle = Math.atan2(dy, dx);
  if (angle < 0) angle += ARC_TAU;
  return angle;
}

/**
 * HQSch arc 的 min/max 是整椭圆外接框，start/end 是弧端点。
 * 翻 Y 后从起点极角沿增大方向扫到终点。
 * 没有端点时仍画下半椭圆。
 */
function ellipseArcPoints(
  min: Pt,
  max: Pt,
  start: Pt | null,
  end: Pt | null
): Pt[] {
  const cx = (min.x + max.x) / 2;
  const cy = (min.y + max.y) / 2;
  const rx = Math.abs(max.x - min.x) / 2;
  const ry = Math.abs(max.y - min.y) / 2;
  let a0 = 0;
  let span = Math.PI;
  if (start && end) {
    a0 = ellipsePolarAngle(start.x, start.y, cx, cy);
    const a1 = ellipsePolarAngle(end.x, end.y, cx, cy);
    span = a0 <= a1 ? a1 - a0 : ARC_TAU - a0 + a1;
  }
  const seg = Math.max(8, Math.min(64, Math.ceil((span / Math.PI) * 24)));
  const pts: Pt[] = [];
  for (let i = 0; i <= seg; i++) {
    const dist = (span * i) / seg;
    if (start && end) {
      let ang = a0 + dist;
      if (ang >= ARC_TAU) ang -= ARC_TAU;
      pts.push(ellipsePolarPoint(cx, cy, rx, ry, ang));
    } else {
      const ang = (Math.PI * i) / seg;
      pts.push({ x: cx + rx * Math.cos(ang), y: cy - ry * Math.sin(ang) });
    }
  }
  if (start) pts[0] = { x: start.x, y: start.y };
  if (end) pts[pts.length - 1] = { x: end.x, y: end.y };
  return pts;
}

function readGeomInto(sym: SymGeom, node: SList, fonts: FontTable) {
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
        fillColor: colorChild(node, "fc") || undefined,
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
      const pts = ellipseArcPoints(
        a,
        b,
        pointChild(node, "start"),
        pointChild(node, "end")
      );
      if (pts.length >= 2) {
        sym.polys.push({
          pts,
          color: colorChild(node, "c") || undefined,
        });
      }
    }
    return;
  }
  if (node.tag === "text") {
    const min = pointChild(node, "min");
    const max = pointChild(node, "max");
    const at = pointChild(node, "at");
    const s = atomChild(node, "s") || "";
    const anchor = textBoxTopLeftFile(min, max, at);
    if (anchor && s) {
      const tj = numChild(node, "tj", 0);
      const boxed = !!(min && max);
      sym.texts.push({
        at: anchor,
        text: s,
        fontHt: resolveFontHt(node, fonts, min, max, 8),
        align: boxed ? "left" : tjToAlign(tj),
        baseline: boxed ? "top" : "alphabetic",
      });
    }
    return;
  }
  if (node.tag === "bitmap") {
    const a = pointChild(node, "min");
    const b = pointChild(node, "max");
    const b64 = atomChild(node, "b64") || "";
    if (a && b && b64) {
      const compact = b64.replace(/\s+/g, "");
      sym.bitmaps.push({
        a,
        b,
        src: "data:image/png;base64," + compact,
      });
    }
    return;
  }
  if (node.tag === "pin") {
    const start = pointChild(node, "start");
    const hot = pointChild(node, "hot");
    const name = atomChild(node, "nm") || "";
    const pos = numChild(node, "pos", 0);
    const type = numChild(node, "type", 0);
    let number = pos > 0 ? String(pos) : "";
    const attrs = child(node, "attrs");
    if (attrs) {
      for (const aNode of attrs.kids) {
        if (!isList(aNode) || aNode.tag !== "attr") continue;
        const key = typeof aNode.kids[0] === "string" ? aNode.kids[0] : "";
        if (key !== "PinNumber") continue;
        const val = typeof aNode.kids[1] === "string" ? aNode.kids[1].trim() : "";
        if (val) number = val;
      }
    }
    if (start && hot) sym.pins.push({ start, hot, name, number, pos, type });
  }
}

/** hot 相对 start 的朝外方向（页坐标，Y 向下）。 */
function pinOutwardSide(
  start: Pt,
  hot: Pt
): "left" | "right" | "up" | "down" {
  const dx = hot.x - start.x;
  const dy = hot.y - start.y;
  if (Math.abs(dx) >= Math.abs(dy)) return dx < 0 ? "left" : "right";
  return dy < 0 ? "up" : "down";
}

/** 管脚名离开内侧端点的间隙，对应 canvas m_PinName2Parent_x/y。 */
const PIN_NAME_GAP = 5;
/** 管脚号离开管脚中线的间隙，对应 calcNameAndNumberDefaultLoc 的 +2。 */
const PIN_NUM_GAP = 2;
/**
 * 水平管脚名：对齐 TextRenderer::ComputeVisualCenterOffset（≈ ascender - capMid）。
 * 预览 Y 向下，基线应在引脚线下方该偏移处，字形视觉中心落在引脚线上。
 */
function pinNameBaselineBelowPin(fontHt: number): number {
  return fontHt * 0.36;
}

/**
 * 估算 canvas name_len / num_len。那边用字体 advance，这里按字高比例。
 * @param text 管脚名或管脚号
 * @param fontHt 字高 mil
 */
function pinGlyphLen(text: string, fontHt: number): number {
  const em = fontHt * 0.55;
  return Math.max(em, text.length * em);
}

type PinLabelPose = {
  pos: Pt;
  align: SchTextAlign;
  baseline: SchTextBaseline;
  angle: number;
};

/**
 * 管脚名位置与角度。对齐 schem_symbol_pin::calcNameAndNumberDefaultLoc：
 * 左/右 escapement 0，名在内侧并垂直居中；上/下 escapement 900，字形向上、贴在管脚左侧。
 * 预览 Y 向下，escapement 900 对应 textAngle -90。
 */
function pinNamePose(
  side: "left" | "right" | "up" | "down",
  start: Pt,
  name: string,
  fontHt: number
): PinLabelPose {
  const below = pinNameBaselineBelowPin(fontHt);
  if (side === "left") {
    return {
      pos: { x: start.x + PIN_NAME_GAP, y: start.y + below },
      align: "left",
      baseline: "alphabetic",
      angle: 0,
    };
  }
  if (side === "right") {
    return {
      pos: { x: start.x - PIN_NAME_GAP, y: start.y + below },
      align: "right",
      baseline: "alphabetic",
      angle: 0,
    };
  }
  const len = pinGlyphLen(name, fontHt);
  if (side === "up") {
    return {
      pos: { x: start.x, y: start.y + PIN_NAME_GAP + len },
      align: "left",
      baseline: "alphabetic",
      angle: -90,
    };
  }
  return {
    pos: { x: start.x, y: start.y - PIN_NAME_GAP },
    align: "left",
    baseline: "alphabetic",
    angle: -90,
  };
}

/**
 * 管脚号位置与角度。对齐 calcNameAndNumberDefaultLoc + ReCalcLtRb：loc 为文本框顶角（Y 向下）。
 * 水平：顶边在引脚中线上方 2+ascender；垂直 escapement 900。
 */
function pinNumberPose(
  side: "left" | "right" | "up" | "down",
  start: Pt,
  hot: Pt,
  num: string,
  fontHt: number
): PinLabelPose {
  const mid = { x: (start.x + hot.x) * 0.5, y: (start.y + hot.y) * 0.5 };
  const asc = fontHt;
  const len = pinGlyphLen(num, fontHt);
  if (side === "left" || side === "right") {
    return {
      pos: { x: mid.x, y: mid.y - (PIN_NUM_GAP + asc) },
      align: "center",
      baseline: "top",
      angle: 0,
    };
  }
  return {
    pos: { x: mid.x - asc - PIN_NUM_GAP, y: mid.y - len * 0.5 },
    align: "left",
    baseline: "top",
    angle: -90,
  };
}

function parsePhyPinNums(phy: SList | null): Map<number, string> {
  const map = new Map<number, string>();
  if (!phy) return map;
  for (const pn of children(phy, "pinnum")) {
    const num = pn.kids[0] != null ? String(pn.kids[0]).trim() : "";
    const pos = Number(pn.kids[1]);
    if (!num || !isFinite(pos) || pos <= 0) continue;
    map.set(pos | 0, num);
  }
  return map;
}

function resolvePinNumber(
  pin: { pos: number; number: string },
  pinNumByPos?: Map<number, string> | null
): string {
  if (pinNumByPos && pin.pos > 0 && pinNumByPos.has(pin.pos)) {
    return String(pinNumByPos.get(pin.pos));
  }
  return pin.number || (pin.pos > 0 ? String(pin.pos) : "");
}

/** HQSch pin (type) → 属性面板文案。 */
function pinTypeLabel(type: number): string {
  switch (type | 0) {
    case 0:
      return "Input";
    case 1:
      return "Bidirectional";
    case 2:
      return "Output";
    case 3:
      return "OpenCollector";
    case 4:
      return "Passive";
    case 5:
      return "HiZ";
    case 6:
      return "OpenEmitter";
    case 7:
      return "Power";
    default:
      return String(type);
  }
}

function parseSymbol(node: SList, fonts: FontTable): SymGeom {
  const name = listName(node);
  const sym: SymGeom = {
    name,
    lines: [],
    rects: [],
    ellipses: [],
    polys: [],
    pins: [],
    texts: [],
    bitmaps: [],
    bbox: null,
    pinNamesVisible: numChild(node, "pinnamevis", 1) !== 0,
    pinNumbersVisible: numChild(node, "pinnumvis", 1) !== 0,
  };
  const bbox = child(node, "bbox");
  if (bbox) {
    const p1 = pointChild(bbox, "p1");
    const p2 = pointChild(bbox, "p2");
    if (p1 && p2) sym.bbox = { a: p1, b: p2 };
  }
  for (const k of node.kids) {
    if (!isList(k)) continue;
    readGeomInto(sym, k, fonts);
  }
  return sym;
}

function parseCache(cacheNode: SList | null, fonts: FontTable): DesignCache {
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
      const cells: PackageCell[] = [];
      for (const cell of children(k, "cell")) {
        const nv = child(cell, "nview") || children(cell, "nview")[0];
        if (!nv) continue;
        cells.push({
          name: listName(cell),
          nview: parseSymbol(nv, fonts),
          pinNumByPos: parsePhyPinNums(child(cell, "phy")),
        });
      }
      // 有的写出把 nview 直接挂在 package 下
      if (!cells.length) {
        const nv = child(k, "nview");
        if (nv) {
          cells.push({
            name: listName(k) || name,
            nview: parseSymbol(nv, fonts),
            pinNumByPos: parsePhyPinNums(child(k, "phy")),
          });
        }
      }
      cache.packages.push({ name, lib, homo, cells });
      continue;
    }
    if (k.tag === "global") {
      const s = parseSymbol(k, fonts);
      cache.globals.set(s.name, s);
      continue;
    }
    if (k.tag === "port") {
      const s = parseSymbol(k, fonts);
      cache.ports.set(s.name, s);
      continue;
    }
    if (k.tag === "offpage") {
      const s = parseSymbol(k, fonts);
      cache.offpages.set(s.name, s);
      continue;
    }
    if (k.tag === "title") {
      const s = parseSymbol(k, fonts);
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

/** cell 名末段 section：`MCU-B` → B，`C-A` → A。 */
function cellSectionKey(name: string): string {
  const m = /(?:-|^)([A-Za-z]|[0-9]+)$/.exec(String(name || "").trim());
  return m ? m[1].toUpperCase() : "";
}

/** 多 cell 封装按 part `(dev B)` / KiUnit 选 section，不再永远用 cells[0]。 */
function pickPackageCell(pkg: PackageDef, part: SList): PackageCell {
  const cells = pkg.cells;
  if (!cells.length) {
    throw new Error("package has no cells: " + pkg.name);
  }
  if (cells.length === 1) return cells[0];
  const dev = (atomChild(part, "dev") || "").trim();
  if (dev) {
    const key = dev.toUpperCase();
    const byName = cells.find((c) => cellSectionKey(c.name) === key);
    if (byName) return byName;
    if (/^[A-Z]$/i.test(dev)) {
      const idx = key.charCodeAt(0) - 65;
      if (idx >= 0 && idx < cells.length) return cells[idx];
    }
    const n = Number(dev);
    if (Number.isInteger(n) && n >= 1 && n <= cells.length) return cells[n - 1];
  }
  const unit = Number(instAttrValue(part, "KiUnit"));
  if (Number.isInteger(unit) && unit >= 1 && unit <= cells.length) {
    return cells[unit - 1];
  }
  return cells[0];
}

function partNoConnectPos(part: SList): Set<number> {
  const out = new Set<number>();
  for (const pi of children(part, "portinst")) {
    if (numChild(pi, "nc", 0) !== 1) continue;
    const pos = numChild(pi, "pos", 0);
    if (pos) out.add(pos);
  }
  return out;
}

/** Jupiter2 PIN_CONNECT_OFFSET：noconnect X 半宽（设计 mil）。 */
const PIN_NC_OFFSET = 2.5;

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
  dark: boolean,
  pinNumByPos?: Map<number, string> | null,
  showPinNumbers?: boolean,
  noConnectPos?: Set<number> | null
): number {
  let title = refDes;
  if (!title || title.startsWith("$")) title = sym.name;
  const gid = beginGroup(page, "symbol", title, value, detail);
  const ink = theme.ink;
  const pinInk = theme.pin;
  const ncInk = theme.ncMark;
  const textInk = theme.text;

  for (const ln of sym.lines) {
    if (
      pushLine(
        page,
        mapLocal(ln.a, locX, locY, rot, mir),
        mapLocal(ln.b, locX, locY, rot, mir),
        adaptColor(ln.color, dark, ink),
        1.4
      )
    ) {
      tagLast(page, gid, "symbolBody");
    }
  }
  for (const r of sym.rects) {
    const a = mapLocal(r.a, locX, locY, rot, mir);
    const b = mapLocal(r.b, locX, locY, rot, mir);
    page.prims.push({
      kind: "rect",
      pts: [a, b],
      color: adaptColor(r.color, dark, ink),
      fillColor: r.fillColor
        ? adaptColor(r.fillColor, dark, r.fillColor)
        : undefined,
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
  const pinRows: SchPinRow[] = [];
  const drawPinNums =
    showPinNumbers != null ? !!showPinNumbers : !!sym.pinNumbersVisible;
  const pinFont = 7;
  for (const pin of sym.pins) {
    const a = mapLocal(pin.start, locX, locY, rot, mir);
    const b = mapLocal(pin.hot, locX, locY, rot, mir);
    if (pushLine(page, a, b, pinInk, 1.2)) {
      tagLast(page, gid, "symbolPin");
    }
    if (noConnectPos && noConnectPos.has(pin.pos)) {
      const o = PIN_NC_OFFSET;
      if (
        pushLine(
          page,
          { x: b.x - o, y: b.y - o },
          { x: b.x + o, y: b.y + o },
          ncInk,
          1.2
        )
      ) {
        tagLast(page, gid, "symbolPin");
      }
      if (
        pushLine(
          page,
          { x: b.x - o, y: b.y + o },
          { x: b.x + o, y: b.y - o },
          ncInk,
          1.2
        )
      ) {
        tagLast(page, gid, "symbolPin");
      }
    }
    pushConn(page, gid, b);
    const pinNumber = resolvePinNumber(pin, pinNumByPos);
    pinRows.push({
      number: pinNumber,
      name: pin.name || "",
      type: pinTypeLabel(pin.type),
      x: b.x,
      y: b.y,
      x0: a.x,
      y0: a.y,
      noConnect: !!(noConnectPos && noConnectPos.has(pin.pos)),
    });
    const side = pinOutwardSide(a, b);
    if (
      showPinNames &&
      pin.name &&
      pin.name.trim() &&
      pin.name !== "~" &&
      !pin.name.startsWith("$")
    ) {
      const namePose = pinNamePose(side, a, pin.name, pinFont);
      if (
        pushText(page, namePose.pos, pin.name, textInk, pinFont, {
          align: namePose.align,
          baseline: namePose.baseline,
          angle: namePose.angle,
        })
      ) {
        tagLast(page, gid, "symbolText");
      }
    }
    if (drawPinNums && pinNumber) {
      const numPose = pinNumberPose(side, a, b, pinNumber, pinFont);
      if (
        pushText(page, numPose.pos, pinNumber, textInk, pinFont, {
          align: numPose.align,
          baseline: numPose.baseline,
          angle: numPose.angle,
        })
      ) {
        tagLast(page, gid, "symbolText");
      }
    }
  }
  if (gid >= 0 && gid < page.groups.length && pinRows.length) {
    page.groups[gid].pins = pinRows;
  }
  for (const t of sym.texts) {
    if (
      !t.text.trim() ||
      t.text.startsWith("$") ||
      t.text.includes("TitleBlock")
    ) {
      continue;
    }
    // 略离线框的偏移在局部坐标里，才能随 rot 一起转。
    let anchor = t.at;
    if (t.baseline === "top") {
      anchor = {
        x: t.at.x + (!t.align || t.align === "left" ? 3 : 0),
        y: t.at.y + 2.5,
      };
    }
    const pos = mapLocal(anchor, locX, locY, rot, mir);
    if (
      pushText(page, pos, t.text, textInk, t.fontHt || 8, {
        align: t.align,
        baseline: t.baseline,
        angle: symbolTextAngle(rot, mir),
      })
    ) {
      tagLast(page, gid, "symbolText");
    }
  }
  for (const bm of sym.bitmaps) {
    const a = mapLocal(bm.a, locX, locY, rot, mir);
    const b = mapLocal(bm.b, locX, locY, rot, mir);
    page.prims.push({
      kind: "image",
      pts: [a, b],
      imageSrc: bm.src,
      groupId: gid,
      role: "symbolBody",
    });
    uniteBox(page, a);
    uniteBox(page, b);
  }
  if (refDes && !refDes.startsWith("$")) {
    let pos: Pt;
    if (sym.bbox) {
      pos = mapLocal(sym.bbox.a, locX, locY, rot, mir);
      pos = { x: pos.x + 4, y: pos.y - 6 };
    } else {
      pos = { x: locX + 4, y: flipY(locY) - 6 };
    }
    if (pushText(page, pos, refDes, textInk, 8)) {
      tagLast(page, gid, "symbolText");
    }
  }
  if (value && value.length <= 32) {
    let pos: Pt;
    if (sym.bbox) {
      pos = mapLocal(sym.bbox.b, locX, locY, rot, mir);
      pos = { x: pos.x + 4, y: pos.y + 10 };
    } else {
      pos = { x: locX + 4, y: flipY(locY) + 10 };
    }
    if (pushText(page, pos, value, textInk, 8)) {
      tagLast(page, gid, "symbolText");
    }
  }
  return gid;
}

function addWires(
  pageNode: SList,
  page: SchPageDto,
  theme: ThemeColors,
  dark: boolean,
  fonts: FontTable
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
      const wireId = numChild(w, "id", -1);
      if (wireId >= 0) page.groups[gid].refId = wireId;
      if (pushLine(page, a, b, theme.wire, bus ? 3 : 1.4)) {
        tagLast(page, gid, "wire");
      }
      pushConn(page, gid, a);
      pushConn(page, gid, b);
      for (const al of children(w, "alias")) {
        const name = atomChild(al, "nm") || "";
        if (!name || name.startsWith("$") || name === "~") continue;
        const loc = pointChild(al, "at") || pointChild(al, "loc");
        if (!loc) continue;
        const fontHt = resolveFontHt(
          al,
          fonts,
          pointChild(al, "bbmin"),
          pointChild(al, "bbmax"),
          7
        );
        const raw = colorChild(al, "c");
        const aliasInk = raw
          ? adaptColor(raw, dark, theme.alias)
          : theme.alias;
        if (
          pushText(
            page,
            pageTextPreviewFromFile(loc),
            name,
            aliasInk,
            fontHt,
            { align: "left", baseline: "bottom" }
          )
        ) {
          tagLast(page, gid, "wireAlias");
        }
      }
    }
    // bus 内嵌套 net
    for (const nested of children(net, "net")) emitNet(nested, false);
  };
  for (const net of children(pageNode, "net")) emitNet(net, false);
  for (const bus of children(pageNode, "bus")) emitNet(bus, true);
}

/** 点是否落在线段内部（不含端点，正交导线）。 */
function ptOnSegInterior(p: Pt, a: Pt, b: Pt, eps = 0.51): boolean {
  const x = Math.round(p.x);
  const y = Math.round(p.y);
  const ax = Math.round(a.x);
  const ay = Math.round(a.y);
  const bx = Math.round(b.x);
  const by = Math.round(b.y);
  if ((x === ax && y === ay) || (x === bx && y === by)) return false;
  if (ax === bx) {
    if (Math.abs(x - ax) > eps) return false;
    const lo = Math.min(ay, by);
    const hi = Math.max(ay, by);
    return y > lo && y < hi;
  }
  if (ay === by) {
    if (Math.abs(y - ay) > eps) return false;
    const lo = Math.min(ax, bx);
    const hi = Math.max(ax, bx);
    return x > lo && x < hi;
  }
  return false;
}

/**
 * 交点圆点：
 * - 三/四线端点重合（十字/丁字端点汇合）
 * - 或导线端点落在另一导线中段（T 接，放置走线跨到已有线上时）
 */
function addJunctions(page: SchPageDto, theme: ThemeColors) {
  const counts = new Map<string, { x: number; y: number; n: number; t: boolean }>();
  const countEnd = (pt: Pt) => {
    const x = Math.round(pt.x);
    const y = Math.round(pt.y);
    const key = x + "," + y;
    const hit = counts.get(key);
    if (hit) {
      hit.n += 1;
    } else {
      counts.set(key, { x, y, n: 1, t: false });
    }
  };
  const segs: { a: Pt; b: Pt }[] = [];
  for (const prim of page.prims) {
    if (!prim || prim.kind !== "line" || prim.role !== "wire") continue;
    const pts = prim.pts;
    if (!pts || pts.length < 2) continue;
    segs.push({ a: pts[0], b: pts[1] });
    countEnd(pts[0]);
    countEnd(pts[1]);
  }
  for (const s of segs) {
    for (const end of [s.a, s.b]) {
      for (const other of segs) {
        if (other === s) continue;
        if (!ptOnSegInterior(end, other.a, other.b)) continue;
        const x = Math.round(end.x);
        const y = Math.round(end.y);
        const key = x + "," + y;
        const hit = counts.get(key);
        if (hit) hit.t = true;
        else counts.set(key, { x, y, n: 1, t: true });
      }
    }
  }
  for (const hit of counts.values()) {
    if (!hit.t && hit.n !== 3 && hit.n !== 4) continue;
    page.prims.push({
      kind: "dot",
      pts: [{ x: hit.x, y: hit.y }],
      color: theme.wire,
      width: 2,
      filled: true,
      role: "junction",
    });
  }
}

/** 页级 lineinst/rectinst 等常在子表 `(line …)` 内携带几何。 */
function pageGfxBody(inst: SList, geomTag: string): SList {
  const nested = child(inst, geomTag);
  return nested || inst;
}

function addPageGfx(
  pageNode: SList,
  page: SchPageDto,
  theme: ThemeColors,
  dark: boolean,
  fonts: FontTable
) {
  for (const image of children(pageNode, "bitmapinst")) {
    const body = pageGfxBody(image, "bitmap");
    const min = pointChild(body, "min"), max = pointChild(body, "max");
    const data = atomChild(body, "b64");
    if (!min || !max || !data) continue;
    const a = { x: min.x, y: flipY(min.y) }, b = { x: max.x, y: flipY(max.y) };
    page.prims.push({ kind: "image", pts: [a, b], imageSrc: "data:image/png;base64," + data });
    uniteBox(page, a);
    uniteBox(page, b);
  }
  for (const ln of children(pageNode, "lineinst")) {
    const body = pageGfxBody(ln, "line");
    const a0 = pointChild(body, "start");
    const b0 = pointChild(body, "end");
    if (!a0 || !b0) continue;
    const lw = numChild(body, "lw", 1.2);
    pushLine(
      page,
      { x: a0.x, y: flipY(a0.y) },
      { x: b0.x, y: flipY(b0.y) },
      adaptColor(colorChild(body, "c"), dark, theme.pageInk),
      lw
    );
  }
  for (const r of children(pageNode, "rectinst")) {
    const body = pageGfxBody(r, "rect");
    const a0 = pointChild(body, "min");
    const b0 = pointChild(body, "max");
    if (!a0 || !b0) continue;
    const a = { x: a0.x, y: flipY(a0.y) };
    const b = { x: b0.x, y: flipY(b0.y) };
    const pageFill = colorChild(body, "fc");
    page.prims.push({
      kind: "rect",
      pts: [a, b],
      color: adaptColor(colorChild(body, "c"), dark, theme.pageInk),
      fillColor: pageFill ? adaptColor(pageFill, dark, pageFill) : undefined,
      width: numChild(body, "lw", 1.2),
      filled: numChild(body, "fs", 1) === 0,
    });
    uniteBox(page, a);
    uniteBox(page, b);
  }
  for (const el of children(pageNode, "ellipseinst")) {
    const body = pageGfxBody(el, "ellipse");
    const a0 = pointChild(body, "min");
    const b0 = pointChild(body, "max");
    if (!a0 || !b0) continue;
    const a = { x: a0.x, y: flipY(a0.y) };
    const b = { x: b0.x, y: flipY(b0.y) };
    page.prims.push({
      kind: "ellipse",
      pts: [a, b],
      color: adaptColor(colorChild(body, "c"), dark, theme.pageInk),
      width: numChild(body, "lw", 1.2),
      filled: numChild(body, "fs", 1) === 0,
    });
    uniteBox(page, a);
    uniteBox(page, b);
  }
  for (const ar of children(pageNode, "arcinst")) {
    const body = pageGfxBody(ar, "arc");
    const a0 = pointChild(body, "min");
    const b0 = pointChild(body, "max");
    if (!a0 || !b0) continue;
    const raw = ellipseArcPoints(
      a0,
      b0,
      pointChild(body, "start"),
      pointChild(body, "end")
    );
    const pts = raw.map((p) => ({ x: p.x, y: flipY(p.y) }));
    if (pts.length < 2) continue;
    page.prims.push({
      kind: "poly",
      pts,
      color: adaptColor(colorChild(body, "c"), dark, theme.pageInk),
      width: numChild(body, "lw", 1.2),
    });
    for (const p of pts) uniteBox(page, p);
  }
  for (const pl of children(pageNode, "polylineinst")) {
    const body = pageGfxBody(pl, "polyline");
    const ptsNode = child(body, "pts");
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
      color: adaptColor(colorChild(body, "c"), dark, theme.pageInk),
      width: numChild(body, "lw", 1.2),
    });
    for (const p of pts) uniteBox(page, p);
  }
  for (const t of children(pageNode, "textinst")) {
    const body = pageGfxBody(t, "text");
    const s = atomChild(body, "s") || "";
    if (!s || s.startsWith("$")) continue;
    const min = pointChild(body, "min");
    const max = pointChild(body, "max");
    const at = pointChild(body, "at");
    const anchor = textBoxTopLeftFile(min, max, at);
    if (!anchor) continue;
    const fontHt = resolveFontHt(body, fonts, min, max, 8);
    const boxed = !!(min && max);
    pushText(
      page,
      pageTextPreviewFromFile(anchor),
      s,
      adaptColor(colorChild(body, "c"), dark, theme.text),
      fontHt,
      {
        align: boxed ? "left" : tjToAlign(numChild(body, "tj", 0)),
        baseline: boxed ? "top" : "alphabetic",
      }
    );
  }
}

function addParts(
  pageNode: SList,
  cache: DesignCache,
  page: SchPageDto,
  theme: ThemeColors,
  dark: boolean,
  fonts: FontTable
) {
  for (const part of children(pageNode, "part")) {
    const pkgName = atomChild(part, "pkg") || "";
    const lib = atomChild(part, "lib") || "";
    const at = pointChild(part, "at");
    if (!at || !pkgName) continue;
    const pkg = findPackage(cache, pkgName, lib);
    if (!pkg || !pkg.cells.length) continue;
    const cell = pickPackageCell(pkg, part);
    const ref = atomChild(part, "ref") || listName(part) || "";
    const value = atomChild(part, "value") || "";
    const rot = numChild(part, "rot", 0);
    const mir = numChild(part, "mirror", 0);
    const disp = parsePartDisplay(part, ref, value, fonts);
    const gid = addSymbol(
      page,
      cell.nview,
      at.x,
      at.y,
      rot,
      mir,
      disp.showRef && !disp.refOff ? ref : "",
      disp.showVal && !disp.valOff ? value : "",
      pkgName,
      cell.nview.pinNamesVisible,
      theme,
      dark,
      cell.pinNumByPos,
      cell.nview.pinNumbersVisible,
      partNoConnectPos(part)
    );
    const propAngle = symbolTextAngle(rot, mir);
    if (disp.showRef && disp.refOff && ref) {
      const pos = partPropPreview(at, disp.refOff, rot, mir);
      if (
        pushText(page, pos, ref, theme.text, disp.refFontHt, {
          align: "left",
          baseline: "top",
          angle: propAngle,
        })
      ) {
        tagLast(page, gid, "symbolText");
      }
    }
    if (disp.showVal && disp.valOff && value) {
      const pos = partPropPreview(at, disp.valOff, rot, mir);
      if (
        pushText(page, pos, value, theme.text, disp.valFontHt, {
          align: "left",
          baseline: "top",
          angle: propAngle,
        })
      ) {
        tagLast(page, gid, "symbolText");
      }
    }
  const extraAttrs = child(part, "attrs");
  if (extraAttrs) {
    for (const aNode of extraAttrs.kids) {
      if (!isList(aNode) || aNode.tag !== "attr") continue;
      const name = typeof aNode.kids[0] === "string" ? String(aNode.kids[0]) : "";
      if (
        !name ||
        name === "Part Reference" ||
        name === "Reference" ||
        name === "Value"
      ) {
        continue;
      }
      const dt = numChild(aNode, "dt", 0);
      if (dt === 0) continue;
      const off = pointChild(aNode, "at");
      if (!off) continue;
      const s =
        typeof aNode.kids[1] === "string" ? String(aNode.kids[1]).trim() : "";
      if (!s || s.startsWith("$")) continue;
      let label = s;
      if (label.length > 42) label = label.slice(0, 39) + "...";
      const pos = partPropPreview(at, off, rot, mir);
      const fontHt = resolveFontHt(aNode, fonts, null, null, 8);
      if (
        pushText(page, pos, label, theme.text, fontHt, {
          align: "left",
          baseline: "top",
          angle: propAngle,
        })
      ) {
        tagLast(page, gid, "symbolText");
      }
    }
  }
    const partGuid = numChild(part, "guid", -1);
    if (gid >= 0 && gid < page.groups.length) {
      if (partGuid >= 0) page.groups[gid].refId = partGuid;
      if (disp.showRef && ref) page.groups[gid].title = ref;
      if (disp.showVal && value) page.groups[gid].value = value;
      if (!page.groups[gid].value && value) page.groups[gid].value = value;
      if (!page.groups[gid].detail) page.groups[gid].detail = pkgName;
      const propRows: { key: string; value: string }[] = [];
      const pushProp = (key: string, val: string) => {
        if (!key || !val) return;
        propRows.push({ key, value: val });
      };
      pushProp("名称", pkgName || value || ref);
      pushProp("值", value || pkgName);
      pushProp("位号", ref);
      pushProp("PCB封装", pkgName);
      const attrs = child(part, "attrs");
      if (attrs) {
        for (const aNode of attrs.kids) {
          if (!isList(aNode) || aNode.tag !== "attr") continue;
          const key = typeof aNode.kids[0] === "string" ? String(aNode.kids[0]).trim() : "";
          const val = typeof aNode.kids[1] === "string" ? String(aNode.kids[1]).trim() : "";
          if (!key || !val) continue;
          if (key === "Part Reference" || key === "Value") continue;
          pushProp(key, val);
        }
      }
      page.groups[gid].props = propRows;
    }
  }
}

/** 实例 attrs 里某个属性的显示文本。空值或非 atom 返回空串。 */
function instAttrValue(inst: SList, key: string): string {
  const attrs = child(inst, "attrs");
  if (!attrs) return "";
  for (const aNode of attrs.kids) {
    if (!isList(aNode) || aNode.tag !== "attr") continue;
    const k = typeof aNode.kids[0] === "string" ? String(aNode.kids[0]).trim() : "";
    if (k !== key) continue;
    return typeof aNode.kids[1] === "string" ? aNode.kids[1].trim() : "";
  }
  return "";
}

/**
 * titleblk / global / port 的 attr(at) 为页面绝对坐标（§1.4）；
 * 仅投影 dt≠0 且有非空值的显示项。
 */
function addAbsAttrs(
  page: SchPageDto,
  inst: SList,
  gid: number,
  theme: ThemeColors,
  dark: boolean,
  fonts: FontTable,
  /** 透明/缺省 attr 色时的回退（offpage Name → offPageName） */
  fallbackInk: string
) {
  const attrs = child(inst, "attrs");
  if (!attrs) return;
  for (const aNode of attrs.kids) {
    if (!isList(aNode) || aNode.tag !== "attr") continue;
    const dt = numChild(aNode, "dt", 0);
    if (dt === 0) continue;
    const loc = pointChild(aNode, "at");
    if (!loc) continue;
    // 值：第二个 kid 为 atom；空值不画（勿回退成属性名）
    const val = typeof aNode.kids[1] === "string" ? aNode.kids[1].trim() : "";
    if (!val) continue;
    const cNode = child(aNode, "c");
    const alpha =
      cNode && cNode.kids.length >= 4 ? Number(cNode.kids[3]) : 1;
    const raw = colorChild(aNode, "c");
    const ink =
      !raw || (Number.isFinite(alpha) && alpha === 0)
        ? fallbackInk
        : adaptColor(raw, dark, fallbackInk);
    const fontHt = resolveFontHt(aNode, fonts, null, null, 10);
    if (
      pushText(
        page,
        pageTextPreviewFromFile(loc),
        val,
        ink,
        fontHt,
        { align: "left", baseline: "top" }
      )
    ) {
      tagLast(page, gid, "symbolText");
    }
  }
}

function addSymbolInsts(
  pageNode: SList,
  cache: DesignCache,
  page: SchPageDto,
  theme: ThemeColors,
  dark: boolean,
  fonts: FontTable
) {
  const draw = (
    inst: SList,
    map: Map<string, SymGeom>,
    kind: "power" | "offpage" | "port" | "title",
    absAttrs: boolean
  ) => {
    const isPower = kind === "power";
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
    const gid = addSymbol(
      page,
      sym,
      at.x,
      at.y,
      numChild(inst, "rot", 0),
      numChild(inst, "mirror", 0),
      // 有绝对 attrs 时勿再在默认位置重复打位号
      absAttrs ? "" : label,
      "",
      sym.name,
      false,
      theme,
      dark
    );
    if (gid >= 0 && gid < page.groups.length) {
      page.groups[gid].symbolKind = kind;
      if (isPower) page.groups[gid].power = true;
      // 常规「名称」是实例 attr Name（显示名，如 gnd、+3V3），不是 (sym) 定义名。
      const shown = instAttrValue(inst, "Name");
      if (shown) page.groups[gid].props = [{ key: "名称", value: shown }];
    }
    const instGuid = numChild(inst, "guid", -1);
    if (instGuid >= 0 && gid >= 0 && gid < page.groups.length) {
      page.groups[gid].refId = instGuid;
    }
    if (absAttrs) {
      const nameInk =
        kind === "offpage"
          ? theme.offPageName
          : kind === "port"
            ? theme.offPageName
            : theme.text;
      addAbsAttrs(page, inst, gid, theme, dark, fonts, nameInk);
    }
  };
  for (const g of children(pageNode, "global")) {
    draw(g, cache.globals, "power", true);
  }
  for (const p of children(pageNode, "port")) {
    draw(p, cache.ports, "port", true);
  }
  for (const o of children(pageNode, "offpage")) {
    draw(o, cache.offpages, "offpage", true);
  }
  // titleblk 内嵌 syminst（§8.5）；attr 为页绝对坐标
  for (const t of children(pageNode, "titleblk")) {
    const inst = child(t, "syminst");
    if (inst) draw(inst, cache.titles, "title", true);
  }
}

/** schem_block_pin::SetLocation：GRIDSPACE*0.4 与 *1.2。 */
const BLOCK_PIN_HALF = 4;
const BLOCK_PIN_LEN = 12;

type BlockPinEdge = "L" | "R" | "T" | "B";
type BlockPinKind = "in" | "out" | "bi" | "passive";

/** HQSch portinst type 与 Vx_baseHeadFile.h 的 PIN_* 一致。 */
function blockPinKind(type: number): BlockPinKind {
  if (type === 1) return "bi";
  if (type === 0) return "in";
  if (type === 4 || type === 7) return "passive";
  return "out";
}

/**
 * 引脚外接矩形，文件坐标 Y 向上。
 * L/R 沿边向块内伸出；T 是较小 Y（SetLocation 的 TOP），B 是较大 Y。
 */
function blockPinBox(edge: BlockPinEdge, x: number, y: number) {
  if (edge === "L") {
    return { l: x, r: x + BLOCK_PIN_LEN, b: y - BLOCK_PIN_HALF, t: y + BLOCK_PIN_HALF };
  }
  if (edge === "R") {
    return { l: x - BLOCK_PIN_LEN, r: x, b: y - BLOCK_PIN_HALF, t: y + BLOCK_PIN_HALF };
  }
  if (edge === "T") {
    return { l: x - BLOCK_PIN_HALF, r: x + BLOCK_PIN_HALF, b: y, t: y + BLOCK_PIN_LEN };
  }
  return { l: x - BLOCK_PIN_HALF, r: x + BLOCK_PIN_HALF, b: y - BLOCK_PIN_LEN, t: y };
}

/** schem_block_pin 的 DrawInput/Output/Bidirectional/Passive，顶点为文件坐标。 */
function blockPinFilePts(
  edge: BlockPinEdge,
  x: number,
  y: number,
  kind: BlockPinKind
): Pt[] {
  const box = blockPinBox(edge, x, y);
  const l = box.l;
  const r = box.r;
  const b = box.b;
  const t = box.t;
  const w = r - l;
  const h = t - b;
  const midX = l + w / 2;
  const midY = b + h / 2;
  const lr = edge === "L" || edge === "R";
  if (kind === "passive") {
    return [
      { x: l, y: b },
      { x: r, y: b },
      { x: r, y: t },
      { x: l, y: t },
    ];
  }
  if (kind === "bi") {
    if (lr) {
      return [
        { x: l, y: midY },
        { x: l + w / 3, y: b },
        { x: l + (2 * w) / 3, y: b },
        { x: r, y: midY },
        { x: l + (2 * w) / 3, y: t },
        { x: l + w / 3, y: t },
      ];
    }
    return [
      { x: midX, y: b },
      { x: l, y: b + h / 3 },
      { x: r, y: b + h / 3 },
      { x: midX, y: t },
      { x: r, y: b + (2 * h) / 3 },
      { x: l, y: b + (2 * h) / 3 },
    ];
  }
  if (kind === "in") {
    if (lr) {
      return [
        { x: l, y: b },
        { x: l + (2 * w) / 3, y: b },
        { x: r, y: midY },
        { x: l + (2 * w) / 3, y: t },
        { x: l, y: t },
      ];
    }
    return [
      { x: l, y: b },
      { x: l, y: b + (2 * h) / 3 },
      { x: midX, y: t },
      { x: r, y: b + (2 * h) / 3 },
      { x: r, y: b },
    ];
  }
  if (lr) {
    return [
      { x: r, y: b },
      { x: l + w / 3, y: b },
      { x: l, y: midY },
      { x: l + w / 3, y: t },
      { x: r, y: t },
    ];
  }
  return [
    { x: l, y: t },
    { x: l, y: b + h / 3 },
    { x: midX, y: b },
    { x: r, y: b + h / 3 },
    { x: r, y: t },
  ];
}

/**
 * 层次块 drawn：方框 + portinst 电气形状/名（hot 为页绝对坐标）。
 * 属性 at 在角度 0 时是文字框左上角（Y 向上的较大 Y）。
 */
function addDrawn(
  pageNode: SList,
  page: SchPageDto,
  theme: ThemeColors,
  dark: boolean,
  fonts: FontTable
) {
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
    if (gid >= 0 && gid < page.groups.length) {
      const g = page.groups[gid];
      const drawnGuid = numChild(drawn, "guid", -1);
      if (drawnGuid >= 0) g.refId = drawnGuid;
      g.symbolKind = "block";
      const propRows: { key: string; value: string }[] = [];
      const cite = atomChild(drawn, "ref") || atomChild(drawn, "nm") || "";
      if (cite) propRows.push({ key: "引用", value: cite });
      if (value) propRows.push({ key: "值", value });
      if (detail) propRows.push({ key: "原理图名称", value: detail });
      g.props = propRows;
    }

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
      const edgeDist = Math.min(dl, dr, db, dt);
      const edge: BlockPinEdge =
        edgeDist === dl ? "L" : edgeDist === dr ? "R" : edgeDist === db ? "T" : "B";
      const kind = blockPinKind(numChild(pi, "type", 0));
      const p0 = { x: hot.x, y: flipY(hot.y) };
      const filePts = blockPinFilePts(edge, hot.x, hot.y, kind);
      const polyPts = filePts.map((p) => ({ x: p.x, y: flipY(p.y) }));
      page.prims.push({
        kind: "poly",
        pts: polyPts,
        color: ink,
        width: 1,
        filled: true,
        closed: true,
        groupId: gid,
        role: "symbolPin",
      });
      for (const p of polyPts) uniteBox(page, p);
      pushConn(page, gid, p0);
      const pos = numChild(pi, "pos", 0);
      const pinType =
        kind === "in"
          ? "input"
          : kind === "out"
            ? "output"
            : kind === "bi"
              ? "bidirectional"
              : numChild(pi, "type", 0) === 7
                ? "power"
                : "passive";
      if (!page.groups[gid].pins) page.groups[gid].pins = [];
      page.groups[gid].pins!.push({
        number: String(pos),
        name,
        type: pinType,
        x: p0.x,
        y: p0.y,
        x0: p0.x,
        y0: p0.y,
      });
      if (name && name.trim() && name !== "~" && !name.startsWith("$")) {
        // DrawPinName：名字贴在引脚框内侧，顶边比热点高半个引脚加 1。
        let namePos: Pt = p0;
        let nameAlign: SchTextAlign = "left";
        const nameTop = hot.y + BLOCK_PIN_HALF + 1;
        if (edge === "L") {
          namePos = { x: hot.x + BLOCK_PIN_LEN + 2, y: flipY(nameTop) };
          nameAlign = "left";
        } else if (edge === "R") {
          namePos = { x: hot.x - BLOCK_PIN_LEN - 2, y: flipY(nameTop) };
          nameAlign = "right";
        } else if (edge === "T") {
          namePos = { x: hot.x, y: flipY(hot.y + BLOCK_PIN_LEN + 2) };
          nameAlign = "center";
        } else {
          namePos = { x: hot.x, y: flipY(hot.y - BLOCK_PIN_LEN - 2) };
          nameAlign = "center";
        }
        if (
          pushText(page, namePos, name, theme.text, 8, {
            align: nameAlign,
            baseline: "top",
          })
        ) {
          tagLast(page, gid, "symbolText");
        }
      }
    }

    // Reference / Value：drawn 的 attr(at) 为页绝对坐标；dt 缺省 0 = 不显示
    let refAt: Pt | null = null;
    let valAt: Pt | null = null;
    let refFont = 8;
    let valFont = 8;
    let refColor = theme.text;
    let valColor = theme.text;
    let showRef = !!ref && !ref.startsWith("$");
    let showVal = !!value && value.length <= 48;
    const attrs = child(drawn, "attrs");
    if (attrs) {
      for (const aNode of attrs.kids) {
        if (!isList(aNode) || aNode.tag !== "attr") continue;
        const an = typeof aNode.kids[0] === "string" ? aNode.kids[0] : "";
        const hasDisp = !!(
          child(aNode, "at") ||
          child(aNode, "dt") ||
          child(aNode, "fid")
        );
        if (!hasDisp) continue;
        const dt = numChild(aNode, "dt", 0);
        const loc = pointChild(aNode, "at");
        const fontHt = resolveFontHt(aNode, fonts, null, null, 8);
        const color = adaptColor(colorChild(aNode, "c"), dark, theme.text);
        if (an === "Reference" || an === "Part Reference") {
          showRef = dt !== 0 && !!ref;
          refFont = fontHt;
          refColor = color;
          if (loc) refAt = { x: loc.x, y: flipY(loc.y) };
        } else if (an === "Value") {
          showVal = dt !== 0 && !!value && value.length <= 48;
          valFont = fontHt;
          valColor = color;
          if (loc) valAt = { x: loc.x, y: flipY(loc.y) };
        }
      }
    }
    if (showRef && ref) {
      const pos = refAt || {
        x: (x0 + x1) / 2,
        y: flipY(y1) - refFont,
      };
      if (
        pushText(page, pos, ref, refColor, refFont, {
          align: "left",
          baseline: "top",
        })
      ) {
        tagLast(page, gid, "symbolText");
      }
    }
    if (showVal && value) {
      const pos = valAt || {
        x: (x0 + x1) / 2,
        y: flipY(y0),
      };
      if (
        pushText(page, pos, value, valColor, valFont, {
          align: "left",
          baseline: "top",
        })
      ) {
        tagLast(page, gid, "symbolText");
      }
    }
  }
}

function pageIndexKey(sch: string, page: string, occPath: string): string {
  return `${sch}/${page}@${occPath}`;
}

function formatNavTitle(sch: string, page: string, occPath: string): string {
  if (!occPath || occPath === "/") return `${sch}/${page}`;
  return `${sch}(${occPath})/${page}`;
}

function clonePageDto(src: SchPageDto): SchPageDto {
  return JSON.parse(JSON.stringify(src)) as SchPageDto;
}

function findOccNode(pageNode: SList, occPath: string): SList | null {
  const occs = children(pageNode, "occ");
  for (const occ of occs) {
    const name = listName(occ);
    if (name === occPath) return occ;
  }
  if (occPath === "/" || occPath === "") {
    for (const occ of occs) {
      const name = listName(occ);
      if (name === "" || name === "/") return occ;
    }
  }
  return null;
}

function parseOccAttrMap(instNode: SList): Map<string, string> {
  const m = new Map<string, string>();
  const attrs = child(instNode, "attrs");
  if (!attrs) return m;
  for (const k of attrs.kids) {
    if (!isList(k) || k.tag !== "attr") continue;
    const name = typeof k.kids[0] === "string" ? k.kids[0] : "";
    const val =
      k.kids.length > 1 && typeof k.kids[1] === "string" ? k.kids[1] : "";
    if (name) m.set(name, val);
  }
  return m;
}

type OccInstDelta = {
  refId: number;
  attrs: Map<string, string>;
  ports: { key: string; port: string }[];
};

function collectPortOccFrom(occInst: SList): { key: string; port: string }[] {
  const ports: { key: string; port: string }[] = [];
  for (const pk of occInst.kids) {
    if (!isList(pk) || pk.tag !== "portocc") continue;
    const key = atomChild(pk, "key") || "";
    let port = atomChild(pk, "port") ?? "";
    if (port === " ") port = "";
    if (key) ports.push({ key, port });
  }
  return ports;
}

/** 对齐 CommonFuc::ReadOccurrence：instocc / titleocc / powerocc / offpageocc。 */
function collectOccInstDeltas(occNode: SList, out: OccInstDelta[]) {
  const walk = (list: SList) => {
    for (const k of list.kids) {
      if (!isList(k)) continue;
      const tag = k.tag;
      if (
        tag === "instocc" ||
        tag === "titleocc" ||
        tag === "powerocc" ||
        tag === "offpageocc"
      ) {
        const refId = numChild(k, "refid", -1);
        if (refId >= 0) {
          out.push({
            refId,
            attrs: parseOccAttrMap(k),
            ports: collectPortOccFrom(k),
          });
        }
        if (tag === "instocc") walk(k);
      }
    }
  };
  walk(occNode);
}

function patchGroupText(
  page: SchPageDto,
  groupId: number,
  oldText: string,
  newText: string,
  role: SchPrimRole = "symbolText"
) {
  if (!oldText || oldText === newText) return;
  for (const p of page.prims) {
    if (
      p.groupId === groupId &&
      p.kind === "text" &&
      (!p.role || p.role === role) &&
      p.text === oldText
    ) {
      p.text = newText;
    }
  }
}

function patchPropRow(g: SchSelGroup, key: string, val: string) {
  if (!key) return;
  if (!g.props) g.props = [];
  const row = g.props.find((r) => r.key === key);
  if (row) row.value = val;
  else g.props.push({ key, value: val });
}

function normOccRef(attrs: Map<string, string>): string | undefined {
  const pr = attrs.get("Part Reference");
  if (pr != null && pr !== "") return pr;
  const ref = attrs.get("Reference");
  if (ref != null && ref !== "") return ref;
  return undefined;
}

function applyUserPropsToGroup(
  page: SchPageDto,
  g: SchSelGroup,
  attrs: Map<string, string>
) {
  if (!attrs.size) return;
  const oldTitle = g.title || "";
  const oldVal = g.value || "";
  const refVal = normOccRef(attrs);
  const valAttr = attrs.get("Value");
  if (refVal !== undefined) {
    g.title = refVal;
    patchGroupText(page, g.id, oldTitle, refVal);
    patchPropRow(g, "位号", refVal);
  }
  if (valAttr !== undefined && valAttr !== "") {
    g.value = valAttr;
    patchGroupText(page, g.id, oldVal, valAttr);
    patchPropRow(g, "值", valAttr);
  }
  for (const [key, val] of attrs) {
    if (key === "Part Reference" || key === "Reference" || key === "Value") {
      continue;
    }
    if (!val) continue;
    const row = g.props?.find((r) => r.key === key);
    const oldDisplay = row?.value;
    patchPropRow(g, key, val);
    if (oldDisplay && oldDisplay !== val) {
      patchGroupText(page, g.id, oldDisplay, val);
    }
  }
}

function applyPortOccToGroup(
  page: SchPageDto,
  g: SchSelGroup,
  ports: { key: string; port: string }[]
) {
  if (!ports.length || !g.pins?.length) return;
  const pins = g.pins;
  const allKeyZero = ports.every((p) => p.key === "0" || p.key === "");
  if (allKeyZero && ports.length === pins.length) {
    ports.forEach((po, i) => {
      const pin = pins[i];
      if (!pin) return;
      const oldName = pin.name || "";
      if (po.port !== oldName) {
        pin.name = po.port;
        if (po.port) patchGroupText(page, g.id, oldName, po.port);
        else if (oldName) patchGroupText(page, g.id, oldName, "");
      }
    });
    return;
  }
  for (const { key, port } of ports) {
    if (!key) continue;
    const pin = pins.find(
      (p) => p.number === key || p.number === String(Number(key))
    );
    if (!pin) continue;
    const oldName = pin.name || "";
    if (port !== oldName) {
      pin.name = port;
      if (port) patchGroupText(page, g.id, oldName, port);
      else if (oldName) patchGroupText(page, g.id, oldName, "");
    }
  }
}

/**
 * 页内 `(occ …)`：对齐 Jupiter ReadOccurrence（part/drawn/symbol/titleblk 用户属性 + 块/元件 portocc）。
 */
function applyOccurrence(page: SchPageDto, occNode: SList) {
  const wires = new Map(page.groups.filter(g => g.kind === "wire").map(g => [g.refId, g]));
  for (const net of children(occNode, "netocc")) {
    const group = wires.get(numChild(net, "refid", -1));
    const name = atomChild(net, "nm");
    if (group && name) group.title = name;
  }
  const deltas: OccInstDelta[] = [];
  collectOccInstDeltas(occNode, deltas);
  for (const { refId, attrs, ports } of deltas) {
    const g = page.groups.find((x) => x.refId === refId);
    if (!g) continue;
    applyUserPropsToGroup(page, g, attrs);
    applyPortOccToGroup(page, g, ports);
  }
}

type OccView = { sch: string; page: string; occPath: string };

function collectOccViews(
  schMap: Map<string, SList>,
  schName: string,
  occPath: string,
  out: OccView[]
) {
  const schNode = schMap.get(schName);
  if (!schNode) return;
  for (const pg of children(schNode, "page")) {
    const pageName = listName(pg) || "PAGE1";
    out.push({ sch: schName, page: pageName, occPath });
    for (const drawn of children(pg, "drawn")) {
      if (!isHierarchyDrawn(drawn)) continue;
      const cview = atomChild(drawn, "cview") || "";
      const ref = atomChild(drawn, "ref") || atomChild(drawn, "nm") || cview;
      const childOcc = occPath === "/" ? `/${ref}` : `${occPath}/${ref}`;
      collectOccViews(schMap, cview, childOcc, out);
    }
  }
}

/** 全部层次块 cview。被指向的原理图留在引用页下，不提到文档根。 */
function referencedSchematicNames(schMap: Map<string, SList>): Set<string> {
  const names = new Set<string>();
  for (const schNode of schMap.values()) {
    for (const pg of children(schNode, "page")) {
      for (const drawn of children(pg, "drawn")) {
        if (!isHierarchyDrawn(drawn)) continue;
        const cview = atomChild(drawn, "cview") || "";
        if (cview) names.add(cview);
      }
    }
  }
  return names;
}

function appendOccPages(
  views: OccView[],
  baseByKey: Map<string, SchPageDto>,
  pageNodeByKey: Map<string, SList>,
  pages: SchPageDto[],
  pageIndexByKey: Map<string, number>
) {
  for (const v of views) {
    const indexKey = pageIndexKey(v.sch, v.page, v.occPath);
    if (pageIndexByKey.has(indexKey)) continue;
    const baseKey = `${v.sch}/${v.page}`;
    const base = baseByKey.get(baseKey);
    const pgNode = pageNodeByKey.get(baseKey);
    if (!base || !pgNode) continue;
    const dto = clonePageDto(base);
    const occNode = findOccNode(pgNode, v.occPath);
    if (occNode) applyOccurrence(dto, occNode);
    dto.baseKey = baseKey;
    dto.occPath = v.occPath;
    dto.navTitle = formatNavTitle(v.sch, v.page, v.occPath);
    dto.title = baseKey;
    const idx = pages.length;
    pages.push(dto);
    pageIndexByKey.set(indexKey, idx);
  }
}

/** 层次块 drawn：cview 引用子原理图，occ 路径用 ref 拼接（对齐 insertSchemWhenSubModule）。 */
function isHierarchyDrawn(drawn: SList): boolean {
  const clib = atomChild(drawn, "clib") || "";
  if (clib) return false;
  const cview = atomChild(drawn, "cview") || "";
  if (!cview) return false;
  return numChild(drawn, "cvtype", 0) === 1;
}

function buildOccSchNode(
  schMap: Map<string, SList>,
  pageIndexByKey: Map<string, number>,
  schName: string,
  occPath: string
): SchNavTreeNode | null {
  const schNode = schMap.get(schName);
  if (!schNode) return null;
  const title = occPath === "/" ? schName : `${schName}(${occPath})`;
  const out: SchNavTreeNode = { kind: "sch", title, children: [] };
  for (const pg of children(schNode, "page")) {
    const pageName = listName(pg) || "PAGE1";
    const key = pageIndexKey(schName, pageName, occPath);
    const pageIndex = pageIndexByKey.get(key);
    const pageNav: SchNavTreeNode = {
      kind: "page",
      title: pageName,
      occPath,
      pageIndex,
    };
    const pageKids: SchNavTreeNode[] = [];
    for (const drawn of children(pg, "drawn")) {
      if (!isHierarchyDrawn(drawn)) continue;
      const cview = atomChild(drawn, "cview") || "";
      const ref = atomChild(drawn, "ref") || atomChild(drawn, "nm") || cview;
      const childOcc =
        occPath === "/" ? `/${ref}` : `${occPath}/${ref}`;
      const sub = buildOccSchNode(schMap, pageIndexByKey, cview, childOcc);
      if (sub) pageKids.push(sub);
    }
    if (pageKids.length) pageNav.children = pageKids;
    out.children!.push(pageNav);
  }
  return out;
}

function buildOccNavTree(
  root: SList,
  pageIndexByKey: Map<string, number>
): { rootSchematic: string; navTree: SchNavTreeNode } | null {
  const rootSchName = atomChild(root, "root") || "";
  if (!rootSchName) return null;
  const schMap = new Map<string, SList>();
  for (const sch of children(root, "schematic")) {
    const name = listName(sch);
    if (name) schMap.set(name, sch);
  }
  const navTree = buildOccSchNode(schMap, pageIndexByKey, rootSchName, "/");
  if (!navTree) return null;
  return { rootSchematic: rootSchName, navTree };
}

const PAGE_TOP = 1400;

/** 分区区号。字母为 A 起；ascending 为假时从另一端数。 */
function zoneLabels(count: number, letters: boolean, ascending: boolean): string[] {
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    out.push(letters ? String.fromCharCode(65 + (i % 26)) : String(i + 1));
  }
  if (!ascending) out.reverse();
  return out;
}

/**
 * sizeinfo → 画布页框。画布单位 10mil；页顶锚在 1400。
 * 标尺宽 hw/vw 为毫米，换算与 setRuleWidth(mm/25.4*100) 一致。
 */
function readPageFrame(pageNode: SList): SchPageDto["frame"] {
  const info = child(pageNode, "sizeinfo");
  if (!info) return undefined;
  const metric = numChild(info, "metric", 0);
  const sw = numChild(info, "w", 0);
  const sh = numChild(info, "h", 0);
  if (!(sw > 0) || !(sh > 0)) return undefined;
  const mmPerStored = metric ? 0.001 : 0.0254;
  const pageW = Math.trunc((sw * mmPerStored) / 0.254);
  const pageH = Math.trunc((sh * mmPerStored) / 0.254);
  if (pageW <= 0 || pageH <= 0) return undefined;
  const hCount = Math.max(0, numChild(pageNode, "hcnt", 0));
  const vCount = Math.max(0, numChild(pageNode, "vcnt", 0));
  return {
    x: 0,
    y: -PAGE_TOP,
    w: pageW,
    h: pageH,
    border: numChild(pageNode, "bdvis", 1) !== 0,
    zones: numChild(pageNode, "gridvis", 1) !== 0,
    hCount,
    vCount,
    hBand: Math.max(0, Math.round((numChild(pageNode, "hw", 0) * 100) / 25.4)),
    vBand: Math.max(0, Math.round((numChild(pageNode, "vw", 0) * 100) / 25.4)),
    hLabels:
      numChild(pageNode, "hvis", 1) === 0
        ? []
        : zoneLabels(hCount, numChild(pageNode, "hchar", 0) !== 0, numChild(pageNode, "hasc", 0) === 0),
    vLabels:
      numChild(pageNode, "vvis", 1) === 0
        ? []
        : zoneLabels(vCount, numChild(pageNode, "vchar", 0) !== 0, numChild(pageNode, "vasc", 0) === 0),
  };
}

function projectPage(
  pageNode: SList,
  cache: DesignCache,
  title: string,
  theme: ThemeColors,
  dark: boolean,
  fonts: FontTable
): SchPageDto {
  const page = emptyPage(title || listName(pageNode) || "PAGE");
  page.frame = readPageFrame(pageNode);
  addPageGfx(pageNode, page, theme, dark, fonts);
  addWires(pageNode, page, theme, dark, fonts);
  addParts(pageNode, cache, page, theme, dark, fonts);
  addDrawn(pageNode, page, theme, dark, fonts);
  addSymbolInsts(pageNode, cache, page, theme, dark, fonts);
  addJunctions(page, theme);
  const frame = page.frame;
  if (frame && frame.border) {
    uniteBox(page, { x: frame.x, y: frame.y });
    uniteBox(page, { x: frame.x + frame.w, y: frame.y + frame.h });
  }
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
  const raw = readSchText(abs);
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
  const fonts = parseFontTable(root);
  const cache = parseCache(child(root, "cache"), fonts);
  const schMap = new Map<string, SList>();
  for (const sch of children(root, "schematic")) {
    const name = listName(sch);
    if (name) schMap.set(name, sch);
  }
  const baseByKey = new Map<string, SchPageDto>();
  const pageNodeByKey = new Map<string, SList>();
  for (const [schName, schNode] of schMap) {
    for (const pg of children(schNode, "page")) {
      const pageName = listName(pg) || "PAGE1";
      const baseKey = `${schName}/${pageName}`;
      const dto = projectPage(pg, cache, baseKey, theme, dark, fonts);
      if (!dto.box && !dto.prims.length) continue;
      baseByKey.set(baseKey, dto);
      pageNodeByKey.set(baseKey, pg);
    }
  }
  const rootSchName = atomChild(root, "root") || "";
  const pages: SchPageDto[] = [];
  const pageIndexByKey = new Map<string, number>();
  const navSiblings: SchNavTreeNode[] = [];
  if (rootSchName && schMap.has(rootSchName)) {
    const views: OccView[] = [];
    collectOccViews(schMap, rootSchName, "/", views);
    appendOccPages(views, baseByKey, pageNodeByKey, pages, pageIndexByKey);
    const referenced = referencedSchematicNames(schMap);
    for (const name of schMap.keys()) {
      if (name === rootSchName || referenced.has(name)) continue;
      const extra: OccView[] = [];
      collectOccViews(schMap, name, "/", extra);
      appendOccPages(extra, baseByKey, pageNodeByKey, pages, pageIndexByKey);
      const node = buildOccSchNode(schMap, pageIndexByKey, name, "/");
      if (node) navSiblings.push(node);
    }
  } else {
    for (const dto of baseByKey.values()) {
      const idx = pages.length;
      pages.push(dto);
      pageIndexByKey.set(dto.title, idx);
    }
  }
  if (!pages.length) {
    throw new Error("HQSch has no drawable pages: " + abs);
  }
  const draft = currentSchDocument(abs);
  if (draft?.dirty) {
    for (const page of pages) page.dirty = draft.dirtyPages.has(page.baseKey || page.title);
  }
  const occNav = buildOccNavTree(root, pageIndexByKey);
  return {
    dirty: draft?.dirty,
    fmt: "sch-dto-1",
    version: version || 4,
    path: abs,
    theme: dark ? "dark" : "light",
    pageCount: pages.length,
    pages,
    rootSchematic: occNav?.rootSchematic,
    navTree: occNav?.navTree,
    navSiblings: navSiblings.length ? navSiblings : undefined,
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
