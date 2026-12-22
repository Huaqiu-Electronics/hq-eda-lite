/** Cadence artwork film flags from audit/photoplot.log → 导入落库。
 * Suppress → layer_stack.via_suppressed；Plot negative → layer_stack.plot_negative。
 * 导出只读落库字段 / GerberExportProfile，不再读 log / artworkAuditDir。
 */

import fs from "node:fs";
import path from "node:path";
import { usesBoardOutline } from "./boardFilm16.js";

const FILM = /PROCESSING FILM\s*<\s*([^>]*?)\s*>/gi;
/** Cadence 三态：YES / NO / DYNAMIC。
 * YES|DYNAMIC → via_suppressed=1；DYNAMIC 另写 pin_suppressed=2（导出只读表）。
 */
const SUPPRESS = /Suppress unconnected internal pads\s+(YES|NO|DYNAMIC)/i;
const PLOT_NEG = /Plot negative\s+(YES|NO)/i;

/** Normalize film / ETCH names for matching (L3-SIG1 ↔ L3_SIG1；bot↔BOTTOM). */
export function normalizeLayerToken(raw: string): string {
  let t = String(raw || "")
    .trim()
    .replace(/\.gbr$/i, "")
    .replace(/[\s.-]+/g, "_")
    .toUpperCase();
  // Cadence 胶片短名 ↔ 层别名（字典别名，非密度/几何启发式）。
  if (t === "BOT" || t === "BOTT") t = "BOTTOM";
  return t;
}

/**
 * Compact identity for Cadence film ↔ subclass: strip separators and LYR/LAY/L prefixes.
 * 例：LAY2_GND → 2GND；L01 → 01；BB_X15_REVB_L2 → 2。
 */
export function compactLayerToken(raw: string): string {
  let t = normalizeLayerToken(raw).replace(/_/g, "");
  t = t.replace(/^(LYR|LAYER|LAY)/, "");
  t = t.replace(/^LY?(?=\d)/, "");
  // 仅当剩余串以 L+数字 开头时剥 L（避免 SILK 等误伤）。
  t = t.replace(/^L(?=\d)/, "");
  return t;
}

/** Copper index embedded in film/layer names (leading or trailing digits). */
export function layerIndexToken(raw: string): string | null {
  const norm = normalizeLayerToken(raw);
  // Cadence 层胶片扩展名 <设计号>.l<N> → 规范化后成「…_L<N>」结尾（如 517541.l9→517541_L9）。
  // 设计号前缀会让 leading 数字误取 517541，须优先按 .l<N> 尾缀取真实铜层号。
  const ext = /_L(\d+)$/.exec(norm);
  if (ext) return String(Number(ext[1]));
  const c = compactLayerToken(raw);
  const lead = /^(\d+)/.exec(c);
  if (lead) return String(Number(lead[1]));
  const trail = /(\d+)$/.exec(c);
  if (trail) return String(Number(trail[1]));
  return null;
}

/**
 * Cadence `L<n>_<SUBCLASS>` / `Ln-SUBCLASS` 胶片 → 子类名（SIG2/GND/PWR）。
 * 例：L4_SIG2→SIG2；L2_GND→GND。无 Ln_ 前缀则 null（TOP/BOTTOM 走精确匹配）。
 */
export function filmSubclassToken(raw: string): string | null {
  const norm = normalizeLayerToken(raw);
  const m = /^(?:LYR|LAYER|LAY|L)?(\d+)_(.+)$/i.exec(norm);
  if (!m || !m[2]) return null;
  const sub = normalizeLayerToken(m[2]);
  return sub || null;
}

/**
 * 铜层别名是否带 Cadence 层序前缀（L4_GND / LYR2…）。
 * SIG2/GND 等纯子类名尾缀数字不是胶片层序，勿当 index（否则 SIG2 污染 index=2，
 * L2_GND/L4_SIG2 唯一序匹配失败 → via_suppressed 漏写）。
 */
