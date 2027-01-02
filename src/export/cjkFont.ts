/**
 * 解析 TrueType/OpenType 字体路径（中文等非 Hershey 字符）。
 * 仅 TTF/OTF 给默认 CJK；KiCad 绘图可用 TTC（FreeType）。
 */
import fs from "fs";
import os from "os";
import path from "path";
import { createHash } from "crypto";
import { execFileSync } from "child_process";
import { decodeBlobCell } from "../../orm/codec/plainText";
import type { ProjectTables } from "../../orm";
import { readSfntOs2Style } from "../infra/sfntStyle.js";

/** fontconfig 族名探测缓存（KiCad 用同一套；文件名模糊命中≠fc 可解析）。 */
const fcFamilyCache = new Map<string, boolean>();

const ENV_KEYS = ["HQPCB_FONT", "HQPCB_CJK_FONT", "PCB_CJK_FONT"];

/** 常见单文件 CJK / Unicode 字体候选（按平台） */
const CANDIDATES: string[] = [
  // macOS
  "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
  "/Library/Fonts/Arial Unicode.ttf",
  // 用户字体（可选）
  path.join(process.env.HOME || "", "Library/Fonts/Arial Unicode.ttf"),
  // Linux
  "/usr/share/fonts/truetype/arphic/uming.ttc", // TTC — 会跳过
  "/usr/share/fonts/opentype/noto/NotoSansCJKsc-Regular.otf",
  "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
  "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
  "/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf",
  // Windows
  "C:/Windows/Fonts/arialuni.ttf",
  "C:/Windows/Fonts/msyh.ttf",
  "C:/Windows/Fonts/simhei.ttf",
];

function isUsableFontFile(p: string): boolean {
  if (!p) return false;
  const abs = path.resolve(p);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return false;
  const lower = abs.toLowerCase();
  // opentype.js 不读 ttc
  if (lower.endsWith(".ttc")) return false;
  return lower.endsWith(".ttf") || lower.endsWith(".otf") || lower.endsWith(".otc");
}

let cachedDefault: string | null | undefined;

/**
 * 默认 CJK 字体（缓存）。可用环境变量 HQPCB_FONT / HQPCB_CJK_FONT 覆盖。
 */
export function resolveDefaultCjkFont(): string | null {
  if (cachedDefault !== undefined) return cachedDefault;
  for (const key of ENV_KEYS) {
    const v = process.env[key];
    if (v && isUsableFontFile(v)) {
      cachedDefault = path.resolve(v);
      return cachedDefault;
    }
  }
  for (const c of CANDIDATES) {
    if (isUsableFontFile(c)) {
      cachedDefault = path.resolve(c);
      return cachedDefault;
    }
  }
  cachedDefault = null;
  return null;
}

/**
 * 是否需要 TTF（显式 ttfont / 字体类型暗示 / Altium 非 ASCII）。
 * KiCad Stroke（preferStroke）：超表字符由 Newstroke 绘 '?'，勿切 TTF
 * （045「SIM ↓」曾填轮廓 G36，与金标 XOR ~1.13 mm²）。
 */
export function textNeedsTtf(
  text: string,
  opts?: {
    isUseTtfonts?: boolean;
    fontType?: string;
    fontFamily?: string;
    preferStroke?: boolean;
  }
): boolean {
  if (opts?.isUseTtfonts) return true;
  const ft = String(opts?.fontType || "").toLowerCase();
  if (ft.includes("ttf") || ft.includes("truetype") || ft.includes("opentype")) {
    return true;
  }
  const fam = String(opts?.fontFamily || "").toLowerCase();
  if (fam.includes("arial") || fam.includes("noto") || fam.includes("hei") || fam.includes("song")) {
    return true;
  }
  // KiCad Newstroke：与 stroke_font.cpp 一致，缺字→'?'。
  if (opts?.preferStroke) return false;
  // Altium 等：非 ASCII → 系统/指定 TTF。
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code > 0x7f) return true;
  }
  return false;
}

