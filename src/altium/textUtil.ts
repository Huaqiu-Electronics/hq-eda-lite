/** Altium text utilities (mirrors AltiumTextUtil.cpp). */

import type { AltiumComp, AltiumText } from "./types.js";
import { AltiumFontType, AltiumStrokeFont } from "./types.js";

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

export function expandAltiumSpecialText(text: AltiumText, comp: AltiumComp | null, layerName: string): void {
  if (!text.text) return;
  // Texts6 把特殊字符串存成 '.Layer_Name'（带单引号），不是以 '.' 开头。
  let raw = text.text.trim();
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) raw = raw.slice(1, -1).trim();
  if (!raw.startsWith(".")) return;
  const key = raw.toLowerCase();
  if (key === ".designator" || key === ".name") {
    if (comp?.refdes) text.text = comp.refdes;
    return;
  }
  if (key === ".comment" || key === ".value") return;
  if (key === ".layer_name" || key === ".layer") {
    if (layerName.trim()) text.text = layerName.trim();
  }
}