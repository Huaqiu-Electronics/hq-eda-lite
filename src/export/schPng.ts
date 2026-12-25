/**
 * HQSch scene → 按页 PNG（对齐 schview 2D 预览子集）。
 * 坐标：mil，Y 向下；用 pngjs 光栅化，不依赖浏览器。
 */
import { PNG } from "pngjs";
import { loadHqschScene } from "../sch/fromHqsch";
import type {
  SchPageDto,
  SchPageFrame,
  SchPrim,
  SchSceneDoc,
} from "../sch/types";

/** 相对 {@link BASE_SCH_PNG_WIDTH} 的默认放大倍率 */
export const DEFAULT_SCH_PNG_SCALE = 4;
/** scale=1 时的目标宽度（px） */
export const BASE_SCH_PNG_WIDTH = 800;

export type SchPngRegion =
  | { minX: number; minY: number; maxX: number; maxY: number }
  | { x: number; y: number; width: number; height: number };

export type SchPngExportOpts = {
  /** 0-based 页下标；也可用 page / pageIndex / pageName */
  pageIndex?: number;
  /** 页名或 title / navTitle / baseKey 子串匹配 */
  page?: number | string;
  pageName?: string;
  theme?: "light" | "dark";
  /**
   * 放大倍率，默认 4。未指定 width/height 时：
   * `width = 800 × scale`，高度按页框等比。
   */
  scale?: number;
  width?: number;
  height?: number;
  padding?: number;
  background?: string;
  /** 是否画网格；默认 false（导出更干净） */
  grid?: boolean;
  /** 裁剪区（mil，Y 向下） */
  region?: SchPngRegion;
};

export type SchPngExportResult = {
  png: Buffer;
  pageIndex: number;
  pageTitle: string;
  width: number;
  height: number;
  path: string;
  theme: "light" | "dark";
};

type RGBA = { r: number; g: number; b: number; a: number };

type Cam = {
  scale: number;
  ox: number;
  oy: number;
  w: number;
  h: number;
};

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, n | 0));
}

function parseColor(raw: string | undefined, fallback: string): RGBA {
  const s = String(raw || fallback || "#000000").trim();
  const hex = s.startsWith("#") ? s.slice(1) : s;
  if (/^[0-9a-fA-F]{3}$/.test(hex)) {
    return {
      r: parseInt(hex[0] + hex[0], 16),
      g: parseInt(hex[1] + hex[1], 16),
      b: parseInt(hex[2] + hex[2], 16),
      a: 255,
    };
  }
  if (/^[0-9a-fA-F]{6}$/.test(hex)) {
    return {
      r: parseInt(hex.slice(0, 2), 16),
      g: parseInt(hex.slice(2, 4), 16),
      b: parseInt(hex.slice(4, 6), 16),
      a: 255,
    };
  }
  if (/^[0-9a-fA-F]{8}$/.test(hex)) {
    return {
      r: parseInt(hex.slice(0, 2), 16),
      g: parseInt(hex.slice(2, 4), 16),
      b: parseInt(hex.slice(4, 6), 16),
      a: parseInt(hex.slice(6, 8), 16),
    };
  }
  const m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?\s*\)$/i.exec(
    s
  );
  if (m) {
    return {
      r: clampByte(Number(m[1])),
      g: clampByte(Number(m[2])),
      b: clampByte(Number(m[3])),
      a:
        m[4] != null
          ? clampByte(Math.round(Number(m[4]) * (Number(m[4]) <= 1 ? 255 : 1)))
          : 255,
    };
  }
  return parseColor(fallback, "#000000");
}

function withAlpha(c: RGBA, a: number): RGBA {
  return { r: c.r, g: c.g, b: c.b, a: clampByte(a) };
}

