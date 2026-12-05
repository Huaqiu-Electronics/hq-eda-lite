/**
 * 解析 TrueType/OpenType 字体路径（中文等非 Hershey 字符）。
 * 仅 TTF/OTF；TTC 集合体 opentype.js 不支持。
 */
import fs from "fs";
import path from "path";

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
 * 是否需要 TTF（非 ASCII / 显式 ttfont / 字体类型暗示）。
 */
export function textNeedsTtf(
  text: string,
  opts?: { isUseTtfonts?: boolean; fontType?: string; fontFamily?: string }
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
  // 任意非 Latin-1 基本可打印区 → 走 TTF（中日韩等）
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
};

function familySearchDirs(): string[] {
  const home = process.env.HOME || "";
  const fromEnv: string[] = [];
  for (const key of ["HQPCB_FONT_DIR", "HQPCB_FONTS_DIR"]) {
    const v = process.env[key];
    if (v) fromEnv.push(v);
  }
  return [
    ...fromEnv,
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
 */
function findFontByFamilyName(family: string): string | null {
  const key = family.trim().toLowerCase();
  if (!key) return null;
  const mapped = FAMILY_FILES[key];
  if (mapped) {
    for (const f of mapped) {
      if (isUsableFontFile(f)) return path.resolve(f);
    }
  }
  const compact = key.replace(/[\s_-]+/g, "");
  for (const dir of familySearchDirs()) {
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
      const stem = lower.replace(/\.(ttf|otf)$/, "").replace(/[\s_-]+/g, "");
      if (stem === compact || stem.startsWith(compact) || compact.startsWith(stem)) {
        const full = path.join(dir, name);
        if (isUsableFontFile(full)) return path.resolve(full);
      }
    }
  }
  return null;
}

/**
 * @param preferred 行内 font_family：文件路径，或系统可解析的族名（Arial / MiSTer…）
 */
export function resolveFontFile(preferred?: string): string | null {
  const p = String(preferred || "").trim();
  if (p && (p.includes("/") || p.includes("\\") || /\.(ttf|otf)$/i.test(p))) {
    if (isUsableFontFile(p)) return path.resolve(p);
  }
  if (p) {
    const byName = findFontByFamilyName(p);
    if (byName) return byName;
  }
  return resolveDefaultCjkFont();
}