export function layerIndexFromCopperAlias(raw: string): string | null {
  const norm = normalizeLayerToken(raw);
  if (!/^(?:LYR|LAYER|LAY|L)?\d/i.test(norm)) return null;
  return layerIndexToken(raw);
}

/**
 * Map YES films onto copper layer names (norm / compact / subclass / unique index).
 */
export function filmYesFlagsForLayers(
  layerNames: string[],
  yesFilms: Set<string>,
): boolean[] {
  const filmList = [...yesFilms];
  const compactFilms = new Set(filmList.map(compactLayerToken));
  const subclassFilms = new Set(
    filmList
      .map(filmSubclassToken)
      .filter((s): s is string => !!s),
  );
  // compact 去层序前缀：4SIG2→SIG2，便于 L4_SIG2 ↔ SIG2。
  const subclassFromCompact = new Set(
    [...compactFilms]
      .map((c) => c.replace(/^\d+/, ""))
      .filter((s) => s.length >= 2),
  );
  const indexToFilms = new Map<string, string[]>();
  for (const f of filmList) {
    const idx = layerIndexToken(f);
    if (!idx) continue;
    const list = indexToFilms.get(idx) ?? [];
    list.push(f);
    indexToFilms.set(idx, list);
  }
  const indexToLayers = new Map<string, number[]>();
  layerNames.forEach((name, i) => {
    // 纯子类别名用铜叠 1-based 序（Cadence L01=顶铜）；带 Ln 前缀才用名内数字。
    const idx = layerIndexFromCopperAlias(name) ?? String(i + 1);
    const list = indexToLayers.get(idx) ?? [];
    list.push(i);
    indexToLayers.set(idx, list);
  });

  return layerNames.map((name, i) => {
    const norm = normalizeLayerToken(name);
    if (yesFilms.has(norm)) return true;
    const compact = compactLayerToken(name);
    if (compactFilms.has(compact)) return true;
    // L4_SIG2 ↔ SIG2 / L2_GND ↔ GND（胶片子类 = 层别名）。
    if (subclassFilms.has(norm) || subclassFromCompact.has(compact)) return true;
    const idx = layerIndexFromCopperAlias(name) ?? String(i + 1);
    const films = indexToFilms.get(idx);
    const layers = indexToLayers.get(idx);
    return !!films && films.length === 1 && !!layers && layers.length === 1 && layers[0] === i;
  });
}

/** @deprecated Use filmYesFlagsForLayers. */
export const viaSuppressFlagsForLayers = filmYesFlagsForLayers;

function parseFilmFlag(
  logText: string,
  flagRe: RegExp,
  accept: (value: string) => boolean,
): Set<string> {
  const out = new Set<string>();
  const parts = String(logText || "").split(FILM);
  for (let i = 1; i + 1 < parts.length; i += 2) {
    const name = parts[i] ?? "";
    const body = parts[i + 1] ?? "";
    const m = flagRe.exec(body);
    flagRe.lastIndex = 0;
    if (!m || !accept(m[1]!.toUpperCase())) continue;
    const tok = normalizeLayerToken(name);
    if (tok) out.add(tok);
  }
  return out;
}

/** Suppress YES|DYNAMIC → 待匹配胶片名集合。 */
export function parsePhotoplotSuppressYes(logText: string): Set<string> {
  return parseFilmFlag(
    logText,
    SUPPRESS,
    (v) => v === "YES" || v === "DYNAMIC",
  );
}

/** Suppress DYNAMIC 胶片：与 YES 分流，供 pin_suppressed=2。 */
export function parsePhotoplotSuppressDynamic(logText: string): Set<string> {
  return parseFilmFlag(logText, SUPPRESS, (v) => v === "DYNAMIC");
}

export function parsePhotoplotNegativeYes(logText: string): Set<string> {
  return parseFilmFlag(logText, PLOT_NEG, (v) => v === "YES");
}

function readPhotoplotLog(logPath: string): string | null {
  if (!fs.existsSync(logPath)) return null;
  try {
    return fs.readFileSync(logPath, "utf8");
  } catch {
    return null;
  }
}