function blendPixel(
  data: Buffer,
  w: number,
  h: number,
  x: number,
  y: number,
  c: RGBA
) {
  const xi = x | 0;
  const yi = y | 0;
  if (xi < 0 || yi < 0 || xi >= w || yi >= h || c.a <= 0) return;
  const i = (w * yi + xi) << 2;
  if (c.a >= 255) {
    data[i] = c.r;
    data[i + 1] = c.g;
    data[i + 2] = c.b;
    data[i + 3] = 255;
    return;
  }
  const sa = c.a / 255;
  const da = data[i + 3] / 255;
  const outA = sa + da * (1 - sa);
  if (outA <= 0) return;
  data[i] = clampByte((c.r * sa + data[i] * da * (1 - sa)) / outA);
  data[i + 1] = clampByte((c.g * sa + data[i + 1] * da * (1 - sa)) / outA);
  data[i + 2] = clampByte((c.b * sa + data[i + 2] * da * (1 - sa)) / outA);
  data[i + 3] = clampByte(outA * 255);
}

function fillRect(
  data: Buffer,
  w: number,
  h: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  c: RGBA
) {
  const xa = Math.max(0, Math.min(x0, x1) | 0);
  const xb = Math.min(w - 1, Math.max(x0, x1) | 0);
  const ya = Math.max(0, Math.min(y0, y1) | 0);
  const yb = Math.min(h - 1, Math.max(y0, y1) | 0);
  for (let y = ya; y <= yb; y++) {
    for (let x = xa; x <= xb; x++) blendPixel(data, w, h, x, y, c);
  }
}

function strokeRect(
  data: Buffer,
  w: number,
  h: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  lw: number,
  c: RGBA
) {
  const t = Math.max(1, Math.round(lw));
  const xa = Math.min(x0, x1);
  const xb = Math.max(x0, x1);
  const ya = Math.min(y0, y1);
  const yb = Math.max(y0, y1);
  fillRect(data, w, h, xa, ya, xb, ya + t - 1, c);
  fillRect(data, w, h, xa, yb - t + 1, xb, yb, c);
  fillRect(data, w, h, xa, ya, xa + t - 1, yb, c);
  fillRect(data, w, h, xb - t + 1, ya, xb, yb, c);
}

function drawLine(
  data: Buffer,
  w: number,
  h: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  lw: number,
  c: RGBA
) {
  const thick = Math.max(1, Math.round(lw));
  const dx = x1 - x0;
  const dy = y1 - y0;
  const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy)));
  const r = Math.max(0, (thick - 1) / 2);
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const x = x0 + dx * t;
    const y = y0 + dy * t;
    if (r < 0.5) {
      blendPixel(data, w, h, Math.round(x), Math.round(y), c);
    } else {
      fillCircle(data, w, h, x, y, r, c);
    }
  }
}

function fillCircle(
  data: Buffer,
  w: number,
  h: number,
  cx: number,
  cy: number,
  r: number,
  c: RGBA
) {
  const rr = Math.max(0.5, r);
  const x0 = Math.floor(cx - rr);
  const x1 = Math.ceil(cx + rr);
  const y0 = Math.floor(cy - rr);
  const y1 = Math.ceil(cy + rr);
  const rr2 = rr * rr;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dx = x + 0.5 - cx;
      const dy = y + 0.5 - cy;
      if (dx * dx + dy * dy <= rr2) blendPixel(data, w, h, x, y, c);
    }
  }
}

function strokeEllipse(
  data: Buffer,
  w: number,
  h: number,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  lw: number,
  c: RGBA
) {
  const steps = Math.max(24, Math.ceil(((rx + ry) * Math.PI) / 2));
  let px = cx + rx;
  let py = cy;
  for (let i = 1; i <= steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    const x = cx + Math.cos(a) * rx;
    const y = cy + Math.sin(a) * ry;
    drawLine(data, w, h, px, py, x, y, lw, c);
    px = x;
    py = y;
  }
}

