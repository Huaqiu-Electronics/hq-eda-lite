/** Cadence artwork film flags from audit/photoplot.log → 导入落库。
 * Suppress → layer_stack.via_suppressed；Plot negative → layer_stack.plot_negative。
 * 导出只读落库字段 / GerberExportProfile，不再读 log / artworkAuditDir。
 */

import fs from "node:fs";
import path from "node:path";

const FILM = /PROCESSING FILM\s*<\s*([^>]*?)\s*>/gi;
/** Cadence 三态：YES / NO / DYNAMIC；YES 与 DYNAMIC 均落库 via_suppressed=1（导出只读表）。 */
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
 * Map YES films onto copper layer names (norm / compact / unique index).
 */
export function filmYesFlagsForLayers(
  layerNames: string[],
  yesFilms: Set<string>,
): boolean[] {
  const filmList = [...yesFilms];
  const compactFilms = new Set(filmList.map(compactLayerToken));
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
    // 名中无数字时用铜叠 1-based 序（Cadence L01=顶铜），与胶片 L0N 对齐。
    const idx = layerIndexToken(name) ?? String(i + 1);
    const list = indexToLayers.get(idx) ?? [];
    list.push(i);
    indexToLayers.set(idx, list);
  });

  return layerNames.map((name, i) => {
    const norm = normalizeLayerToken(name);
    if (yesFilms.has(norm)) return true;
    const compact = compactLayerToken(name);
    if (compactFilms.has(compact)) return true;
    const idx = layerIndexToken(name) ?? String(i + 1);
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
  note: string;
} {
  const logPath = path.join(path.dirname(path.resolve(brdPath)), "audit", "photoplot.log");
  const text = readPhotoplotLog(logPath);
  if (text == null) {
    return {
      flags: layerNames.map(() => false),
      note: "artwork Suppress：无 audit/photoplot.log，via_suppressed 保持 0",
    };
  }
  const films = parsePhotoplotSuppressYes(text);
  const flags = filmYesFlagsForLayers(layerNames, films);
  const hit = layerNames.filter((_, i) => flags[i]).join("/");
  return {
    flags,
    note: hit
      ? `artwork Suppress YES|DYNAMIC→via_suppressed：${hit}`
      : `artwork Suppress：无匹配 ETCH 的 YES|DYNAMIC（films=${[...films].slice(0, 8).join(",") || "∅"}）`,
  };
}

/**
 * 导入落库：photoplot Plot negative YES → plot_negative。
 */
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