/** 常见族名 → 单文件路径（按平台；仅 TTF/OTF） */
const FAMILY_FILES: Record<string, string[]> = {
  arial: [
    "/System/Library/Fonts/Supplemental/Arial.ttf",
    "/Library/Fonts/Arial.ttf",
    "C:/Windows/Fonts/arial.ttf",
  ],
  "arial unicode ms": [
    "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
    "/Library/Fonts/Arial Unicode.ttf",
    "C:/Windows/Fonts/arialuni.ttf",
  ],
  "microsoft sans serif": [
    "C:/Windows/Fonts/micross.ttf",
    "/System/Library/Fonts/Supplemental/Arial.ttf",
  ],
  "ms sans serif": [
    "C:/Windows/Fonts/micross.ttf",
    "/System/Library/Fonts/Supplemental/Arial.ttf",
  ],
  "times new roman": [
    "/System/Library/Fonts/Supplemental/Times New Roman.ttf",
    "C:/Windows/Fonts/times.ttf",
  ],
  courier: [
    "/System/Library/Fonts/Supplemental/Courier New.ttf",
    "C:/Windows/Fonts/cour.ttf",
  ],
  "courier new": [
    "/System/Library/Fonts/Supplemental/Courier New.ttf",
    "C:/Windows/Fonts/cour.ttf",
  ],
  inconsolata: [
    // dist: src/export → ../../assets/fonts；亦兼容误放的 ../assets/fonts
    path.join(__dirname, "../../assets/fonts/Inconsolata-Regular.ttf"),
    path.join(__dirname, "../assets/fonts/Inconsolata-Regular.ttf"),
    path.join(process.env.HOME || "", "Library/Fonts/Inconsolata-Regular.ttf"),
  ],
  "inconsolata bold": [
    path.join(__dirname, "../../assets/fonts/Inconsolata-Bold.ttf"),
    path.join(__dirname, "../assets/fonts/Inconsolata-Bold.ttf"),
    path.join(process.env.HOME || "", "Library/Fonts/Inconsolata Condensed Bold.ttf"),
  ],
  "inconsolata condensed bold": [
    path.join(__dirname, "../../assets/fonts/Inconsolata-Bold.ttf"),
    path.join(__dirname, "../assets/fonts/Inconsolata-Bold.ttf"),
    path.join(process.env.HOME || "", "Library/Fonts/Inconsolata Condensed Bold.ttf"),
  ],
  "inconsolata condensed extrabold": [
    path.join(__dirname, "../../assets/fonts/Inconsolata-ExtraBold.ttf"),
    path.join(__dirname, "../assets/fonts/Inconsolata-ExtraBold.ttf"),
    path.join(process.env.HOME || "", "Library/Fonts/Inconsolata Condensed ExtraBold.ttf"),
  ],
};

function familySearchDirs(): string[] {
  const home = process.env.HOME || "";
  const fromEnv: string[] = [];
  for (const key of ["HQPCB_FONT_DIR", "HQPCB_FONTS_DIR"]) {
    const v = process.env[key];
    if (v) fromEnv.push(v);
  }
  // dist/src/export → ../../assets/fonts；tsx src/export → ../../assets/fonts；
  // 另扫 ../assets/fonts 与仓库根 fonts/（OpenSans 等）。
  const bundled = [
    path.join(__dirname, "../../assets/fonts"),
    path.join(__dirname, "../assets/fonts"),
    path.join(__dirname, "../../fonts"),
    path.join(__dirname, "../../../fonts"),
  ];
  return [
    ...fromEnv,
    ...bundled,
    path.join(home, "Library/Fonts"),
    "/Library/Fonts",
    "/System/Library/Fonts/Supplemental",
    "/usr/share/fonts",
    "/usr/local/share/fonts",
    "C:/Windows/Fonts",
  ];
}

/**
 * 按字体族名在常见目录里找同名 .ttf/.otf（忽略大小写；空格可省略）。
 * @param strict 为 true 时仅认精确 stem（用于 bold/italic 样式面，禁止退回 Regular）。
 */