function fillPolygon(
  data: Buffer,
  w: number,
  h: number,
  pts: Array<{ x: number; y: number }>,
  c: RGBA
) {
  if (pts.length < 3) return;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  const y0 = Math.max(0, Math.floor(minY));
  const y1 = Math.min(h - 1, Math.ceil(maxY));
  for (let y = y0; y <= y1; y++) {
    const ys = y + 0.5;
    const xs: number[] = [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      if ((a.y <= ys && b.y > ys) || (b.y <= ys && a.y > ys)) {
        const t = (ys - a.y) / (b.y - a.y || 1e-9);
        xs.push(a.x + t * (b.x - a.x));
      }
    }
    xs.sort((u, v) => u - v);
    for (let i = 0; i + 1 < xs.length; i += 2) {
      fillRect(data, w, h, Math.floor(xs[i]), y, Math.ceil(xs[i + 1]), y, c);
    }
  }
}

/** 极简 5×7 位图字库（ASCII 可打印区子集），用于位号/网络名。 */
const GLYPH5X7: Record<string, number[]> = {
  " ": [0, 0, 0, 0, 0, 0, 0],
  "-": [0, 0, 0, 31, 0, 0, 0],
  ".": [0, 0, 0, 0, 0, 6, 6],
  "/": [1, 2, 4, 8, 16, 0, 0],
  "0": [14, 17, 19, 21, 25, 17, 14],
  "1": [4, 12, 4, 4, 4, 4, 14],
  "2": [14, 17, 1, 2, 4, 8, 31],
  "3": [30, 1, 1, 14, 1, 1, 30],
  "4": [2, 6, 10, 18, 31, 2, 2],
  "5": [31, 16, 30, 1, 1, 17, 14],
  "6": [6, 8, 16, 30, 17, 17, 14],
  "7": [31, 1, 2, 4, 8, 8, 8],
  "8": [14, 17, 17, 14, 17, 17, 14],
  "9": [14, 17, 17, 15, 1, 2, 12],
  A: [14, 17, 17, 31, 17, 17, 17],
  B: [30, 17, 17, 30, 17, 17, 30],
  C: [14, 17, 16, 16, 16, 17, 14],
  D: [30, 17, 17, 17, 17, 17, 30],
  E: [31, 16, 16, 30, 16, 16, 31],
  F: [31, 16, 16, 30, 16, 16, 16],
  G: [14, 17, 16, 19, 17, 17, 14],
  H: [17, 17, 17, 31, 17, 17, 17],
  I: [14, 4, 4, 4, 4, 4, 14],
  J: [1, 1, 1, 1, 17, 17, 14],
  K: [17, 18, 20, 24, 20, 18, 17],
  L: [16, 16, 16, 16, 16, 16, 31],
  M: [17, 27, 21, 21, 17, 17, 17],
  N: [17, 25, 21, 19, 17, 17, 17],
  O: [14, 17, 17, 17, 17, 17, 14],
  P: [30, 17, 17, 30, 16, 16, 16],
  Q: [14, 17, 17, 17, 21, 18, 13],
  R: [30, 17, 17, 30, 20, 18, 17],
  S: [15, 16, 16, 14, 1, 1, 30],
  T: [31, 4, 4, 4, 4, 4, 4],
  U: [17, 17, 17, 17, 17, 17, 14],
  V: [17, 17, 17, 17, 17, 10, 4],
  W: [17, 17, 17, 21, 21, 21, 10],
  X: [17, 17, 10, 4, 10, 17, 17],
  Y: [17, 17, 10, 4, 4, 4, 4],
  Z: [31, 1, 2, 4, 8, 16, 31],
  _: [0, 0, 0, 0, 0, 0, 31],
  "+": [0, 4, 4, 31, 4, 4, 0],
};

