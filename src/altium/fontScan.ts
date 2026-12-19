/** EmbeddedFonts6 → sfnt blobs (mirrors Altium §9). */

import { createHash } from "node:crypto";
import { inflateSync } from "node:zlib";
import type { AltiumCfb } from "./cfb.js";
import type { AltiumEmbeddedFont } from "./types.js";
import { rd32 } from "./util.js";

function rdUtf16z(buf: Buffer, off: number, byteLen: number): string {
  let s = buf.subarray(off, off + byteLen).toString("utf16le");
  if (s.endsWith("\0")) s = s.slice(0, -1);
  return s;
}

function sniffFormat(blob: Buffer): string {
  if (blob.length >= 4) {
    if (blob[0] === 0x4f && blob[1] === 0x54 && blob[2] === 0x54 && blob[3] === 0x4f) {
      return "otf";
    }
    if (blob[0] === 0x00 && blob[1] === 0x01 && blob[2] === 0x00 && blob[3] === 0x00) {
      return "ttf";
    }
  }
  return "ttf";
}

/** 从 SFNT OS/2 表读正式 usWeightClass 与 fsSelection（不依赖英文样式名，兼容 Fet/Fett）。 */
function readSfntOs2Style(blob: Buffer): { weight: number; italic: number } | null {
  if (blob.length < 12) return null;
  const numTables = blob.readUInt16BE(4);
  if (12 + numTables * 16 > blob.length) return null;
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + i * 16;
    if (blob.toString("ascii", rec, rec + 4) === "OS/2") {
      const off = blob.readUInt32BE(rec + 8);
      const len = blob.readUInt32BE(rec + 12);
      if (len >= 64 && off + 64 <= blob.length) {
        const usWeight = blob.readUInt16BE(off + 4);
        const fsSel = blob.readUInt16BE(off + 62);
        const italic = (fsSel & 0x0001) !== 0 ? 1 : 0;
        const weight = usWeight >= 100 && usWeight <= 1000 ? usWeight : (fsSel & 0x0020) !== 0 ? 700 : 400;
        return { weight, italic };
      }
      break;
    }
  }
  return null;
}

function styleFlags(styleName: string, blob?: Buffer): { weight: number; italic: number } {
  const os2 = blob ? readSfntOs2Style(blob) : null;
  if (os2) return os2;
  const s = styleName.toLowerCase();
  const italic = s.includes("italic") || s.includes("oblique") ? 1 : 0;
  let weight = 400;
  if (s.includes("thin") || s.includes("hairline")) weight = 100;
  else if (s.includes("extralight") || s.includes("ultralight")) weight = 200;
  else if (s.includes("light")) weight = 300;
  else if (s.includes("medium")) weight = 500;
  else if (s.includes("semibold") || s.includes("demibold")) weight = 600;
  else if (s.includes("extrabold") || s.includes("ultrabold")) weight = 800;
  else if (s.includes("black") || s.includes("heavy")) weight = 900;
  else if (s.includes("bold")) weight = 700;
  return { weight, italic };
}

/**
 * Parse `EmbeddedFonts6/Data`: UTF-16LE name/family/style + short hdr + zlib sfnt.
 * Hdr length varies (5 or 7); last 4 bytes before `78 9c|da|01` = compressed length.
 */
export function parseAltiumEmbeddedFonts(
  cfb: AltiumCfb,
  fonts: AltiumEmbeddedFont[],
  notes: string[] | null,
): void {
  fonts.length = 0;
  const data = cfb.stream("EmbeddedFonts6/Data");
  if (!data.length) {
    if (notes) notes.push("字体：无 EmbeddedFonts6/Data。");
    return;
  }
  let countHint = 0;
  const hdr = cfb.stream("EmbeddedFonts6/Header");
  if (hdr.length >= 4) countHint = rd32(hdr, 0);

  let pos = 0;
  while (pos + 12 <= data.length) {
    const nameBytes = rd32(data, pos);
    pos += 4;
    if (nameBytes < 2 || nameBytes > 512 || pos + nameBytes > data.length) break;
    const displayName = rdUtf16z(data, pos, nameBytes);
    pos += nameBytes;

    const famBytes = rd32(data, pos);
    pos += 4;
    if (famBytes < 2 || famBytes > 512 || pos + famBytes > data.length) break;
    const familyName = rdUtf16z(data, pos, famBytes);
    pos += famBytes;

    const styleBytes = rd32(data, pos);
    pos += 4;
    if (styleBytes < 2 || styleBytes > 512 || pos + styleBytes > data.length) break;
    const styleName = rdUtf16z(data, pos, styleBytes);
    pos += styleBytes;

    let zlibAt = -1;
    for (let i = pos; i < Math.min(pos + 16, data.length - 1); i++) {
      const b0 = data[i]!;
      const b1 = data[i + 1]!;
      if (b0 === 0x78 && (b1 === 0x9c || b1 === 0xda || b1 === 0x01)) {
        zlibAt = i;
        break;
      }
    }
    if (zlibAt < 0 || zlibAt - pos < 4) {
      if (notes) {
        notes.push(
          `字体：解析中断 @${pos}（${displayName || familyName || "?"}），未找到 zlib 头。`,
        );
      }
      break;
    }
    const compLen = rd32(data, zlibAt - 4);
    if (compLen <= 0 || zlibAt + compLen > data.length) {
      if (notes) notes.push(`字体：压缩长度非法 ${compLen} @${zlibAt}`);
      break;
    }
    let blob: Buffer;
    try {
      blob = inflateSync(data.subarray(zlibAt, zlibAt + compLen));
    } catch (e) {
      if (notes) {
        notes.push(
          `字体：解压失败 ${displayName || familyName}: ${
            e instanceof Error ? e.message : String(e)
          }`,
        );
      }
      break;
    }
    pos = zlibAt + compLen;
    if (blob.length < 4) continue;
    const { weight, italic } = styleFlags(styleName, blob);
    fonts.push({
      displayName: displayName || familyName,
      familyName: familyName || displayName,
      styleName,
      format: sniffFormat(blob),
      faceIndex: 0,
      weight,
      italic,
      contentSha256: createHash("sha256").update(blob).digest("hex"),
      data: blob,
    });
  }

  if (notes) {
    const names = fonts.map((f) =>
      f.styleName ? `${f.familyName}/${f.styleName}` : f.familyName,
    );
    notes.push(
      `字体：EmbeddedFonts6 ${fonts.length}/${countHint || "?"} → ${names.join(", ") || "(空)"}`,
    );
  }
}
