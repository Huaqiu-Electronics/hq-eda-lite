/**
 * Pcbnew `FONT::LinebreakText` for KiCad outline fonts（无 markup）。
 * 字宽 = glyph advance / unitsPerEm × charWidth × 1.4
 * （`OUTLINE_FONT::m_outlineFontSizeCompensation`）。缺字时用替换后的 Verdana。
 */
import { createRequire } from "node:module";
import path from "node:path";
import { resolveKicadPlotFont } from "../export/cjkFont";

type OtGlyph = { advanceWidth?: number };
type OtFont = {
  unitsPerEm?: number;
  charToGlyph: (ch: string) => OtGlyph;
};

const fontCache = new Map<string, OtFont | null>();

function loadFont(file: string): OtFont | null {
  const hit = fontCache.get(file);
  if (hit !== undefined) return hit;
  // dist: dist/src/kicad → lite/package.json；tsx 源码：src/kicad → 同上。
  const roots = [
    path.join(__dirname, "../../../package.json"),
    path.join(__dirname, "../../package.json"),
    path.join(process.cwd(), "package.json"),
  ];
  for (const root of roots) {
    try {
      const req = createRequire(root);
      const opentype = req("opentype.js") as { loadSync: (p: string) => OtFont };
      const font = opentype.loadSync(file);
      fontCache.set(file, font);
      return font;
    } catch {
      /* 换下一个解析根 */
    }
  }
  // TTC：opentype 不能读，改用 KiCad FreeType 探针的 advance（1 mm 字高）。
  for (const root of roots) {
    try {
      const req = createRequire(root);
      const fs = req("fs") as typeof import("fs");
      const { execFileSync } = req("child_process") as typeof import("child_process");
      const probeCandidates = [
        path.join(path.dirname(root), "dist/node_modules/@huaqiu/js-gerbv/scripts/ft-kicad-outline"),
        path.join(path.dirname(root), "node_modules/@huaqiu/js-gerbv/scripts/ft-kicad-outline"),
        path.resolve(path.dirname(root), "../js-gerbv/scripts/ft-kicad-outline"),
        path.resolve(path.dirname(root), "../../js-gerbv/scripts/ft-kicad-outline"),
      ];
      const probe = probeCandidates.find((p) => fs.existsSync(p));
      if (!probe) continue;
      const parsed = JSON.parse(String(execFileSync(probe, [file], { maxBuffer: 64 * 1024 * 1024 }))) as Record<
        string,
        { advance?: number }
      >;
      const unitsPerEm = 1000;
      const font: OtFont = {
        unitsPerEm,
        charToGlyph(ch: string) {
          const rec = parsed[String(ch.codePointAt(0) || 0)] || parsed["63"];
          const advMm = rec && rec.advance && rec.advance > 0 ? rec.advance : 0.5;
          return { advanceWidth: (advMm * unitsPerEm) / 1.4 };
        },
      };
      fontCache.set(file, font);
      return font;
    } catch {
      /* 换下一个解析根 */
    }
  }
  fontCache.set(file, null);
  return null;
}

/** KiCad outline 字宽 mm：advance/upem × W × 1.4。 */
function glyphWidthMm(ch: string, charWidthMm: number, font: OtFont): number {
  const upem = font.unitsPerEm && font.unitsPerEm > 0 ? font.unitsPerEm : 1000;
  const adv = font.charToGlyph(ch).advanceWidth;
  const units = typeof adv === "number" && adv > 0 ? adv : upem / 2;
  return (units / upem) * charWidthMm * 1.4;
}

function measureMm(s: string, charWidthMm: number, font: OtFont): number {
  let w = 0;
  for (const ch of s) w += glyphWidthMm(ch, charWidthMm, font);
  return w;
}

/** wxTOKEN_RET_DELIMS on space：词可带尾随空格。 */
function tokenizeRetDelims(line: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] === " ") {
      out.push(" ");
      i += 1;
      continue;
    }
    let j = i;
    while (j < line.length && line[j] !== " ") j += 1;
    if (j < line.length && line[j] === " ") {
      out.push(line.slice(i, j + 1));
      i = j + 1;
    } else {
      out.push(line.slice(i, j));
      i = j;
    }
  }
  return out;
}

/**
 * 解析本次绘图实际使用的 TTF 文件：本机有 face 用该族，否则 Verdana。
 */
export function kicadPlotFontFile(
  family: string,
  bold?: boolean,
  italic?: boolean,
): string | null {
  return resolveKicadPlotFont(family, { bold: !!bold, italic: !!italic }).file;
}

/**
 * @param text 已展开变量的正文（可含 `\n`）
 * @param columnWidthMm PCB_TEXTBOX 列宽
 * @param charWidthMm KiCad `(size H W)` 的 W
 * @param thicknessMm GetEffectiveTextPenWidth
 * @param fontFile 实际绘图 TTF（缺字时为 Verdana）
 */
export function linebreakOutlineTextMm(
  text: string,
  columnWidthMm: number,
  charWidthMm: number,
  thicknessMm: number,
  fontFile: string | null,
): string {
  if (!(columnWidthMm > 0) || !(charWidthMm > 0) || !fontFile) return text;
  const font = loadFont(fontFile);
  if (!font) return text;
  const spaceW = glyphWidthMm(" ", charWidthMm, font);
  const limit = columnWidthMm - Math.max(0, thicknessMm);
  const textLines = text.split("\n");
  const out: string[] = [];

  for (const src of textLines) {
    const words = tokenizeRetDelims(src);
    let lineWidth = 0;
    let pendingSpaces = "";
    let buryMode = false;
    let buf = "";

    for (const word of words) {
      const chars = word.replace(/ +$/g, "");
      const wordWidth =
        chars.length > 0
          ? measureMm(chars, charWidthMm, font)
          : measureMm(word, charWidthMm, font);
      const pendingSpaceWidth = pendingSpaces.length * spaceW;
      const overflow = lineWidth + pendingSpaceWidth + wordWidth > limit;

      if (overflow && pendingSpaces.length > 0) {
        buf += "\n";
        lineWidth = 0;
        pendingSpaces = "";
        buryMode = true;
      }

      if (word === " ") {
        pendingSpaces += word;
      } else {
        if (buryMode) {
          buryMode = false;
        } else {
          buf += pendingSpaces;
          lineWidth += pendingSpaces.length * spaceW;
        }
        if (word.endsWith(" ") && word !== " ") {
          buf += word.slice(0, -1);
          pendingSpaces = " ";
        } else {
          buf += word;
          pendingSpaces = "";
        }
        lineWidth += wordWidth;
      }
    }
    out.push(buf);
  }
  return out.join("\n");
}
