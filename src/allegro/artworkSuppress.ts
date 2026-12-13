/** Cadence artwork film flags from audit/photoplot.log (gold plot settings). */

import fs from "node:fs";
import path from "node:path";

const FILM = /PROCESSING FILM\s*<\s*([^>]*?)\s*>/gi;
const SUPPRESS = /Suppress unconnected internal pads\s+(YES|NO)/i;

/** Normalize film / ETCH names for Suppress matching (L3-SIG1 ↔ L3_SIG1). */
export function normalizeLayerToken(raw: string): string {
  return String(raw || "")
    .trim()
    .replace(/\.gbr$/i, "")
    .replace(/[\s.-]+/g, "_")
    .toUpperCase();
}

/**
 * Compact identity for Cadence film ↔ subclass: strip separators and LYR/L prefixes.
 * LYR15_GND7 ↔ L15-GND7 ↔ 15GND7；ly2gnd ↔ LY2_GND.
 */
export function compactLayerToken(raw: string): string {
  let t = normalizeLayerToken(raw).replace(/_/g, "");
  t = t.replace(/^(LYR|LAYER)/, "");
  // Cadence: LY2_GND / L2-GND1 / ly5pwr → leading index digits.
  t = t.replace(/^LY?(?=\d)/, "");
  return t;
}

/** Leading copper index embedded in film/layer names (2 from LY2_GND / LYR02). */
export function layerIndexToken(raw: string): string | null {
  const c = compactLayerToken(raw);
  const m = /^(\d+)/.exec(c);
  if (!m) return null;
  // LYR02 ↔ L2：去掉前导零，保留纯 0。
  return String(Number(m[1]));
}

/**
 * Parse photoplot.log: film name → Suppress YES.
 * Returns normalized film tokens that enable unused-pad suppression.
 */
export function parsePhotoplotSuppressYes(logText: string): Set<string> {
  const out = new Set<string>();
  const parts = String(logText || "").split(FILM);
  // split keeps captures: [pre, name0, body0, name1, body1, ...]
  for (let i = 1; i + 1 < parts.length; i += 2) {
    const name = parts[i] ?? "";
    const body = parts[i + 1] ?? "";
    const m = SUPPRESS.exec(body);
    SUPPRESS.lastIndex = 0;
    if (!m || m[1]!.toUpperCase() !== "YES") continue;
    const tok = normalizeLayerToken(name);
    if (tok) out.add(tok);
  }
  return out;
}

/**
 * Map Suppress-YES films onto copper layer names.
 * Match by normalized / compact token, or unique shared layer-index digit
 * (ly5pwr ↔ LY5_GND when only one copper name carries "5").
 */
export function viaSuppressFlagsForLayers(
  layerNames: string[],
  suppressFilms: Set<string>,
): boolean[] {
  const filmList = [...suppressFilms];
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
    const idx = layerIndexToken(name);
    if (!idx) return;
    const list = indexToLayers.get(idx) ?? [];
    list.push(i);
    indexToLayers.set(idx, list);
  });

  return layerNames.map((name, i) => {
    const norm = normalizeLayerToken(name);
    if (suppressFilms.has(norm)) return true;
    const compact = compactLayerToken(name);
    if (compactFilms.has(compact)) return true;
    const idx = layerIndexToken(name);
    if (!idx) return false;
    const films = indexToFilms.get(idx);
    const layers = indexToLayers.get(idx);
    // Unique film index ↔ unique copper index (Cadence film embeds layer number).
    return !!films && films.length === 1 && !!layers && layers.length === 1 && layers[0] === i;
  });
}

/**
 * Load sibling audit/photoplot.log next to board.brd when present.
 * Missing log → empty (no via_suppressed); do not guess from pour/traces.
 */
export function loadArtworkViaSuppress(brdPath: string, layerNames: string[]): {
  flags: boolean[];
  note: string;
} {
  const logPath = path.join(path.dirname(path.resolve(brdPath)), "audit", "photoplot.log");
  if (!fs.existsSync(logPath)) {
    return {
      flags: layerNames.map(() => false),
      note: "artwork Suppress：无 audit/photoplot.log，via_suppressed 保持 0",
    };
  }
  let text = "";
  try {
    text = fs.readFileSync(logPath, "utf8");
  } catch (e) {
    return {
      flags: layerNames.map(() => false),
      note: `artwork Suppress：读 photoplot.log 失败（${e instanceof Error ? e.message : String(e)}）`,
    };
  }
  const films = parsePhotoplotSuppressYes(text);
  const flags = viaSuppressFlagsForLayers(layerNames, films);
  const hit = layerNames.filter((_, i) => flags[i]).join("/");
  return {
    flags,
    note: hit
      ? `artwork Suppress YES→via_suppressed：${hit}`
      : `artwork Suppress：photoplot 无匹配 ETCH 的 YES（films=${[...films].slice(0, 8).join(",") || "∅"}）`,
  };
}