/**
 * 导入落库：photoplot Suppress YES|DYNAMIC → via_suppressed。
 * 导出禁止再读 log（只读 layer_stack / GerberExportProfile）。
 */
export function loadArtworkViaSuppress(brdPath: string, layerNames: string[]): {
  flags: boolean[];
  dynamicFlags: boolean[];
  note: string;
} {
  const logPath = path.join(path.dirname(path.resolve(brdPath)), "audit", "photoplot.log");
  const text = readPhotoplotLog(logPath);
  if (text == null) {
    return {
      flags: layerNames.map(() => false),
      dynamicFlags: layerNames.map(() => false),
      note: "artwork Suppress：无 audit/photoplot.log，via_suppressed 保持 0",
    };
  }
  const films = parsePhotoplotSuppressYes(text);
  const flags = filmYesFlagsForLayers(layerNames, films);
  const dynamicFlags = filmYesFlagsForLayers(
    layerNames,
    parsePhotoplotSuppressDynamic(text),
  );
  const hit = layerNames.filter((_, i) => flags[i]).join("/");
  const dyn = layerNames.filter((_, i) => dynamicFlags[i]).join("/");
  return {
    flags,
    dynamicFlags,
    note: hit
      ? `artwork Suppress YES|DYNAMIC→via_suppressed：${hit}` +
        (dyn ? `；DYNAMIC→pin_suppressed=2：${dyn}` : "")
      : `artwork Suppress：无匹配 ETCH 的 YES|DYNAMIC（films=${[...films].slice(0, 8).join(",") || "∅"}）`,
  };
}

/**
 * 导入落库：photoplot Plot negative YES → plot_negative。
 */
function goldEtchAfterPads(gbrText: string): boolean {
  const layers: string[] = [];
  for (const line of String(gbrText || "").split(/\r?\n/)) {
    const m = /^G04 Layer:\s+(\S+)/i.exec(line.trim());
    if (m) layers.push(m[1]!.toUpperCase());
  }
  const etch = layers.findIndex((l) => l.startsWith("ETCH/"));
  const pad = layers.findIndex((l) => l.startsWith("PIN/") || l.startsWith("VIA"));
  return etch >= 0 && pad >= 0 && etch > pad;
}

// 铜菲林可以带板框、图框或层标签。带布置、装配等子类的组合菲林
// 也可能声明 ETCH，不能用它的线宽和绘制顺序覆盖这些铜菲林的设置。
const copperFilmClasses = new Set(["ETCH", "PIN", "VIA CLASS", "BOARD GEOMETRY", "DRAWING FORMAT"]);