function drawTextBitmap(
  data: Buffer,
  w: number,
  h: number,
  text: string,
  x: number,
  y: number,
  fontHt: number,
  align: "left" | "center" | "right",
  baseline: "top" | "alphabetic" | "middle" | "bottom",
  c: RGBA
) {
  const s = String(text || "");
  if (!s) return;
  const cell = Math.max(1, fontHt / 7);
  const gw = 6 * cell;
  const gh = 7 * cell;
  const total = s.length * gw;
  let ox = x;
  if (align === "center") ox = x - total / 2;
  else if (align === "right") ox = x - total;
  let oy = y;
  if (baseline === "alphabetic" || baseline === "bottom") oy = y - gh;
  else if (baseline === "middle") oy = y - gh / 2;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const key = /[a-z]/.test(ch) ? ch.toUpperCase() : ch;
    const rows = GLYPH5X7[key] || GLYPH5X7["."];
    for (let row = 0; row < 7; row++) {
      const bits = rows[row] || 0;
      for (let col = 0; col < 5; col++) {
        if (bits & (1 << (4 - col))) {
          fillRect(
            data,
            w,
            h,
            ox + i * gw + col * cell,
            oy + row * cell,
            ox + i * gw + (col + 1) * cell,
            oy + (row + 1) * cell,
            c
          );
        }
      }
    }
  }
}

function decodeDataUrlPng(src: string): PNG | null {
  const m = /^data:image\/png;base64,([\s\S]+)$/i.exec(String(src || ""));
  if (!m) return null;
  try {
    const buf = Buffer.from(m[1], "base64");
    return PNG.sync.read(buf);
  } catch {
    return null;
  }
}

function blitPng(
  dest: Buffer,
  dw: number,
  dh: number,
  src: PNG,
  dx: number,
  dy: number,
  dwOut: number,
  dhOut: number
) {
  const sw = src.width;
  const sh = src.height;
  if (!(sw > 0 && sh > 0 && dwOut > 0 && dhOut > 0)) return;
  for (let y = 0; y < dhOut; y++) {
    const sy = Math.min(sh - 1, Math.floor((y / dhOut) * sh));
    for (let x = 0; x < dwOut; x++) {
      const sx = Math.min(sw - 1, Math.floor((x / dwOut) * sw));
      const si = (sw * sy + sx) << 2;
      blendPixel(dest, dw, dh, Math.round(dx + x), Math.round(dy + y), {
        r: src.data[si],
        g: src.data[si + 1],
        b: src.data[si + 2],
        a: src.data[si + 3],
      });
    }
  }
}

function worldToScreen(cam: Cam, x: number, y: number) {
  return { x: cam.ox + x * cam.scale, y: cam.oy + y * cam.scale };
}

function strokeWidth(cam: Cam, logical?: number): number {
  return Math.max(1, (logical || 1.2) * Math.min(2.5, cam.scale * 0.08 + 0.6));
}

function pageBounds(page: SchPageDto): {
  x: number;
  y: number;
  w: number;
  h: number;
} {
  if (page.frame && page.frame.w > 0 && page.frame.h > 0) {
    return {
      x: page.frame.x,
      y: page.frame.y,
      w: page.frame.w,
      h: page.frame.h,
    };
  }
  if (page.box && page.box.w > 0 && page.box.h > 0) {
    return { x: page.box.x, y: page.box.y, w: page.box.w, h: page.box.h };
  }
  return { x: 0, y: 0, w: 1000, h: 800 };
}

function normalizeRegion(
  region: SchPngRegion | undefined,
  fallback: { x: number; y: number; w: number; h: number }
): { x: number; y: number; w: number; h: number } {
  if (!region) return fallback;
  if ("minX" in region) {
    return {
      x: region.minX,
      y: region.minY,
      w: Math.max(1e-3, region.maxX - region.minX),
      h: Math.max(1e-3, region.maxY - region.minY),
    };
  }
  return {
    x: region.x,
    y: region.y,
    w: Math.max(1e-3, region.width),
    h: Math.max(1e-3, region.height),
  };
}

