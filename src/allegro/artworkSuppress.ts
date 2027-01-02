/** 仅按片名和极性关联原生铜片与本次出片声明。 */
import fs from "node:fs";
import { copperFilms, type CopperFilm } from "./copperFilm.js";
import { readEtchLayerEntries } from "./layers.js";
import { readStringTable } from "./strings.js";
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

/** Standalone flag lookup accepts exact names only. Physical mapping belongs to copperFilms. */
export function filmYesFlagsForLayers(layerNames: string[], yesFilms: Set<string>): boolean[] {
  const keys = new Set([...yesFilms].map(s => s.trim().toUpperCase()));
  return layerNames.map(s => keys.has(s.trim().toUpperCase()));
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

/** 同目录 Gerber 与历史 audit 目录都可能保存本次出片日志。内容冲突时不选用。 */
export function findPhotoplotLogInDir(dir: string): string | null {
  const hits = ["audit/photoplot.log", "Gerber/photoplot.log", "photoplot.log"]
    .map((rel) => path.join(dir, rel))
    .filter((file) => fs.existsSync(file));
  if (!hits.length) return null;
  const texts = hits.map((file) => readPhotoplotLog(file));
  if (texts.some((text) => text == null)) return null;
  if (texts.some((text) => text !== texts[0])) return null;
  return texts[0]!;
}

export function findPhotoplotLog(brdPath: string): string | null {
  return findPhotoplotLogInDir(path.dirname(brdPath));
}

/** 与主导入共用板内制片链。单独的日志诊断不会回写任何板参数。 */
export function loadArtworkViaSuppress(brdPath: string, layerNames: string[]): {
  flags: boolean[];
  dynamicFlags: boolean[];
  note: string;
} {
  const films = boardFilms(brdPath,layerNames);
  return { flags: films.map(f=>!!f?.suppressUnused), dynamicFlags: films.map(f=>!!f?.suppressDynamic),
    note: "BRD 原生制片组未连盘设置" };
}

function boardFilms(brdPath: string, layerNames: string[]) {
  if (!fs.existsSync(brdPath)) return layerNames.map(() => undefined);
  const data = fs.readFileSync(brdPath);
  const { names, objectStart } = readStringTable(data);
  // 只有板内物理层与请求顺序一致时才能将设计选项映射到胶片。
  // 独立诊断保留无 ETCH 表的旧胶片读取能力，主导入仍要求合法的 ETCH 表。
  let etch;
  try { etch = readEtchLayerEntries(data,names,objectStart); }
  catch { etch = undefined; }
  return copperFilms(data,objectStart,names,layerNames,undefined,etch,plottedFilmPolarities(brdPath));
}
/** Standalone API uses the same board decoder as the import pipeline. */
export function loadArtworkEtchAfterPads(brdPath: string, layerNames: string[]) {
  const films = boardFilms(brdPath,layerNames);
  return { flags: films.map(f => !!f?.etchAfterPads), note: "BRD FILM 成员绘制顺序" };
}

/** Duplicate names never authorize merging settings from separate plot jobs. */
function exactBlocks(text: string) {
  const blocks = new Map<string,string>();
  for (const block of text.split(/PROCESSING FILM\s*</i).slice(1)) {
    const end = block.indexOf(">");
    if (end <= 0) continue;
    const name = block.slice(0,end).trim().toUpperCase();
    blocks.set(name,blocks.has(name) ? "" : block.slice(end+1));
  }
  return blocks;
}

/** 只接纳名称和极性均明确的出片记录，重名段由 exactBlocks 作废。 */
export function plottedFilmPolarities(brdPath: string) {
  const plotted = new Map<string,boolean>();
  for (const [name,body] of exactBlocks(findPhotoplotLog(brdPath) ?? "")) {
    const value = PLOT_NEG.exec(body)?.[1];
    if (value) plotted.set(name,value.toUpperCase() === "YES");
  }
  return plotted;
}

/** 出片日志中唯一出现的胶片名，用于在同层多张铜片中确定实际出片的一张。 */
export function plottedFilmNames(brdPath: string): Set<string> {
  const blocks = exactBlocks(findPhotoplotLog(brdPath) ?? "");
  return new Set([...blocks].filter(([, body]) => body).map(([name]) => name));
}

/** The BRD owns polarity and identifies the only eligible plot block. */
export function copperPlotOptions(text: string, films: (CopperFilm | undefined)[]) {
  const blocks = exactBlocks(text);
  const parameters = (name:string) => [...text.matchAll(new RegExp("^[ \\t]*"+name+"[ \\t]+(\\S+)[ \\t]*\\r?$","gm"))];
  const scale=parameters("SCALE"), units=parameters("OUTPUT-UNITS");
  const single = scale.length===1 && Number(scale[0]![1])===1 && units.length===1 &&
    (units[0]![1]==="MM" || units[0]![1]==="INCHES");
  return films.map(film => {
    let body = film ? blocks.get(film.name) ?? "" : "";
    if (PLOT_NEG.exec(body)?.[1]?.toUpperCase() !== (film?.negative ? "YES" : "NO")) body = "";
    const mode = SUPPRESS.exec(body)?.[1]?.toUpperCase();
    const tools=single && mode==="DYNAMIC" && film?.pin && !film.negative ? darkPinTools(body) : undefined;
    return { tools, declared: mode === "YES" || mode === "NO" || mode === "DYNAMIC",
      suppress: mode === "YES" || mode === "DYNAMIC", dynamic: mode === "DYNAMIC", pins: pinOptions(body) };
  });
}

/** Only a complete, unscaled positive film can exclude an unused PIN tool.
 * Tool dimensions are printed to five decimals in OUTPUT-UNITS, independent of FORMAT.
 * The table has no coordinates. It cannot identify individual pads or CLEAR exposures.
 */
function darkPinTools(body: string) {
  const records = body.split(/^[ \t]*APERTURES USED:[ \t]*\r?$/m);
  if (records.length !== 2) return;
  const header = records[0]!, lines = records[1]!.trim().split(/\r?\n/).map(s => s.trim());
  const fields = ["Plot negative", "Draw holes only", "Suppress unconnected internal pads"];
  const expected = ["NO", "NO", "DYNAMIC"];
  for (const [i,key] of fields.entries()) {
    const values = [...header.matchAll(new RegExp("^[ \\t]*"+key+"[ \\t]+(\\S+)[ \\t]*\\r?$","gm"))];
    if (values.length !== 1 || values[0]![1] !== expected[i]) return;
  }
  // A truncated table, unknown row or missing completion line leaves both modes undecided.
  if (!/^-+$/.test(lines[0]!) || lines[1]?.replace(/\s+/g," ") !== "TYPE SIZE/NAME ROT MIRROR MODE" ||
      !/^-+$/.test(lines[2]!)) return;
  const tools = new Set<string>();
  for (const line of lines.slice(3)) {
    if (!line) continue;
    if (/^.+ created (?:with warnings|successfully)$/.test(line)) return tools.size ? tools : undefined;
    const fields = line.split(/\s+/);
    if (fields.at(-1) === "CLEAR") continue;
    if (fields.at(-1) !== "DARK") return;
    const [kind,x,sep,y] = fields;
    if (kind!=="CIRCLE" && kind!=="SQUARE" && kind!=="OBLONG") return;
    const size = (v?:string) => v && /^\d+\.\d{5}$/.test(v) ? Number(v.replace(".","")) : 0;
    const w=size(x), h=kind==="OBLONG" ? size(y) : w;
    if (!w || !h || (kind==="OBLONG" && sep!=="x")) return;
    // Use both local dimensions. Rotation and mirror cannot alter a tool's local dimensions.
    tools.add(kind+"/"+w+"/"+h);
  }
}

export function readCopperPlotOptions(brdPath: string, films: (CopperFilm | undefined)[]) {
  const logged = findPhotoplotLog(brdPath);
  const text = logged ?? "";
  return { layers: copperPlotOptions(text,films), logPresent: logged != null,
    metricOutput: photoplotMetricOutput(text), inchDigits: photoplotInchDigits(text), ...outlineOptions(text) };
}

/** 出片日志明确声明 INCHES 且 FORMAT 小数位少于 6 时，返回该坐标小数位。 */
export function photoplotInchDigits(text: string): number {
  const units = [...text.matchAll(/^[ \t]*OUTPUT-UNITS[ \t]+(\S+)[ \t]*\r?$/gm)].map(m => m[1]!.toUpperCase());
  if (!units.length || units.some(u => u !== "INCHES")) return 0;
  const formats = new Set([...text.matchAll(/^[ \t]*FORMAT[ \t]+\d\.(\d)[ \t]*\r?$/gm)].map(m => Number(m[1])));
  if (formats.size !== 1) return 0;
  const digits = [...formats][0]!;
  return digits >= 1 && digits < 6 ? digits : 0;
}

/** 出片日志参数段明确声明 OUTPUT-UNITS MM 时，胶片坐标按毫米网格输出。 */
export function photoplotMetricOutput(text: string): boolean {
  const units = [...text.matchAll(/^[ \t]*OUTPUT-UNITS[ \t]+(\S+)[ \t]*\r?$/gm)].map(m => m[1]!.toUpperCase());
  return units.length > 0 && units.every(u => u === "MM");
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
    return pinOptions(block);
  });
}