function findFontByFamilyName(
  family: string,
  strict = false,
  dirs?: string[],
): string | null {
  const key = family.trim().toLowerCase();
  if (!key) return null;
  const compact = key.replace(/[\s_-]+/g, "");
  // 优先 HQPCB_FONT_DIR / 用户字体目录中的同名文件（板内嵌解压副本）
  // 先精确 stem，再 Regular 前缀，最后其它变体（避免 "Kode Mono"→Bold）
  const dirHits: {
    exact: string[];
    regular: string[];
    softPlain: string[];
    softWeight: string[];
  } = { exact: [], regular: [], softPlain: [], softWeight: [] };
  const weightToken =
    /(bold|black|heavy|extrabold|demibold|semibold|medium|light|thin|italic|oblique)/;
  const wantWeight = weightToken.test(compact);
  for (const dir of dirs ?? familySearchDirs()) {
    if (!dir || !fs.existsSync(dir)) continue;
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      const lower = name.toLowerCase();
      if (!/\.(ttf|otf)$/.test(lower)) continue;
      // 跳过可变字体文件名（含 []），避免 fc/目录扫描误用
      if (lower.includes("[") || lower.includes("]")) continue;
      const stem = lower.replace(/\.(ttf|otf)$/, "").replace(/[\s_-]+/g, "");
      const full = path.join(dir, name);
      if (!isUsableFontFile(full)) continue;
      if (stem === compact) dirHits.exact.push(path.resolve(full));
      else if (strict) continue;
      else if (stem === compact + "regular" || stem === compact + "regular400") {
        dirHits.regular.push(path.resolve(full));
      } else if (stem.startsWith(compact) || compact.startsWith(stem)) {
        const suffix = stem.startsWith(compact) ? stem.slice(compact.length) : "";
        // 请求含字重/斜体时禁止用更短的无样式 stem（如 "calibribold" 误命中 "calibri"）。
        if (wantWeight && compact.startsWith(stem) && !weightToken.test(stem)) {
          continue;
        }
        if (suffix && weightToken.test(suffix)) {
          dirHits.softWeight.push(path.resolve(full));
        } else {
          dirHits.softPlain.push(path.resolve(full));
        }
      }
    }
  }
  if (dirHits.exact.length) return dirHits.exact[0];
  if (!strict) {
    if (dirHits.regular.length) return dirHits.regular[0];
    if (dirHits.softPlain.length) return dirHits.softPlain[0];
    if (dirHits.softWeight.length) return dirHits.softWeight[0];
  }
  // 限定的字体目录不允许跨目录使用系统别名。
  if (dirs) return null;
  const mapped = FAMILY_FILES[key];
  if (mapped) {
    for (const f of mapped) {
      if (isUsableFontFile(f)) return path.resolve(f);
    }
  }
  return null;
}

/**
 * @param preferred 行内 font_family：文件路径，或系统可解析的族名（Arial / MiSTer…）
 * @param style bold/italic 时优先找「Arial Bold」等变体文件
 */
export function resolveFontFile(
  preferred?: string,
  style?: { bold?: boolean; italic?: boolean }
): string | null {
  const p = String(preferred || "").trim();
  if (p && (p.includes("/") || p.includes("\\") || /\.(ttf|otf)$/i.test(p))) {
    if (isUsableFontFile(p)) return path.resolve(p);
  }
  if (p) {
    const bold = !!style?.bold;
    const italic = !!style?.italic;
    if (bold || italic) {
      const styled = [p, bold ? "Bold" : "", italic ? "Italic" : ""]
        .filter(Boolean)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      const byStyled = findFontByFamilyName(styled);
      if (byStyled) return byStyled;
      // 常见文件名：arialbd / Arial_Bold
      const compact =
        p.replace(/[\s_-]+/g, "") +
        (bold ? "bold" : "") +
        (italic ? "italic" : "");
      const byCompact = findFontByFamilyName(compact);
      if (byCompact) return byCompact;
    }
    const byName = findFontByFamilyName(p);
    if (byName) return byName;
  }
  return resolveDefaultCjkFont();
}

/**
 * AD 制造输出只接受声明的正体、显式文件路径和字库登记的别名。
 * 相同前缀可能对应不同文字系统，不能拿另一个族合成粗体或斜体。
 */