function matchPageIndex(doc: SchSceneDoc, opts: SchPngExportOpts): number {
  const pages = doc.pages || [];
  if (!pages.length) throw new Error("empty pages");

  if (opts.pageIndex != null && Number.isFinite(Number(opts.pageIndex))) {
    const i = Number(opts.pageIndex) | 0;
    if (i < 0 || i >= pages.length) {
      throw new Error("pageIndex out of range: " + i);
    }
    return i;
  }

  const raw =
    opts.pageName != null
      ? opts.pageName
      : opts.page != null
        ? opts.page
        : undefined;

  if (raw === undefined || raw === null || raw === "") return 0;

  if (typeof raw === "number" || /^-?\d+$/.test(String(raw).trim())) {
    const i = Number(raw) | 0;
    if (i < 0 || i >= pages.length) {
      throw new Error("page index out of range: " + i);
    }
    return i;
  }

  const want = String(raw).trim().toLowerCase();
  const exact = pages.findIndex((p) => {
    const title = String(p.title || "").toLowerCase();
    const nav = String(p.navTitle || "").toLowerCase();
    const base = String(p.baseKey || "").toLowerCase();
    return title === want || nav === want || base === want;
  });
  if (exact >= 0) return exact;

  const soft = pages.findIndex((p) => {
    const title = String(p.title || "").toLowerCase();
    const nav = String(p.navTitle || "").toLowerCase();
    const base = String(p.baseKey || "").toLowerCase();
    return (
      title.endsWith("/" + want) ||
      title.endsWith(want) ||
      nav.includes(want) ||
      base.endsWith("/" + want) ||
      base.endsWith(want)
    );
  });
  if (soft >= 0) return soft;
  throw new Error("page not found: " + String(raw));
}

function paintPrim(
  data: Buffer,
  cam: Cam,
  p: SchPrim,
  theme: "light" | "dark"
) {
  const pts = p.pts || [];
  const fallback =
    p.kind === "text"
      ? theme === "dark"
        ? "#e6e6e6"
        : "#141414"
      : theme === "dark"
        ? "#c8d2e6"
        : "#286ec8";
  const color = parseColor(p.color, fallback);
  const lw = strokeWidth(cam, p.width);

  if (p.kind === "line" && pts.length >= 2) {
    const a = worldToScreen(cam, pts[0].x, pts[0].y);
    const b = worldToScreen(cam, pts[1].x, pts[1].y);
    drawLine(data, cam.w, cam.h, a.x, a.y, b.x, b.y, lw, color);
    return;
  }
  if (p.kind === "rect" && pts.length >= 2) {
    const a = worldToScreen(cam, pts[0].x, pts[0].y);
    const b = worldToScreen(cam, pts[1].x, pts[1].y);
    if (p.filled) {
      const fill = p.fillColor
        ? parseColor(p.fillColor, fallback)
        : withAlpha(color, Math.round(color.a * 0.2));
      fillRect(data, cam.w, cam.h, a.x, a.y, b.x, b.y, fill);
    }
    strokeRect(data, cam.w, cam.h, a.x, a.y, b.x, b.y, lw, color);
    return;
  }
  if (p.kind === "ellipse" && pts.length >= 2) {
    const a = worldToScreen(cam, pts[0].x, pts[0].y);
    const b = worldToScreen(cam, pts[1].x, pts[1].y);
    const cx = (a.x + b.x) / 2;
    const cy = (a.y + b.y) / 2;
    const rx = Math.max(0.5, Math.abs(b.x - a.x) / 2);
    const ry = Math.max(0.5, Math.abs(b.y - a.y) / 2);
    strokeEllipse(data, cam.w, cam.h, cx, cy, rx, ry, lw, color);
    return;
  }
  if (p.kind === "poly" && pts.length >= 2) {
    const sp = pts.map((q) => worldToScreen(cam, q.x, q.y));
    if (p.filled && sp.length >= 3) {
      const fill = p.fillColor ? parseColor(p.fillColor, fallback) : color;
      fillPolygon(data, cam.w, cam.h, sp, fill);
    }
    for (let i = 1; i < sp.length; i++) {
      drawLine(
        data,
        cam.w,
        cam.h,
        sp[i - 1].x,
        sp[i - 1].y,
        sp[i].x,
        sp[i].y,
        lw,
        color
      );
    }
    if (p.closed && sp.length >= 2) {
      drawLine(
        data,
        cam.w,
        cam.h,
        sp[sp.length - 1].x,
        sp[sp.length - 1].y,
        sp[0].x,
        sp[0].y,
        lw,
        color
      );
    }
    return;
  }
  if (p.kind === "dot" && pts.length >= 1) {
    const c = worldToScreen(cam, pts[0].x, pts[0].y);
    const r =
      p.role === "junction"
        ? Math.max(1.5, 2 * cam.scale)
        : Math.max(2, strokeWidth(cam, p.width || 1.5));
    fillCircle(data, cam.w, cam.h, c.x, c.y, r, color);
    return;
  }
  if (p.kind === "image" && pts.length >= 2 && p.imageSrc) {
    const a = worldToScreen(cam, pts[0].x, pts[0].y);
    const b = worldToScreen(cam, pts[1].x, pts[1].y);
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    const ww = Math.max(1, Math.abs(b.x - a.x));
    const hh = Math.max(1, Math.abs(b.y - a.y));
    const img = decodeDataUrlPng(p.imageSrc);
    if (img) blitPng(data, cam.w, cam.h, img, x, y, ww, hh);
    return;
  }
  if (p.kind === "text" && pts.length >= 1 && p.text) {
    const c = worldToScreen(cam, pts[0].x, pts[0].y);
    const ht = Math.max(1, (p.fontHt && p.fontHt > 0 ? p.fontHt : 8) * cam.scale);
    const align =
      p.textAlign === "center" || p.textAlign === "right" ? p.textAlign : "left";
    const baseline =
      p.textBaseline === "top" ||
      p.textBaseline === "middle" ||
      p.textBaseline === "alphabetic"
        ? p.textBaseline
        : "alphabetic";
    drawTextBitmap(
      data,
      cam.w,
      cam.h,
      String(p.text),
      c.x,
      c.y,
      ht,
      align,
      baseline,
      color
    );
  }
}

