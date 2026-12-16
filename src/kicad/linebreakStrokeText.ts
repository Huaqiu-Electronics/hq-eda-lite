/**
 * Pcbnew `FONT::LinebreakText` for KiCad Newstroke（无 markup 的常见板级 text_box）。
 * 列宽 / 字号 / 笔宽单位均为 mm；字宽用 hershey-newstroke 的 `o`（与 js-gerbv 同表）。
 */
import { createRequire } from "node:module";
import path from "node:path";

type Glyph = { o?: number; s?: number[][] };

let advances: Map<string, number> | null = null;

function loadAdvances(): Map<string, number> {
  if (advances) return advances;
  // CJS dist 与 ESM/tsx 均可：从本包 package.json 解析 js-gerbv。
  const req = createRequire(
    path.join(__dirname, "../../../package.json"),
  );
  let glyphs: Record<string, Glyph> = {};
  try {
    const mod = req("@huaqiu/js-gerbv/lib/hershey-newstroke.json") as {
      glyphs?: Record<string, Glyph>;
    };
    if (mod?.glyphs) glyphs = mod.glyphs;
  } catch {
    /* 缺字库时 measure 回退 '?' 宽 */
  }
  advances = new Map();
  for (const [ch, g] of Object.entries(glyphs)) {
    const o = typeof g?.o === "number" && g.o > 0 ? g.o : 10;
    advances.set(ch, o);
  }
  if (!advances.has("?")) advances.set("?", 18);
  return advances;
}

/** Newstroke 字宽 mm：`(o/21) * charWidthMm`（对齐 STROKE_FONT_SCALE）。 */
function glyphWidthMm(ch: string, charWidthMm: number, map: Map<string, number>): number {
  const o = map.get(ch) ?? map.get("?") ?? 18;
  return (o / 21) * charWidthMm;
}

function measureMm(s: string, charWidthMm: number, map: Map<string, number>): number {
  let w = 0;
  for (const ch of s) w += glyphWidthMm(ch, charWidthMm, map);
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
 * @param text 已展开变量的正文（可含 `\n`）
 * @param columnWidthMm PCB_TEXTBOX 列宽（对角边长 − 左右/上下 margins）
 * @param charWidthMm KiCad `(size H W)` 的 W
 * @param thicknessMm GetEffectiveTextPenWidth
 */
export function linebreakStrokeTextMm(
  text: string,
  columnWidthMm: number,
  charWidthMm: number,
  thicknessMm: number,
): string {
  if (!(columnWidthMm > 0) || !(charWidthMm > 0)) return text;
  const map = loadAdvances();
  const spaceW = glyphWidthMm(" ", charWidthMm, map);
  const limit = columnWidthMm - Math.max(0, thicknessMm);
  const textLines = text.split("\n");
  const out: string[] = [];

  for (let ii = 0; ii < textLines.length; ii++) {
    const words = tokenizeRetDelims(textLines[ii]!);
    let lineWidth = 0;
    let pendingSpaces = "";
    let buryMode = false;
    let buf = "";

    for (const word of words) {
      const chars = word.replace(/ +$/g, "");
      const wordWidth =
        chars.length > 0
          ? measureMm(chars, charWidthMm, map)
          : measureMm(word, charWidthMm, map);
      const pendingSpaceWidth = pendingSpaces.length * spaceW;
      const overflow =
        lineWidth + pendingSpaceWidth + wordWidth > limit;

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
    if (ii !== textLines.length - 1) {
      // 外层用 join('\n') 拼回；此处不追加，避免双换行
    }
  }
  return out.join("\n");
}
