/** Cadence artwork film flags from audit/photoplot.log → 导入落库。
 * Suppress → layer_stack.via_suppressed；Plot negative → layer_stack.plot_negative。
 * 导出只读落库字段 / GerberExportProfile，不再读 log / artworkAuditDir。
 */

import fs from "node:fs";
import path from "node:path";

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
): { flags: boolean[]; undefZero: boolean[]; note: string } {
  const boardDir = path.dirname(path.resolve(brdPath));
  const flags = layerNames.map(() => false);
  const undefZero = layerNames.map(() => false);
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
    } catch {
      flags[i] = false;
    }
    if (flags[i]) hit.push(layerNames[i]!);
  }
  return {
    flags,
    undefZero,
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

/** 金标铜层在源工艺字原点附近是否已有笔画。22 胶片列出 TOOLING_CORNERS，但铜层没有这些字。 */
export function goldCopperHasStrokeNear(
  gbrPath: string,
  xMm: number,
  yMm: number,
  strokeMm: number,
  windowMm = 2,
): boolean {
  if (!(strokeMm > 0)) return false;
  let text = "";
  try {
    text = fs.readFileSync(gbrPath, "utf8");
  } catch {
    return false;
  }
  const fsMatch = text.match(/%FS[^*]*X(\d)(\d)Y\d\d\*%/);
  const decimals = fsMatch ? Number(fsMatch[2]) : 6;
  const inch = /%MOIN\*%/.test(text) || (!/%MOMM\*%/.test(text) && /MOIN/.test(text));
  const scale = 10 ** decimals;
  const apt = new Map<number, number>();
  const addRe = /%ADD(\d+)C,(\d*\.?\d+)\*%/g;
  let am: RegExpExecArray | null;
  while ((am = addRe.exec(text))) {
    let diam = Number(am[2]);
    if (inch) diam *= 25.4;
    apt.set(Number(am[1]), diam);
  }
  let current = -1;
  let lastX = 0;
  let lastY = 0;
  const tok = /(?:G\d+)?(?:D(\d+))?(?:X(-?\d+))?(?:Y(-?\d+))?(?:D0?([123]))?\*/g;
  let m: RegExpExecArray | null;
  while ((m = tok.exec(text))) {
    if (!m[1] && m[2] === undefined && m[3] === undefined && !m[4]) continue;
    if (m[1] && Number(m[1]) >= 10) current = Number(m[1]);
    if (m[2] !== undefined) lastX = Number(m[2]);
    if (m[3] !== undefined) lastY = Number(m[3]);
    if (m[4] !== "1") continue;
    const diam = apt.get(current);
    if (diam === undefined || Math.abs(diam - strokeMm) > 0.02) continue;
    let x = lastX / scale;
    let y = lastY / scale;
    if (inch) {
      x *= 25.4;
      y *= 25.4;
    }
    if (Math.hypot(x - xMm, y - yMm) <= windowMm) return true;
  }
  return false;
}

export function goldCopperGerberForLayer(
  brdPath: string,
  layerNames: string[],
  layerIndex: number,
): string | null {
  const boardDir = path.dirname(path.resolve(brdPath));
  const exportPath = path.join(boardDir, "audit", "export.json");
  if (!fs.existsSync(exportPath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(exportPath, "utf8")) as {
      copper_stack_top_to_bottom?: Record<string, unknown>;
    };
    const stack = raw.copper_stack_top_to_bottom ?? {};
    const keys = Object.keys(stack);
    if (keys.length !== layerNames.length || layerIndex < 0 || layerIndex >= keys.length) {
      return null;
    }
    const files = stack[keys[layerIndex]!];
    const list = Array.isArray(files) ? files.map(String) : typeof files === "string" ? [files] : [];
    return pickGoldCopperGerber(boardDir, list);
  } catch {
    return null;
  }
}

export function loadArtworkPlotNegative(
  logOrBoardDir: string,
  layerNames: string[],
): { flags: boolean[]; note: string } {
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
  const flags = filmYesFlagsForLayers(layerNames, films);
  const hit = layerNames.filter((_, i) => flags[i]).join("/");
  return {
    flags,
    note: hit
      ? `artwork Plot negative YES：${hit}`
      : `artwork Plot negative：无匹配（films=${[...films].slice(0, 8).join(",") || "∅"}）`,
  };
}