function pickGoldCopperGerber(boardDir: string, files: string[]): string | null {
  const gerberDir = path.join(boardDir, "Gerber");
  let firstEtch: string | null = null;
  for (const name of files) {
    const full = path.join(gerberDir, name);
    try {
      const head = fs.readFileSync(full, "utf8").slice(0, 4000);
      const classes = Array.from(head.matchAll(/^G04 Layer:[ \t]*([^/\r\n]+)\//gim),
        (match) => match[1]!.trim().toUpperCase());
      if (!classes.includes("ETCH")) continue;
      // 同一用途的多个菲林仍按清单顺序。旧工程只有组合菲林时沿用该菲林。
      firstEtch ??= full;
      if (classes.every((filmClass) => copperFilmClasses.has(filmClass))) return full;
    } catch {
      /* skip unreadable film */
    }
  }
  return firstEtch;
}

/**
 * 导入落库：同目录金标胶片 `G04 Layer` 序。ETCH 在 PIN/VIA CLASS 之后
 * → 导出在 antipad Clear 后重铺无孔碎岛（45 L2 / 12 TOP）。
 * ETCH 在盘/孔之前（07 BOTTOM）则不重铺，避免盖回金标开窗。
 */
export function loadArtworkEtchAfterPads(
  brdPath: string,
  layerNames: string[],
): { flags: boolean[]; note: string } {
  const boardDir = path.dirname(path.resolve(brdPath));
  const flags = layerNames.map(() => false);
  const exportPath = path.join(boardDir, "audit", "export.json");
  if (!fs.existsSync(exportPath)) {
    return { flags, note: "artwork film order：无 audit/export.json，碎岛不延后重铺" };
  }
  let stack: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(fs.readFileSync(exportPath, "utf8")) as {
      copper_stack_top_to_bottom?: Record<string, unknown>;
    };
    stack = raw.copper_stack_top_to_bottom ?? {};
  } catch {
    return { flags, note: "artwork film order：export.json 无法解析" };
  }
  const keys = Object.keys(stack);
  if (keys.length !== layerNames.length) {
    return { flags, note: `artwork film order：copper_stack ${keys.length} ≠ 铜层 ${layerNames.length}` };
  }
  const hit: string[] = [];
  for (let i = 0; i < layerNames.length; i++) {
    const files = stack[keys[i]!];
    const list = Array.isArray(files) ? files.map(String) : typeof files === "string" ? [files] : [];
    const gbr = pickGoldCopperGerber(boardDir, list);
    if (!gbr) continue;
    try {
      flags[i] = goldEtchAfterPads(fs.readFileSync(gbr, "utf8").slice(0, 4000));
    } catch {
      flags[i] = false;
    }
    if (flags[i]) hit.push(layerNames[i]!);
  }
  return {
    flags,
    note: hit.length
      ? `artwork film ETCH after PIN/VIA→碎岛延后重铺：${hit.join("/")}`
      : "artwork film order：无 ETCH 后置胶片，碎岛不延后重铺",
  };
}

/** 金标铜胶片是否绘制 BOARD GEOMETRY/OUTLINE。 */
export function loadArtworkFilmOutline(
  brdPath: string,
  layerNames: string[],
): { flags: boolean[]; undefZero: boolean[]; widths?: (number | undefined)[]; note: string } {
  const boardDir = path.dirname(path.resolve(brdPath));
  const flags = layerNames.map(() => false);
  const undefZero = layerNames.map(() => false);
  // 按物理层保留胶片的未定义线宽，单位与板单位相同。未启用 OUTLINE 的层不参与。
  const widths = new Array<number | undefined>(layerNames.length);
  const exportPath = path.join(boardDir, "audit", "export.json");
  if (!fs.existsSync(exportPath)) {
    return { flags, undefZero, note: "artwork film outline：无 audit/export.json" };
  }
  let stack: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(fs.readFileSync(exportPath, "utf8")) as {
      copper_stack_top_to_bottom?: Record<string, unknown>;
    };
    stack = raw.copper_stack_top_to_bottom ?? {};
  } catch {
    return { flags, undefZero, note: "artwork film outline：export.json 无法解析" };
  }
  const keys = Object.keys(stack);
  if (keys.length !== layerNames.length) {
    return {
      flags,
      undefZero,
      note: `artwork film outline：copper_stack ${keys.length} ≠ 铜层 ${layerNames.length}`,
    };
  }
  const hit: string[] = [];
  for (let i = 0; i < layerNames.length; i++) {
    const files = stack[keys[i]!];
    const list = Array.isArray(files) ? files.map(String) : typeof files === "string" ? [files] : [];
    const gbr = pickGoldCopperGerber(boardDir, list);
    if (!gbr) continue;
    try {
      const head = fs.readFileSync(gbr, "utf8").slice(0, 4000);
      flags[i] = /G04 Layer:\s+BOARD GEOMETRY\/OUTLINE/i.test(head);
      // 胶片头 UndefLineWidth=0：源宽为 0 的 LINE 不出图（金标 47 零宽链无笔画）。
      const undef = head.match(/G04 UndefLineWidth:\s*([0-9.]+)/i);
      undefZero[i] = !!undef && Number(undef[1]) <= 0;
      if (flags[i]) widths[i] = undef && Number.isFinite(Number(undef[1])) ? Number(undef[1]) : 0;
    } catch {
      flags[i] = false;
    }
    if (flags[i]) hit.push(layerNames[i]!);
  }
  return {
    flags,
    undefZero,
    widths,
    note: hit.length
      ? `artwork film BOARD GEOMETRY/OUTLINE→铜层描板框：${hit.join("/")}`
      : "artwork film outline：铜胶片无 BOARD GEOMETRY/OUTLINE",
  };
}

