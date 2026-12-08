/** Altium text utilities (mirrors AltiumTextUtil.cpp). */

import fs from "node:fs";
import path from "node:path";
import type { AltiumComp, AltiumText } from "./types.js";
import { AltiumFontType, AltiumStrokeFont } from "./types.js";

/** Parse `[ParameterN] Name=/Value=` from a `.PrjPcb` (UTF-8 / BOM). */
export function parseAltiumPrjPcbParameters(filePath: string): Record<string, string> {
  const out: Record<string, string> = {};
  let text = "";
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    return out;
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let inParam = false;
  let name = "";
  for (const line of text.split(/\r?\n/)) {
    if (/^\[Parameter\d*\]/i.test(line)) {
      inParam = true;
      name = "";
      continue;
    }
    if (/^\[/.test(line)) {
      inParam = false;
      name = "";
      continue;
    }
    if (!inParam) continue;
    const mName = /^Name=(.*)$/i.exec(line);
    if (mName) {
      name = mName[1]!.trim();
      continue;
    }
    const mVal = /^Value=(.*)$/i.exec(line);
    if (mVal && name) {
      out[name.toLowerCase()] = mVal[1]!.trim();
      name = "";
    }
  }
  return out;
}

/**
 * Load project parameters from a sibling `.PrjPcb` next to the `.PcbDoc`.
 * Prefers `<basename>.PrjPcb`, else merges every `*.PrjPcb` in the same folder.
 */
export function loadAltiumProjectParams(pcbPath: string): Record<string, string> {
  const dir = path.dirname(path.resolve(pcbPath));
  const base = path.basename(pcbPath, path.extname(pcbPath));
  const exact = path.join(dir, `${base}.PrjPcb`);
  if (fs.existsSync(exact)) return parseAltiumPrjPcbParameters(exact);
  const out: Record<string, string> = {};
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const n of names) {
    if (!n.toLowerCase().endsWith(".prjpcb")) continue;
    Object.assign(out, parseAltiumPrjPcbParameters(path.join(dir, n)));
  }
  return out;
}

export function applyAltiumTextAnchor(
  text: AltiumText,
  justCode: number,
  justValid: boolean,
  boxWidthMm: number,
): void {
  let code = 3;
  if (justValid && justCode >= 1 && justCode <= 9) code = justCode;
  const w = Math.max(0, boxWidthMm);
  const h = text.boxHeightMm > 1e-6 ? text.boxHeightMm : text.heightMm > 0 ? text.heightMm : 1;
  let dx = 0;
  let dy = 0;
  switch (code) {
    case 1:
      text.textAlign = "left";
      text.textBaseline = "top";
      text.originType = "top_left";
      dy = h;
      break;
    case 2:
      text.textAlign = "left";
      text.textBaseline = "middle";
      text.originType = "middle_left";
      dy = h * 0.5;
      break;
    case 4:
      text.textAlign = "center";
      text.textBaseline = "top";
      text.originType = "top_center";
      dx = w * 0.5;
      dy = h;
      break;
    case 5:
      text.textAlign = "center";
      text.textBaseline = "middle";
      text.originType = "center";
      dx = w * 0.5;
      dy = h * 0.5;
      break;
    case 6:
      text.textAlign = "center";
      text.textBaseline = "bottom";
      text.originType = "bottom_center";
      dx = w * 0.5;
      break;
    case 7:
      text.textAlign = "right";
      text.textBaseline = "top";
      text.originType = "top_right";
      dx = w;
      dy = h;
      break;
    case 8:
      text.textAlign = "right";
      text.textBaseline = "middle";
      text.originType = "middle_right";
      dx = w;
      dy = h * 0.5;
      break;
    case 9:
      text.textAlign = "right";
      text.textBaseline = "bottom";
      text.originType = "bottom_right";
      dx = w;
      break;
    case 3:
    default:
      text.textAlign = "left";
      text.textBaseline = "bottom";
      text.originType = "bottom_left";
      break;
  }
  // 无文本框：Texts6 坐标已是落点。再按字高做 justCode=5 的 dy=H/2
  // 会把 AD002「14」偏到错误锚点；金标按存储点左下绘制。
  const hasBox = w > 1e-6 || text.boxHeightMm > 1e-6;
  if (!hasBox) {
    text.textAlign = "left";
    text.textBaseline = "bottom";
    text.originType = "bottom_left";
    return;
  }
  if (text.mirrored) dx = -dx;
  if (Math.abs(dx) > 1e-15 || Math.abs(dy) > 1e-15) {
    const rad = (text.angleDeg * Math.PI) / 180;
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    text.xMm += dx * c - dy * s;
    text.yMm += dx * s + dy * c;
  }
}

export function normalizeAltiumFontFamily(text: AltiumText): void {
  const ft = text.fmt.fontType;
  if (ft === AltiumFontType.TrueType) {
    if (!text.fontFamily.trim()) text.fontFamily = "Arial";
    return;
  }
  if (ft === AltiumFontType.Barcode) {
    if (!text.fontFamily.trim()) text.fontFamily = "Barcode";
    return;
  }
  switch (text.fmt.strokeFont as AltiumStrokeFont) {
    case AltiumStrokeFont.SansSerif:
      text.fontFamily = "StrokeSans";
      break;
    case AltiumStrokeFont.Serif:
      text.fontFamily = "StrokeSerif";
      break;
    default:
      text.fontFamily = "Stroke";
      break;
  }
}

/**
 * Expand Altium special strings (`.Designator`, `.project_title`, …).
 * Supports multi-token templates like `.project_title  .revision` (whitespace kept).
 * Project params come from sibling `.PrjPcb` `[ParameterN]` via `projectParams`.
 */
export function expandAltiumSpecialText(
  text: AltiumText,
  comp: AltiumComp | null,
  layerName: string,
  projectParams: Record<string, string> = {},
): void {
  if (!text.text) return;
  // Texts6 把特殊字符串存成 '.Layer_Name'（带单引号），不是以 '.' 开头。
  let raw = text.text.trim();
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) raw = raw.slice(1, -1).trim();
  if (!raw.startsWith(".")) return;

  const resolveOne = (token: string): string | null => {
    const key = token.toLowerCase();
    if (key === ".designator" || key === ".name") {
      return comp?.refdes ? comp.refdes : null;
    }
    if (key === ".comment" || key === ".value") return null;
    if (key === ".layer_name" || key === ".layer") {
      return layerName.trim() ? layerName.trim() : null;
    }
    const param = projectParams[key.slice(1)];
    return param != null && param !== "" ? param : null;
  };

  // 整串皆为特殊串（可多枚，空白分隔）时逐枚展开；否则按单枚处理。
  if (/^(?:\.\w[\w.]*(?:\s+\.\w[\w.]*)*)$/i.test(raw)) {
    let changed = false;
    const out = raw.split(/(\s+)/).map((part) => {
      if (!part.startsWith(".") || /^\s+$/.test(part)) return part;
      const resolved = resolveOne(part);
      if (resolved == null) return part;
      changed = true;
      return resolved;
    });
    if (changed) text.text = out.join("");
    return;
  }

  const resolved = resolveOne(raw);
  if (resolved != null) text.text = resolved;
}