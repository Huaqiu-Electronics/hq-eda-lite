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

/**
 * @param preferred 行内 font_family：若是存在的文件路径则优先
 */
export function resolveFontFile(preferred?: string): string | null {
  const p = String(preferred || "").trim();
  if (p && (p.includes("/") || p.includes("\\") || /\.(ttf|otf)$/i.test(p))) {
    if (isUsableFontFile(p)) return path.resolve(p);
  }
  return resolveDefaultCjkFont();
}