export function resolveAltiumRegular(family: string): string | null {
  const name = family.trim();
  if (!name) return null;
  if (/[\\/]/.test(name) || /\.(ttf|otf)$/i.test(name)) return resolveExactFontFile(name);
  return findFontByFamilyName(name, true)
    ?? findFontByFamilyName(name + " Regular", true)
    ?? findFontByFamilyName(name + " Regular 400", true);
}

/** Resolve only the requested family/path; never substitute the default font. */
export function resolveExactFontFile(
  preferred?: string,
  style?: { bold?: boolean; italic?: boolean }
): string | null {
  const p = String(preferred || "").trim();
  if (!p) return null;
  if (p.includes("/") || p.includes("\\") || /\.(ttf|otf)$/i.test(p)) {
    return isUsableFontFile(p) ? path.resolve(p) : null;
  }
  // 有 bold/italic 时只认样式面（Consolas Bold Italic）；勿退回 Regular
  // （AD008 Legend Consolas BI → 误用 Regular 丝印 D01 减半、XOR~167）。
  if (style?.bold || style?.italic) {
    const styled = [p, style.bold ? "Bold" : "", style.italic ? "Italic" : ""]
      .filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
    return findFontByFamilyName(styled, true);
  }
  return findFontByFamilyName(p);
}

/**
 * fontconfig 是否真正提供该族名（与 KiCad/Qt 一致）。
 * `fc-match` 对未知族会静默落到 Verdana/DejaVu，故必须核对返回的 family。
 *
 * 匹配须严格：允许 ``Arial``→``Arial Bold``（返回族以请求为前缀+空格/连字符），
 * 禁止 ``Fira Code Light``→``Fira Code``（``key.startsWith(f)`` 会误跳过 render_cache，
 * 阻焊/丝印 TTF 字用错字重，与 KiCad 画布 cache 分叉——Thunderscope F.Mask「NM」）。
 */
