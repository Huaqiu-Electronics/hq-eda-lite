/** Altium text utilities (mirrors AltiumTextUtil.cpp). */

import fs from "node:fs";
import path from "node:path";
import type { AltiumBoard, AltiumComp, AltiumText } from "./types.js";
import { AltiumFontType, AltiumStrokeFont } from "./types.js";

/** 空白正字不产生墨迹。TrueType 反白矩形即使只有空格，样例仍画出该矩形。 */
export function keepAltiumImportedText(text: AltiumText): boolean {
  if (text.text.trim()) return true;
  return text.invertedRect && text.boxWidthMm > 0 && text.boxHeightMm > 0;
}

/** 普通正字框的边距作用于局部坐标。按九点对齐方式缩进，中心轴保持不变。 */
export function insetTextFrame(t: AltiumText, margin: number): void {
  if (t.fmt.fontType === AltiumFontType.Barcode || t.inverted || t.invertedRect || !(margin > 0)) return;
  const dx = (t.textAlign === "left" ? margin : t.textAlign === "right" ? -margin : 0) * (t.mirrored ? -1 : 1);
  const dy = t.textBaseline === "bottom" ? margin : t.textBaseline === "top" ? -margin : 0;
  const a = t.angleDeg * Math.PI / 180;
  t.xMm += dx * Math.cos(a) - dy * Math.sin(a);
  t.yMm += dx * Math.sin(a) + dy * Math.cos(a);
  // 折行和对齐共用同一个内框，外框不再参与后续出片。
  t.boxWidthMm = Math.max(0, t.boxWidthMm - 2 * margin);
  t.boxHeightMm = Math.max(0, t.boxHeightMm - 2 * margin);
}

/** 显式墨区左下角独立于缓存尺寸。调用方核实捕捉点和零边距。 */
export function setFreeTextInkSize(text: AltiumText, widthMm: number, heightMm: number, grouped: boolean): boolean {
  // 镜像与旋转在局部文字排版后执行。特殊串在导入后还会展开，不沿用其旧墨区。
  if (text.fmt.fontType !== AltiumFontType.TrueType ||
      text.inverted || text.invertedRect || text.compIndex >= 0 || text.isDesignator || text.isComment ||
      text.text.includes("\n") || text.text.startsWith(".") || !(widthMm > 0 && heightMm > 0)) return false;
  // 单个码点没有字间进给量，显示设备测得的墨区不能约束出片尺寸。
  // 保留左下捕捉点，代理对与二进制导入一样按一个码点处理。
  if (grouped || Array.from(text.text).length === 1) return true;
  text.inkSize = { widthMm, heightMm };
  return true;
}

/** Repeated sheets can share a source reference. The linked PCB designator is physical,
 * even when NAMEON hides the label. Resolve literals before expanding .Designator. */