function paintFrame(
  data: Buffer,
  cam: Cam,
  frame: SchPageFrame | undefined,
  theme: "light" | "dark"
) {
  const f = frame;
  if (!f || !f.border || !(f.w > 0) || !(f.h > 0)) return;
  const color = parseColor(theme === "dark" ? "#c5cad3" : "#111111", "#111111");
  const a = worldToScreen(cam, f.x, f.y);
  const b = worldToScreen(cam, f.x + f.w, f.y + f.h);
  strokeRect(data, cam.w, cam.h, a.x, a.y, b.x, b.y, 1.25, color);
  const hb = Math.max(0, f.hBand || 0);
  const vb = Math.max(0, f.vBand || 0);
  if (hb > 0 || vb > 0) {
    const ia = worldToScreen(cam, f.x + vb, f.y + hb);
    const ib = worldToScreen(
      cam,
      f.x + f.w - vb,
      f.y + f.h - hb
    );
    strokeRect(data, cam.w, cam.h, ia.x, ia.y, ib.x, ib.y, 1.75, color);
  }
  if (!f.zones) return;
  const hc = f.hCount | 0;
  const vc = f.vCount | 0;
  if (hc > 1 && hb > 0) {
    const dx = f.w / hc;
    for (let i = 1; i < hc; i++) {
      const x = f.x + dx * i;
      const p0 = worldToScreen(cam, x, f.y);
      const p1 = worldToScreen(cam, x, f.y + hb);
      const p2 = worldToScreen(cam, x, f.y + f.h - hb);
      const p3 = worldToScreen(cam, x, f.y + f.h);
      drawLine(data, cam.w, cam.h, p0.x, p0.y, p1.x, p1.y, 1, color);
      drawLine(data, cam.w, cam.h, p2.x, p2.y, p3.x, p3.y, 1, color);
    }
  }
  if (vc > 1 && vb > 0) {
    const dy = f.h / vc;
    for (let i = 1; i < vc; i++) {
      const y = f.y + dy * i;
      const p0 = worldToScreen(cam, f.x, y);
      const p1 = worldToScreen(cam, f.x + vb, y);
      const p2 = worldToScreen(cam, f.x + f.w - vb, y);
      const p3 = worldToScreen(cam, f.x + f.w, y);
      drawLine(data, cam.w, cam.h, p0.x, p0.y, p1.x, p1.y, 1, color);
      drawLine(data, cam.w, cam.h, p2.x, p2.y, p3.x, p3.y, 1, color);
    }
  }
  const hLabels = f.hLabels || [];
  const vLabels = f.vLabels || [];
  if (hb > 0 && hLabels.length) {
    const ht = Math.max(1, hb * cam.scale * 0.55);
    const dx = f.w / hLabels.length;
    for (let i = 0; i < hLabels.length; i++) {
      const x = f.x + dx * (i + 0.5);
      let s = worldToScreen(cam, x, f.y + hb / 2);
      drawTextBitmap(
        data,
        cam.w,
        cam.h,
        String(hLabels[i]),
        s.x,
        s.y,
        ht,
        "center",
        "middle",
        color
      );
      s = worldToScreen(cam, x, f.y + f.h - hb / 2);
      drawTextBitmap(
        data,
        cam.w,
        cam.h,
        String(hLabels[i]),
        s.x,
        s.y,
        ht,
        "center",
        "middle",
        color
      );
    }
  }
  if (vb > 0 && vLabels.length) {
    const ht = Math.max(1, vb * cam.scale * 0.55);
    const dy = f.h / vLabels.length;
    for (let i = 0; i < vLabels.length; i++) {
      const y = f.y + dy * (i + 0.5);
      let s = worldToScreen(cam, f.x + vb / 2, y);
      drawTextBitmap(
        data,
        cam.w,
        cam.h,
        String(vLabels[i]),
        s.x,
        s.y,
        ht,
        "center",
        "middle",
        color
      );
      s = worldToScreen(cam, f.x + f.w - vb / 2, y);
      drawTextBitmap(
        data,
        cam.w,
        cam.h,
        String(vLabels[i]),
        s.x,
        s.y,
        ht,
        "center",
        "middle",
        color
      );
    }
  }
}