/** 金标铜胶片是否绘制 BOARD GEOMETRY/TOOLING_CORNERS。 */
export function loadArtworkFilmTooling(
  brdPath: string,
  layerNames: string[],
): { flags: boolean[]; note: string } {
  const boardDir = path.dirname(path.resolve(brdPath));
  const flags = layerNames.map(() => false);
  const exportPath = path.join(boardDir, "audit", "export.json");
  if (!fs.existsSync(exportPath)) {
    return { flags, note: "artwork film tooling：无 audit/export.json" };
  }
  let stack: Record<string, unknown> = {};
  try {
    const raw = JSON.parse(fs.readFileSync(exportPath, "utf8")) as {
      copper_stack_top_to_bottom?: Record<string, unknown>;
    };
    stack = raw.copper_stack_top_to_bottom ?? {};
  } catch {
    return { flags, note: "artwork film tooling：export.json 无法解析" };
  }
  const keys = Object.keys(stack);
  if (keys.length !== layerNames.length) {
    return {
      flags,
      note: `artwork film tooling：copper_stack ${keys.length} ≠ 铜层 ${layerNames.length}`,
    };
  }
  const hit: string[] = [];
  for (let i = 0; i < layerNames.length; i++) {
    const files = stack[keys[i]!];
    const list = Array.isArray(files) ? files.map(String) : typeof files === "string" ? [files] : [];
    const gbr = pickGoldCopperGerber(boardDir, list);
    if (!gbr) continue;
    try {
      const head = fs.readFileSync(gbr, "utf8").slice(0, 4000);
      flags[i] = /G04 Layer:\s+BOARD GEOMETRY\/TOOLING_CORNERS/i.test(head);
    } catch {
      flags[i] = false;
    }
    if (flags[i]) hit.push(layerNames[i]!);
  }
  return {
    flags,
    note: hit.length
      ? `artwork film BOARD GEOMETRY/TOOLING_CORNERS→铜层工艺字：${hit.join("/")}`
      : "artwork film tooling：铜胶片无 BOARD GEOMETRY/TOOLING_CORNERS",
  };
}


/** 只在本次导入使用，作用域为单一铜胶片。 */
export interface PinFilm {
  regularReliefs: Set<string>;
  darkFlashes: Map<string, Set<number>>;
}

/** 只接受完整名称唯一对应的胶片，保留层号后的全部子类名称。 */
export function pinFilmDeclarations(text: string, names: string[]): PinFilm[] {
  const canonical = (s: string) => s.trim().toUpperCase().replace(/^LAYER(?=\d)/, "L");
  const blocks = new Map<string,string>();
  for (const b of text.split(/PROCESSING FILM\s*</i).slice(1)) {
    const end = b.indexOf(">");
    if (end <= 0) continue;
    const name = canonical(b.slice(0,end));
    blocks.set(name, blocks.has(name) ? "" : b.slice(end+1));
  }
  return names.map(name => {
    const block = blocks.get(canonical(name)) ?? "";
    const regularReliefs = new Set<string>(), darkFlashes = new Map<string, Set<number>>();
    // 热闪替代警告只用于该负片的指定栈，不能跨层继承。
    if (/Plot negative\s+YES\b/i.test(block)) {
      const warning = /No thermal flash for padstack "([^"\r\n]+)",\s*regular pad used\./gi;
      for (const m of block.matchAll(warning)) regularReliefs.add(m[1]!);
    } else if (/Plot negative\s+NO\b/i.test(block)) {
      // 非镜像正片按千分之一度核对实例角度，不用尺寸相似性推断符号。
      const flash = /^\s*FLASH SYM\s+(\S+)\s+(-?\d+\.\d{3})\s+NO\s+DARK\s*$/gm;
      for (const m of block.matchAll(flash)) {
        const angles = darkFlashes.get(m[1]!) ?? new Set<number>();
        angles.add(Math.round(Number(m[2])*1000));
        darkFlashes.set(m[1]!, angles);
      }
    }
    return { regularReliefs, darkFlashes };
  });
}