export function fontconfigHasFamily(family: string): boolean {
  const key = String(family || "").trim().toLowerCase();
  if (!key) return false;
  const hit = fcFamilyCache.get(key);
  if (hit !== undefined) return hit;
  let ok = false;
  try {
    const out = execFileSync(
      "fc-match",
      ["-f", "%{family}\n", String(family).trim()],
      { encoding: "utf8", timeout: 2000 }
    );
    const families = String(out || "")
      .split(/[,\n]/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    ok = families.some(
      (f) =>
        f === key || f.startsWith(`${key} `) || f.startsWith(`${key}-`),
    );
  } catch {
    ok = false;
  }
  fcFamilyCache.set(key, ok);
  return ok;
}

/**
 * KiCad FONTCONFIG::FindFont：用 fc-match 取实际文件。
 * 族名与文件名可以不一致（Arial Rounded MT Bold → Arial Rounded Bold.ttf）；
 * Helvetica 在 macOS 上是 TTC，FreeType 能读，opentype 不能。
 */
const fontconfigFaceIndex = new Map<string, number>();

/** fontconfig 为该文件选中的 TTC 字面序号。未记录时为 0。 */
export function fontconfigFaceIndexOf(file: string): number {
  return fontconfigFaceIndex.get(file) ?? 0;
}

function fontconfigFontFile(
  family: string,
  style?: { bold?: boolean; italic?: boolean },
): string | null {
  const fam = String(family || "").trim();
  if (!fam) return null;
  // KiCad FindFont 依次添加 FC_STYLE 字符串。字重与倾斜数值的匹配优先级不同，
  // 同时请求粗体和斜体时会选到不同的替代字面。族名按 FcNameParse 规则转义。
  const styles: string[] = [];
  if (style?.bold) styles.push("Bold");
  if (style?.italic) styles.push("Italic");
  const pattern = fam.replace(/[\\,:-]/g, "\\$&") +
    (styles.length ? ":style=" + styles.join(",") : "");
  try {
    const out = execFileSync("fc-match", ["-f", "%{file}\t%{index}\n", pattern], {
      encoding: "utf8",
      timeout: 2000,
    });
    const line = String(out || "")
      .split(/\n/)
      .map((s) => s.trim())
      .find(Boolean);
    if (!line) return null;
    const [file, indexText] = line.split("\t");
    if (!file) return null;
    const abs = path.resolve(file);
    const faceIndex = Number(indexText);
    if (Number.isInteger(faceIndex) && faceIndex >= 0) {
      fontconfigFaceIndex.set(abs, faceIndex);
    }
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
    const lower = abs.toLowerCase();
    // KiCad FreeType 可读 TTC；勿因 opentype 限制退回 Arial Unicode。
    if (
      lower.endsWith(".ttf") ||
      lower.endsWith(".otf") ||
      lower.endsWith(".ttc") ||
      lower.endsWith(".otc")
    ) {
      return abs;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * KiCad `FONTCONFIG::FindFont`：族名含 bold/heavy/black/thick/dark 时按粗体匹配。
 * 0225 `Helvetica Black` 无 `(bold yes)`，pcbnew 仍替换 `Verdana Bold`。
 */
export function kicadFaceImpliesBold(family: string | undefined): boolean {
  const name = String(family || "").toLowerCase();
  return (
    name.includes("bold") ||
    name.includes("heavy") ||
    name.includes("black") ||
    name.includes("thick") ||
    name.includes("dark")
  );
}

/**
 * KiCad 绘图字体：`FindFont` 用 fc-match 取实际文件。
 * 缺族时跟 fontconfig 替换结果（JetBrainsMono NF→Inconsolata），不是一律 Verdana。
 * 本机仅有文件名模糊命中、fontconfig 无该族时，勿用 render_cache（否则 L≠N）。
 */
export function resolveKicadPlotFont(
  family: string | undefined,
  style?: { bold?: boolean; italic?: boolean }
): { file: string | null; substituted: boolean; face: string; faceIndex: number } {
  const fam = String(family || "").trim();
  const bold = !!style?.bold || kicadFaceImpliesBold(fam);
  const italic = !!style?.italic;
  if (fam) {
    // 先走 fc-match 文件：族名≠文件名（0719），缺族时也用 fontconfig 替换面。
    const file =
      fontconfigFontFile(fam, { bold, italic }) ||
      (fontconfigHasFamily(fam)
        ? resolveExactFontFile(fam, { bold, italic })
        : null);
    if (file) {
      return {
        file,
        substituted: !fontconfigHasFamily(fam),
        face: fam,
        faceIndex: fontconfigFaceIndexOf(file),
      };
    }
  }
  const face = "Verdana";
  const fallback =
    fontconfigFontFile(face, { bold, italic }) ||
    resolveExactFontFile(face, { bold, italic });
  return {
    file: fallback,
    substituted: !!fam,
    face,
    faceIndex: fallback ? fontconfigFaceIndexOf(fallback) : 0,
  };
}

const projectFontPathCache = new Map<string, string>();

/** Materialize `project_font.data_blob` to a temp .ttf/.otf (cached by sha). */
export function materializeProjectFontBlob(
  blob: Buffer,
  opts?: { sha?: string; format?: string },
): string | null {
  if (!blob || blob.length < 4) return null;
  const sha =
    opts?.sha ||
    createHash("sha256").update(blob).digest("hex");
  const hit = projectFontPathCache.get(sha);
  if (hit && isUsableFontFile(hit)) return hit;
  let fmt = String(opts?.format || "").toLowerCase().replace(/^\./, "");
  if (!fmt) {
    if (blob[0] === 0x4f && blob[1] === 0x54 && blob[2] === 0x54 && blob[3] === 0x4f) {
      fmt = "otf";
    } else {
      fmt = "ttf";
    }
  }
  if (fmt !== "ttf" && fmt !== "otf") fmt = "ttf";
  const dir = path.join(os.tmpdir(), "hqpcb-project-fonts");
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, `${sha.slice(0, 24)}.${fmt}`);
  if (!fs.existsSync(out) || fs.statSync(out).size !== blob.length) {
    fs.writeFileSync(out, blob);
  }
  projectFontPathCache.set(sha, out);
  return out;
}

/**
 * Prefer `graphic_label.font_id` → `project_font.data_blob`.
 * Falls back to family/weight match inside project_font.
 */
export function resolveProjectFontFile(
  proj: ProjectTables,
  opts: {
    fontId?: number;
    family?: string;
    bold?: boolean;
    italic?: boolean;
  },
): string | null {
  const rows = proj.rows("project_font");
  if (!rows.length) return null;

  const materializeRow = (row: Record<string, string>): string | null => {
    const cell = row.data_blob;
    if (!cell || String(cell).trim() === "" || String(cell).trim() === "\\b") {
      return null;
    }
    try {
      const blob = decodeBlobCell(cell);
      return materializeProjectFontBlob(blob, {
        sha: String(row.content_sha256 || ""),
        format: String(row.format || ""),
      });
    } catch {
      return null;
    }
  };

  const fam = String(opts.family || "").trim().toLowerCase();
  const wantBold = !!opts.bold;
  const wantItalic = !!opts.italic;
  const styleMatch = (row: Record<string, string>): boolean => {
    const w = Number(row.weight) || 400;
    const it = Math.trunc(Number(row.italic) || 0) !== 0;
    const bold = w >= 600;
    return bold === wantBold && it === wantItalic;
  };

  const fontId = Math.trunc(Number(opts.fontId) || 0);
  if (fontId > 0) {
    const row = rows.find((r) => Math.trunc(Number(r.id) || 0) === fontId);
    // font_id 仅在样式一致时采用；ascii 曾把 Regular id 挂到 BI 文本。
    if (row && styleMatch(row)) {
      const pathHit = materializeRow(row);
      if (pathHit) return pathHit;
    }
  }

  if (!fam) return null;
  for (const row of rows) {
    const rowFam = String(row.family_name || row.display_name || "")
      .trim()
      .toLowerCase();
    if (!rowFam || rowFam !== fam) continue;
    if (!styleMatch(row)) continue;
    const hit = materializeRow(row);
    if (hit) return hit;
  }
  // Black 等独立字族的常规面也可能是 900。先保留上面的精确样式优先级，
  // 再核对内嵌字面的完整名称与 OS/2 Regular 位，不依据文件名猜测或跨族替代。
  if (wantBold || wantItalic) return null;
  for (const row of rows) {
    if (String(row.family_name || "").trim().toLowerCase() !== fam ||
        String(row.display_name || "").trim().toLowerCase() !== fam ||
        !(Number(row.weight) >= 600) || Number(row.italic) || !row.data_blob) continue;
    try {
      const style = readSfntOs2Style(decodeBlobCell(row.data_blob));
      if (!style?.regular || style.weight !== Number(row.weight)) continue;
    } catch {
      // 损坏的嵌入项不能阻止检查同族的其余字面。
      continue;
    }
    const hit = materializeRow(row);
    if (hit) return hit;
  }
  return null;
}

/**
 * 工程内没有正体粗字面时，先在指定的字体库中寻找同族粗体。
 * 工程或 AD 字库只提供 Regular 时，用该版本合成，避免混用不同发行版的字形和字距。
 * ASCII 和未携带字体表的工程也可独立解析，不需要读取其他 PCB 文件。
 */
export function resolveAltiumBoldBase(proj: ProjectTables, family: string): string | null {
  const name = family.trim();
  if (!name || /[\\/]/.test(name) || /\.(ttf|otf)$/i.test(name)) return null;
  const dirs = [process.env.HQPCB_FONT_DIR, process.env.HQPCB_FONTS_DIR,
    path.join(__dirname, "../../assets/fonts/altium")].filter((d): d is string => !!d);
  // 仅接受精确文件名，不用族名前缀选择变体。
  const nativeDirs = [...dirs, path.join(__dirname, "../../assets/fonts")];
  return findFontByFamilyName(name + " Bold", true, nativeDirs)
    ?? resolveProjectFontFile(proj, { family: name })
    ?? findFontByFamilyName(name, true, dirs)
    ?? findFontByFamilyName(name + " Regular", true, dirs);
}