function paintGrid(
  data: Buffer,
  cam: Cam,
  page: SchPageDto,
  theme: "light" | "dark"
) {
  const b = pageBounds(page);
  const step = 100; // mil
  const color = parseColor(
    theme === "dark" ? "#1e2733" : "#e8ecf1",
    "#e8ecf1"
  );
  const x0 = Math.floor(b.x / step) * step;
  const y0 = Math.floor(b.y / step) * step;
  for (let x = x0; x <= b.x + b.w; x += step) {
    const a = worldToScreen(cam, x, b.y);
    const c = worldToScreen(cam, x, b.y + b.h);
    drawLine(data, cam.w, cam.h, a.x, a.y, c.x, c.y, 1, color);
  }
  for (let y = y0; y <= b.y + b.h; y += step) {
    const a = worldToScreen(cam, b.x, y);
    const c = worldToScreen(cam, b.x + b.w, y);
    drawLine(data, cam.w, cam.h, a.x, a.y, c.x, c.y, 1, color);
  }
}

function renderPagePng(
  page: SchPageDto,
  opts: SchPngExportOpts,
  theme: "light" | "dark"
): { png: Buffer; width: number; height: number } {
  const pad = opts.padding != null && Number.isFinite(opts.padding) ? Number(opts.padding) : 24;
  const box = normalizeRegion(opts.region, pageBounds(page));
  const scaleOpt =
    opts.scale != null && Number.isFinite(opts.scale) && opts.scale > 0
      ? Number(opts.scale)
      : DEFAULT_SCH_PNG_SCALE;

  let outW: number;
  let outH: number;
  if (opts.width != null && Number.isFinite(opts.width) && opts.width > 0) {
    outW = Math.max(16, Math.round(Number(opts.width)));
    const sx = (outW - pad * 2) / box.w;
    outH =
      opts.height != null && Number.isFinite(opts.height) && opts.height > 0
        ? Math.max(16, Math.round(Number(opts.height)))
        : Math.max(16, Math.round(box.h * sx + pad * 2));
  } else if (
    opts.height != null &&
    Number.isFinite(opts.height) &&
    opts.height > 0
  ) {
    outH = Math.max(16, Math.round(Number(opts.height)));
    const sy = (outH - pad * 2) / box.h;
    outW = Math.max(16, Math.round(box.w * sy + pad * 2));
  } else {
    outW = Math.max(16, Math.round(BASE_SCH_PNG_WIDTH * scaleOpt));
    const sx = (outW - pad * 2) / box.w;
    outH = Math.max(16, Math.round(box.h * sx + pad * 2));
  }

  // 防超大位图
  const maxEdge = 12000;
  if (outW > maxEdge || outH > maxEdge) {
    const k = Math.min(maxEdge / outW, maxEdge / outH);
    outW = Math.max(16, Math.round(outW * k));
    outH = Math.max(16, Math.round(outH * k));
  }

  const sx = (outW - pad * 2) / box.w;
  const sy = (outH - pad * 2) / box.h;
  const scale = Math.max(1e-6, Math.min(sx, sy));
  const cam: Cam = {
    scale,
    ox: pad - box.x * scale + ((outW - pad * 2) - box.w * scale) / 2,
    oy: pad - box.y * scale + ((outH - pad * 2) - box.h * scale) / 2,
    w: outW,
    h: outH,
  };

  const png = new PNG({ width: outW, height: outH });
  const bg = parseColor(
    opts.background,
    theme === "dark" ? "#12171e" : "#fafbfc"
  );
  fillRect(png.data, outW, outH, 0, 0, outW - 1, outH - 1, { ...bg, a: 255 });

  if (opts.grid) paintGrid(png.data, cam, page, theme);
  paintFrame(png.data, cam, page.frame, theme);

  const prims = [...(page.prims || [])].sort(
    (a, b) => (a.zIndex || 0) - (b.zIndex || 0)
  );
  for (const p of prims) paintPrim(png.data, cam, p, theme);

  return { png: PNG.sync.write(png), width: outW, height: outH };
}

