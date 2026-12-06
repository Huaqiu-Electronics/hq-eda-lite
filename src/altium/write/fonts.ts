/** EmbeddedFonts6 → `project_font` + label `font_id` 索引。 */

import type { AltiumBoard } from "../types.js";
import type { WriteCtx } from "./context.js";

function encodeBlobCell(bytes: Buffer): string {
  return "\\b" + bytes.toString("base64") + " ";
}

function fontLookupKey(family: string, bold: boolean, italic: boolean): string {
  return `${family.trim().toLowerCase()}\0${bold ? 1 : 0}\0${italic ? 1 : 0}`;
}

/**
 * 写入 `project_font`（按 sha+face 去重），并填充 `ctx.fontIdByKey`。
 * id 用普通正整数（与 C++ ProjectFontDao 自增一致，非 typed ObjectNode id）。
 */
export function writeFonts(ctx: WriteCtx, src: AltiumBoard): void {
  ctx.fontIdByKey.clear();
  if (!src.embeddedFonts.length) return;

  const table = ctx.board.table("project_font");
  let nextId = 1;
  for (const row of table.rows) {
    const n = Number(row.id);
    if (Number.isFinite(n) && n >= nextId) nextId = Math.trunc(n) + 1;
  }
  const byShaFace = new Map<string, number>();
  for (const row of table.rows) {
    const sha = String(row.content_sha256 || "");
    const face = String(row.face_index || "0");
    const id = Number(row.id);
    if (sha && Number.isFinite(id) && id > 0) byShaFace.set(`${sha}\0${face}`, Math.trunc(id));
  }

  let written = 0;
  for (const font of src.embeddedFonts) {
    if (!font.data.length || !font.contentSha256) continue;
    const dedupeKey = `${font.contentSha256}\0${font.faceIndex}`;
    let fontId = byShaFace.get(dedupeKey);
    if (fontId == null) {
      fontId = nextId++;
      table.add({
        id: String(fontId),
        display_name: font.displayName || font.familyName,
        family_name: font.familyName || font.displayName,
        format: font.format || "ttf",
        content_sha256: font.contentSha256,
        face_index: String(font.faceIndex || 0),
        font_local: "1",
        weight: String(font.weight || 400),
        italic: String(font.italic ? 1 : 0),
        data_blob: encodeBlobCell(font.data),
      });
      byShaFace.set(dedupeKey, fontId);
      written++;
    }
    const bold = (font.weight || 400) >= 600;
    const italic = !!font.italic;
    const fam = font.familyName || font.displayName;
    if (!fam) continue;
    // 精确样式优先；同族 Regular 作默认回退键。
    ctx.fontIdByKey.set(fontLookupKey(fam, bold, italic), fontId);
    if (!bold && !italic) {
      ctx.fontIdByKey.set(fontLookupKey(fam, false, false), fontId);
    }
  }
  ctx.stats.notes.push(`fonts: project_font +${written} (keys=${ctx.fontIdByKey.size})`);
}

/** Resolve `project_font.id` for a TTF graphic_label. */
export function resolveFontId(
  ctx: WriteCtx,
  family: string,
  bold: boolean,
  italic: boolean,
): number {
  const fam = family.trim();
  if (!fam || ctx.fontIdByKey.size === 0) return 0;
  return (
    ctx.fontIdByKey.get(fontLookupKey(fam, bold, italic)) ??
    ctx.fontIdByKey.get(fontLookupKey(fam, bold, false)) ??
    ctx.fontIdByKey.get(fontLookupKey(fam, false, italic)) ??
    ctx.fontIdByKey.get(fontLookupKey(fam, false, false)) ??
    0
  );
}