export function loadArtworkPlotNegative(
  logOrBoardDir: string,
  layerNames: string[],
): { flags: boolean[]; note: string; boardOutline?: boolean; solderPadStacks?: Set<string>;
     pinFilms?: PinFilm[] } {
  let logPath = path.resolve(logOrBoardDir);
  if (!logPath.endsWith("photoplot.log")) {
    const asFile = path.join(logPath, "photoplot.log");
    const asAudit = path.join(logPath, "audit", "photoplot.log");
    logPath = fs.existsSync(asFile) ? asFile : asAudit;
  }
  const text = readPhotoplotLog(logPath);
  if (text == null) {
    return {
      flags: layerNames.map(() => false),
      note: "artwork Plot negative：无 photoplot.log",
    };
  }
  const films = parsePhotoplotNegativeYes(text);
  // PIN 独立胶片不能从其它负片继承极性或热闪方式。重复声明不选片。
  const blocks = text.split(/PROCESSING FILM\s*</i).slice(1).filter(b => /^\s*TOP_SOLDERPAD\s*>/i.test(b));
  const pinFilm = blocks.length === 1 ? blocks[0]! : "";
  const solderPadStacks = new Set<string>();
  if (usesBoardOutline("PROCESSING FILM <" + pinFilm)) {
    // 替代警告按源栈发布，同一胶片其它栈可能仍有真实热闪。
    const regular = /No thermal flash for padstack "([^"\r\n]+)",\s*regular pad used\./gi;
    for (const match of pinFilm.matchAll(regular)) solderPadStacks.add(match[1]!);
  }
  const flags = filmYesFlagsForLayers(layerNames, films);
  const hit = layerNames.filter((_, i) => flags[i]).join("/");
  return {
    flags,
    boardOutline: usesBoardOutline(text),
    pinFilms: pinFilmDeclarations(text, layerNames),
    solderPadStacks,
    note: hit
      ? `artwork Plot negative YES：${hit}`
      : `artwork Plot negative：无匹配（films=${[...films].slice(0, 8).join(",") || "∅"}）`,
  };
}

/** 丝印和独立板框的未定义笔宽，值为设计单位。重复声明不选用。 */
export function artworkLineWidths(brdPath: string): Map<string, number> {
  const widths = new Map<string, number>();
  const log = readPhotoplotLog(path.join(path.dirname(brdPath), "audit", "photoplot.log"));
  if (!log) return widths;
  const films = Array.from(log.matchAll(FILM));
  const seen = new Set<string>();
  films.forEach((film, i) => {
    const raw = film[1]!.trim().toUpperCase();
    // 同一面的短名和全名共享去重键，不能因别名不同就取第一个。
    const name = ["SST", "TOP_OVERLAY", "SILKSCREEN_TOP", "TOPSILK"].includes(raw) ? "SILK_TOP"
      : ["SSB", "SILK_BOT", "BOTTOM_OVERLAY", "SILKSCREEN_BOTTOM", "BOTSILK"].includes(raw) ? "SILK_BOTTOM" : raw;
    if (name !== "SILK_TOP" && name !== "SILK_BOTTOM" && name !== "OUTLINE") return;
    if (seen.has(name)) {
      widths.delete(name);
      return;
    }
    seen.add(name);
    const body = log.slice(film.index! + film[0].length, films[i + 1]?.index);
    const matches = Array.from(body.matchAll(/^[ \t]*Undefined line width[ \t]+([0-9]+(?:\.[0-9]+)?)[ \t]*$/gim));
    const value = Number(matches[0]?.[1]);
    if (matches.length === 1 && Number.isFinite(value)) widths.set(name, value);
  });
  return widths;
}