/**
 * 从 .HQSch 导出单页 PNG。
 */
export function exportSchPagePng(
  absPath: string,
  opts: SchPngExportOpts = {}
): SchPngExportResult {
  const theme: "light" | "dark" =
    opts.theme === "dark" || String(opts.theme || "").toLowerCase() === "1"
      ? "dark"
      : "light";
  const doc = loadHqschScene(absPath, { dark: theme === "dark" });
  const pageIndex = matchPageIndex(doc, opts);
  const page = doc.pages[pageIndex];
  const rendered = renderPagePng(page, opts, theme);
  return {
    png: rendered.png,
    pageIndex,
    pageTitle: page.navTitle || page.title || "page" + (pageIndex + 1),
    width: rendered.width,
    height: rendered.height,
    path: absPath,
    theme,
  };
}

/**
 * 已加载 scene 文档时导出（避免重复解析）。
 */
export function exportSchPagePngFromDoc(
  doc: SchSceneDoc,
  opts: SchPngExportOpts = {}
): SchPngExportResult {
  const theme: "light" | "dark" =
    opts.theme === "dark" || doc.theme === "dark" ? "dark" : "light";
  const pageIndex = matchPageIndex(doc, opts);
  const page = doc.pages[pageIndex];
  const rendered = renderPagePng(page, opts, theme);
  return {
    png: rendered.png,
    pageIndex,
    pageTitle: page.navTitle || page.title || "page" + (pageIndex + 1),
    width: rendered.width,
    height: rendered.height,
    path: doc.path || "",
    theme,
  };
}