export function applyPhysicalDesignators(board: AltiumBoard, logicalDisplay = false): void {
  const names = new Map<number, string>();
  for (const text of board.texts) {
    const i = text.compIndex;
    if (!text.isDesignator || text.isComment || !board.comps[i]) continue;
    const name = text.text.trim();
    if (!name || /^['"]?[.=]/.test(name) || /[\r\n\0]/.test(name)) continue;
    // Do not choose arbitrarily between conflicting labels.
    names.set(i, names.has(i) && names.get(i) !== name ? "" : name);
  }
  for (const [i, name] of names) {
    const part = board.comps[i]!;
    if (!name || name === part.refdes) continue;
    part.sourceRefdes = part.refdes;
    part.refdes = name;
  }
  // Shared logical labels affect the visible literals only. Keep instance and pin keys physical.
  if (!logicalDisplay) return;
  for (const text of board.texts) {
    const name = names.get(text.compIndex);
    if (!text.isDesignator || text.isComment || !name || text.text.trim() !== name) continue;
    // Missing and unlinked components have no logical label, even if the scanner assigned a name.
    const logical = board.comps[text.compIndex]?.logicalRefdes;
    if (logical && logical !== "*") text.text = logical;
  }
}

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

/**
 * 将局部笔宽内缩转换到板坐标。显式底中锚点已给出沿文字方向的位置，
 * 只内缩垂直方向。镜像时先翻转局部 X，再旋转到板坐标。
 */
export function strokeLocalInsetDeltaMm(
  angleDeg: number,
  sw: number,
  mirrored: boolean,
  insetAlongText = true,
): { dx: number; dy: number } {
  const lx = insetAlongText ? (mirrored ? -sw : sw) : 0;
  const ly = sw;
  const rad = (angleDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return { dx: lx * c - ly * s, dy: lx * s + ly * c };
}

/**
 * 仅按 justCode 填写对齐/原点类型，不平移坐标。
 * ASCII `JUSTIFICATIONCENETER*` / Texts6 bodyLen≥252 的 JustificationCenter
 * 已是金标落点（AD073 OSC Tune）；再按框宽平移会叠偏。
 */
export function applyAltiumTextJustAlignOnly(
  text: AltiumText,
  justCode: number,
): void {
  const code = justCode >= 1 && justCode <= 9 ? justCode : 3;
  switch (code) {
    case 1:
      text.textAlign = "left";
      text.textBaseline = "top";
      text.originType = "top_left";
      break;
    case 2:
      text.textAlign = "left";
      text.textBaseline = "middle";
      text.originType = "middle_left";
      break;
    case 4:
      text.textAlign = "center";
      text.textBaseline = "top";
      text.originType = "top_center";
      break;
    case 5:
      text.textAlign = "center";
      text.textBaseline = "middle";
      text.originType = "center";
      break;
    case 6:
      text.textAlign = "center";
      text.textBaseline = "bottom";
      text.originType = "bottom_center";
      break;
    case 7:
      text.textAlign = "right";
      text.textBaseline = "top";
      text.originType = "top_right";
      break;
    case 8:
      text.textAlign = "right";
      text.textBaseline = "middle";
      text.originType = "middle_right";
      break;
    case 9:
      text.textAlign = "right";
      text.textBaseline = "bottom";
      text.originType = "bottom_right";
      break;
    case 3:
    default:
      text.textAlign = "left";
      text.textBaseline = "bottom";
      text.originType = "bottom_left";
      break;
  }
}

/**
 * 自由反白字没有独立对齐点时，源框为上次排版的缓存。
 * 正式模型使用基线和对称的反白描边，描边向外的半宽等于单边框距。
 */
export function applyAutoKnockout(text: AltiumText, borderMm: number): void {
  text.inverted = true;
  text.invertedRect = false;
  text.boxWidthMm = text.boxHeightMm = 0;
  text.textAlign = "left";
  text.textBaseline = "baseline";
  text.originType = "bottom_left";
  text.fmt.strokeWidthMm = 2 * borderMm;
}

export function applyAltiumTextAnchor(
  text: AltiumText,
  justCode: number,
  justValid: boolean,
  boxWidthMm: number,
): void {
  const w = Math.max(0, boxWidthMm);
  // 扫描器只为正式文本框保留宽高。底中对齐由源对齐码指定，与高级捕捉独立。
  const strokeBox = w > 0 && !text.inverted && !text.invertedRect &&
    text.fmt.fontType === AltiumFontType.Stroke;
  // 单行框和多行框均使用九点对齐码。只有单行底中锚点需要扣除额外内距。
  const paragraphs = strokeBox && /\n[\s\S]/.test(text.text);
  const bottomCenter = strokeBox && !paragraphs && justCode === 6 && text.fmt.strokeFont !== AltiumStrokeFont.Default;
  const code = (justValid || strokeBox) && justCode >= 1 && justCode <= 9 ? justCode : 3;
  // 这里只处理存储原点。无框时它是左下落笔点，显式对齐中心已由扫描器单独解析。
  const hasBox = w > 1e-6 || text.boxHeightMm > 1e-6;
  applyAltiumTextJustAlignOnly(text, hasBox ? code : 3);
  if (!hasBox) {
    // 无显式墨区时 X/Y 为文字落笔基线。已命中高级捕捉的左下角不会进入此分支。
    if (!text.inverted && !text.invertedRect && text.fmt.fontType === AltiumFontType.TrueType) {
      text.textBaseline = "baseline";
    }
    return;
  }
  // 单行 Sans 和 Serif 后续会在局部两轴各加一笔宽。内容区半宽加左内距等于框半宽。
  // 默认笔画字库的内距由排版计算，显式中心通过 applyAltiumTextJustAlignOnly 直接定位。
  const inset = bottomCenter ? Math.max(0, text.fmt.strokeWidthMm) : 0;
  const h = text.boxHeightMm > 1e-6 ? text.boxHeightMm : text.heightMm > 0 ? text.heightMm : 1;
  // AD 九点对齐按列排列，每列依次为上、中、下。
  let dx = Math.floor((code - 1) / 3) * w / 2 - inset;
  const dy = (2 - (code - 1) % 3) * h / 2;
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
 * Expand Altium special strings (`.Designator`, `.layer_name`, …).
 *
 * Project-parameter tokens (`.project_title`, `.revision`, …) are **left literal**:
 * AD004 gold Legend plots `.project_title` / `.revision` as text (OutJob did not
 * expand). Multi-token templates like `.project_title  .revision` wrap to one
 * token per line so they fit Texts6 box width (gold = 2 lines).
 *
 * `projectParams` (sibling `.PrjPcb`) is reserved for callers that opt in later.
 */
export function expandAltiumSpecialText(
  text: AltiumText,
  comp: AltiumComp | null,
  layerName: string,
  _projectParams: Record<string, string> = {},
): void {
  if (!text.text) return;
  // Texts6 把特殊字符串存成 '.Layer_Name'（带单引号），不是以 '.' 开头。
  let raw = text.text.trim();
  if (raw.length >= 2 && raw.startsWith("'") && raw.endsWith("'")) raw = raw.slice(1, -1).trim();
  // 层名变量也能作为句中独立词出现。只替换完整标识符，保留标点和空白。
  const layerToken = /(^|\s)\.layer_name(?=\s|$)/gi;
  if (layerName.trim() && layerToken.test(text.text)) {
    text.text = text.text.replace(layerToken, (_, space: string) => space + layerName.trim());
    return;
  }
  if (!raw.startsWith(".")) return;

  // 多枚特殊串（空白分隔）：金标按框宽折行，每枚一行（AD004 `.project_title` / `.revision`）。
  if (/^(?:\.\w[\w.]*)(?:\s+\.\w[\w.]*)+$/i.test(raw)) {
    text.text = raw.split(/\s+/).filter(Boolean).join("\n");
    return;
  }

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

/** 工程参数的完整标识符或引号内的引用。普通小数点、位号和注释不属于工程参数。 */
export function hasAltiumParameter(text: string): boolean {
  return /(?:^\.[A-Za-z_]\w*$|'\.[A-Za-z_]\w*')/.test(text);
}