function pinOptions(block: string): PinFilm {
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
}

function outlineOptions(text: string) {
  // PIN 独立胶片不能从其它负片继承极性或热闪方式。重复声明不选片。
  const blocks = text.split(/PROCESSING FILM\s*</i).slice(1).filter(b => /^\s*TOP_SOLDERPAD\s*>/i.test(b));
  const pinFilm = blocks.length === 1 ? blocks[0]! : "";
  const solderPadStacks = new Set<string>();
  if (usesBoardOutline("PROCESSING FILM <" + pinFilm)) {
    // 替代警告按源栈发布，同一胶片其它栈可能仍有真实热闪。
    const regular = /No thermal flash for padstack "([^"\r\n]+)",\s*regular pad used\./gi;
    for (const match of pinFilm.matchAll(regular)) solderPadStacks.add(match[1]!);
  }
  return { boardOutline: usesBoardOutline(text), solderPadStacks };
}

export function loadArtworkPlotNegative(
  logOrBoardDir: string,
  layerNames: string[],
): { flags: boolean[]; note: string; boardOutline?: boolean; solderPadStacks?: Set<string>;
     pinFilms?: PinFilm[] } {
  const resolved = path.resolve(logOrBoardDir);
  const text = resolved.endsWith("photoplot.log")
    ? readPhotoplotLog(resolved)
    : findPhotoplotLogInDir(resolved);
  if (text == null) {
    return {
      flags: layerNames.map(() => false),
      note: "artwork Plot negative：无 photoplot.log",
    };
  }
  const films = parsePhotoplotNegativeYes(text);
  const { solderPadStacks, boardOutline } = outlineOptions(text);
  // Standalone log inspection has no board chain. Use only exact film names.
  const blocks = exactBlocks(text);
  const bodies = layerNames.map(name => blocks.get(name.trim().toUpperCase()) ?? "");
  const flags = bodies.map(body => PLOT_NEG.exec(body)?.[1]?.toUpperCase() === "YES");
  const hit = layerNames.filter((_, i) => flags[i]).join("/");
  return {
    flags,
    boardOutline,
    pinFilms: bodies.map(pinOptions),
    solderPadStacks,
    note: hit
      ? `artwork Plot negative YES：${hit}`
      : `artwork Plot negative：无匹配（films=${[...films].slice(0, 8).join(",") || "∅"}）`,
  };
}

/** 丝印和独立板框的未定义笔宽，值为设计单位。重复声明不选用。 */
export function artworkLineWidths(brdPath: string): Map<string, number> {
  const widths = new Map<string, number>();
  const log = findPhotoplotLog(brdPath);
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
