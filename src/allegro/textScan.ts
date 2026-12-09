/** Allegro 0x30/0x31 board text + REFDES labels (V5 AllegroDimText / collectRefTexts). */

import { i32, u32 } from "./buf.js";

function u16(data: Buffer, off: number): number {
  if (off < 0 || off + 2 > data.length) return 0;
  return data[off]! | (data[off + 1]! << 8);
}
import type { AllegroBoard, AllegroText } from "./types.js";
import type { AllegroUnits } from "./units.js";

const kMagicMask = 0xffffff00;

const kTypeStrWrap = 0x30;
const kTypeSGraphic = 0x31;
const kClassBoard = 0x01;
const kClassDrawing = 0x04;
const kClassDrillLeg = 0x07;
/** REFDES class。subclass 以样板 03 金标胶片对坐标：fb/fa=丝印顶/底，fd/fc=装配顶/底。 */
const kClassRefdes = 0x0d;
/** PACKAGE_GEOMETRY：同 subclass 上可有板级水印（样板 03「PRELIMINARY」@0xfd）。 */
const kClassPackage = 0x09;
const kSubSilkTop = 0xf0;
const kSubSilkBot = 0xf1;
const kSubAutoTop = 0xf3;
const kSubAutoBot = 0xf4;
const kSubRefAssyT = 0xfa;
const kSubRefAssyB = 0xfb;
const kSubRefSilkT = 0xfc;
const kSubRefSilkB = 0xfd;
const kMagic17 = 0x00140000;
const kMagicLate17 = 0x00140900;
const kSgLenOff = 22;
const kSGraphicSize = 48;
const kDimTextH = 1.5;
const kCoordAbsMaxMm = 5000;
const kTypeDefTable = 0x36;
/** 0x36 子类型：FontDef / text block（KiCad FontDef_X08）。 */
const kDefFont = 0x08;
/**
 * 缺省字块（无 0x36/0x08 表或索引越界时）。
 * 字块 1 FontDef=25×30、CharacterSpace=4、Stroke=5（进给 29 mil）。
 */
const kFallbackBlock = { w: 25, h: 30, space: 4, pw: 5 };
/** Native16 FontDef 项长 32；17.2+ 为 64（含 m_Ys）。 */
const kFontItemSize16 = 32;
const kFontItemSize17 = 64;
const kFontDefItems16 = 28;
const kFontDefItems17 = 32;
const kFontDefCountOff16 = 12;
const kFontDefCountOff17 = 16;

type TextLayout = {
  ptrOff: number;
  xyOff: number;
  rotOff: number;
  wrapSize: number;
  textOff: number;
  rotLow16: boolean;
};

function layoutOf(magic: number): TextLayout {
  const family = magic & kMagicMask;
  if (family < kMagic17) {
    return {
      ptrOff: 12,
      xyOff: 24,
      rotOff: 20,
      wrapSize: 44,
      textOff: 24,
      rotLow16: true,
    };
  }
  if (family < kMagicLate17) {
    return {
      ptrOff: 28,
      xyOff: 40,
      rotOff: 20,
      wrapSize: 56,
      textOff: 24,
      rotLow16: true,
    };
  }
  return {
    ptrOff: 32,
    xyOff: 44,
    rotOff: 56,
    wrapSize: 64,
    textOff: 28,
    rotLow16: false,
  };
}

function isBoardTextClass(layerClass: number): boolean {
  return (
    layerClass === kClassBoard ||
    layerClass === kClassDrawing ||
    layerClass === kClassDrillLeg
  );
}

function boardTextUse(
  layerClass: number,
  subclass: number,
): { use: NonNullable<AllegroText["use"]>; onBottom: boolean } {
  if (layerClass === kClassBoard) {
    if (subclass === kSubSilkTop || subclass === kSubAutoTop) {
      return { use: "silk", onBottom: false };
    }
    if (subclass === kSubSilkBot || subclass === kSubAutoBot) {
      return { use: "silk", onBottom: true };
    }
  }
  return { use: "dimension", onBottom: false };
}

function readSgText(data: Buffer, off: number, textOff: number): string {
  if (off < 0 || off + textOff >= data.length) return "";
  const len = u16(data, off + kSgLenOff);
  if (len === 0 || len > 256) return "";
  const start = off + textOff;
  if (start + len > data.length) return "";
  let raw = data.subarray(start, start + len);
  const nul = raw.indexOf(0);
  if (nul >= 0) raw = raw.subarray(0, nul);
  return raw.toString("latin1").trim();
}

function readAngleDeg(data: Buffer, wrapAt: number, layout: TextLayout): number {
  const raw = u32(data, wrapAt + layout.rotOff);
  const milli = layout.rotLow16 ? raw & 0xffff : raw;
  return milli / 1000;
}

function collectDimTexts(data: Buffer, units: AllegroUnits, magic: number): AllegroText[] {
  const layout = layoutOf(magic);
  const by31 = new Map<number, number>();
  for (let i = 0; i + kSGraphicSize <= data.length; i++) {
    if (data[i] !== kTypeSGraphic || data[i + 1] !== 0) continue;
    if (!isBoardTextClass(data[i + 2]!)) continue;
    const key = u32(data, i + 4);
    if (!key || by31.has(key)) continue;
    by31.set(key, i);
  }
  if (!by31.size) return [];
  const seen = new Set<string>();
  const out: AllegroText[] = [];
  for (let i = 0; i + layout.wrapSize <= data.length; i++) {
    if (data[i] !== kTypeStrWrap || data[i + 1] !== 0) continue;
    const layerClass = data[i + 2]!;
    const subclass = data[i + 3]!;
    if (!isBoardTextClass(layerClass)) continue;
    const sgKey = u32(data, i + layout.ptrOff);
    const sgAt = by31.get(sgKey);
    if (sgAt === undefined) continue;
    const body = readSgText(data, sgAt, layout.textOff);
    if (!body) continue;
    const xMm = units.rawToMm(i32(data, i + layout.xyOff));
    const yMm = units.rawToMm(i32(data, i + layout.xyOff + 4));
    if (!Number.isFinite(xMm) || !Number.isFinite(yMm)) continue;
    if (Math.abs(xMm) > kCoordAbsMaxMm || Math.abs(yMm) > kCoordAbsMaxMm) continue;
    const dedupe = `${body}@${xMm.toFixed(3)},${yMm.toFixed(3)}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    const { use, onBottom } = boardTextUse(layerClass, subclass);
    out.push({
      text: body,
      xMm,
      yMm,
      heightMm: kDimTextH,
      angleDeg: readAngleDeg(data, i, layout),
      onBottom,
      use,
    });
  }
  return out;
}

function isPlaceholderRef(body: string): boolean {
  const t = body.trim();
  if (!t) return true;
  // Cadence 未实例化/通配位号（U*、*、FIL*…）不进胶片比对。
  if (t === "*" || t.includes("*")) return true;
  return false;
}

function refdesUse(
  subclass: number,
): { use: NonNullable<AllegroText["use"]>; onBottom: boolean } | null {
  // 0x30 subclass 与胶片：fb→SST，fa→SSB，fd→AST，fc→ASB。
  if (subclass === kSubRefAssyT) return { use: "silk", onBottom: true };
  if (subclass === kSubRefAssyB) return { use: "silk", onBottom: false };
  if (subclass === kSubRefSilkT) return { use: "assembly", onBottom: true };
  if (subclass === kSubRefSilkB) return { use: "assembly", onBottom: false };
  return null;
}

/** 字块尺寸（mm）。spaceMm = FontDef CharacterSpace（字距）。 */
type FontBlock = { wMm: number; hMm: number; pwMm: number; spaceMm: number };

/**
 * 读 0x36/0x08 FontDef 表（1-based text block → 字宽/字高/字距/笔宽，与坐标同 raw 单位）。
 * Native16：defItems=28、项长 32；KiCad FontDef_X08：CharHeight@+8、CharWidth@+12、
 * CharacterSpace@+16、LineSpace@+20、StrokeWidth@+28。
 * 光标进给 = CharWidth + CharacterSpace（样板 03 块1=25+4=29 mil；块45=38.75+12.92≈字高）。
 */
function readFontBlocks(data: Buffer, units: AllegroUnits, magic: number): Map<number, FontBlock> {
  const family = magic & kMagicMask;
  const itemsOff = family < kMagic17 ? kFontDefItems16 : kFontDefItems17;
  const itemSize = family < kMagic17 ? kFontItemSize16 : kFontItemSize17;
  const countOff = family < kMagic17 ? kFontDefCountOff16 : kFontDefCountOff17;
  const out = new Map<number, FontBlock>();
  for (let i = 0; i + itemsOff + itemSize <= data.length; i++) {
    if (data[i] !== kTypeDefTable || data[i + 1] !== 0) continue;
    if (u16(data, i + 2) !== kDefFont) continue;
    const count = u32(data, i + countOff);
    if (count < 1 || count > 256) continue;
    if (i + itemsOff + itemSize * count > data.length) continue;
    for (let idx = 1; idx <= count; idx++) {
      const at = i + itemsOff + itemSize * (idx - 1);
      const hRaw = i32(data, at + 8);
      const wRaw = i32(data, at + 12);
      const spaceRaw = i32(data, at + 16);
      let pwRaw = i32(data, at + 28);
      if (!(hRaw > 0) || !(wRaw > 0)) continue;
      // 部分字块 StrokeWidth=0（样板 03 块 45）；金标 TP3041 笔宽 6 mil≈0.116×字高。
      if (!(pwRaw > 0)) pwRaw = Math.max(1, Math.round(hRaw * 0.116));
      out.set(idx, {
        hMm: units.rawToMm(hRaw),
        wMm: units.rawToMm(wRaw),
        spaceMm: spaceRaw > 0 ? units.rawToMm(spaceRaw) : 0,
        pwMm: units.rawToMm(pwRaw),
      });
    }
    if (out.size) break;
  }
  return out;
}

function refdesMetrics(
  data: Buffer,
  wrapAt: number,
  fonts: Map<number, FontBlock>,
): {
  heightMm: number;
  charWidthMm: number;
  advanceMm: number;
  strokeMm: number;
  align: "left" | "center" | "right";
  mirror: boolean;
  angleDeg: number;
} {
  const blockId = data[wrapAt + 20] || 1;
  const fallback: FontBlock = {
    wMm: kFallbackBlock.w * 0.0254,
    hMm: kFallbackBlock.h * 0.0254,
    spaceMm: kFallbackBlock.space * 0.0254,
    pwMm: kFallbackBlock.pw * 0.0254,
  };
  const blk = fonts.get(blockId) || fonts.get(1) || fallback;
  const just = data[wrapAt + 22];
  const align = just === 3 ? "center" : just === 2 ? "right" : "left";
  return {
    heightMm: blk.hMm,
    charWidthMm: blk.wMm,
    advanceMm: blk.wMm + (blk.spaceMm > 0 ? blk.spaceMm : 0),
    strokeMm: blk.pwMm,
    align,
    mirror: data[wrapAt + 23] !== 0,
    // Native16 旋转是 +36 的毫度（90000→90°），不是 +20 低 16 位。
    angleDeg: u32(data, wrapAt + 36) / 1000,
  };
}

/**
 * 从 0x30 REFDES（+PACKAGE 长字水印）读真实坐标（勿用元件原点代替）。
 * PACKAGE `0x09` 同 fa/fb/fc/fd 子类：样板 03 仅收长度≥4 的板级字（PRELIMINARY×4），
 * 跳过针号「1」「2」等短字以免灌装配。
 */
function collectRefdesTexts(
  data: Buffer,
  units: AllegroUnits,
  magic: number,
  fonts: Map<number, FontBlock>,
): AllegroText[] {
  const layout = layoutOf(magic);
  const by31 = new Map<number, number>();
  for (let i = 0; i + kSGraphicSize <= data.length; i++) {
    if (data[i] !== kTypeSGraphic || data[i + 1] !== 0) continue;
    const cls = data[i + 2]!;
    if (cls !== kClassRefdes && cls !== kClassPackage) continue;
    const key = u32(data, i + 4);
    if (!key || by31.has(key)) continue;
    by31.set(key, i);
  }
  if (!by31.size) return [];
  const seen = new Set<string>();
  const out: AllegroText[] = [];
  for (let i = 0; i + layout.wrapSize <= data.length; i++) {
    if (data[i] !== kTypeStrWrap || data[i + 1] !== 0) continue;
    const cls = data[i + 2]!;
    if (cls !== kClassRefdes && cls !== kClassPackage) continue;
    const kind = refdesUse(data[i + 3]!);
    if (!kind) continue;
    const sgKey = u32(data, i + layout.ptrOff);
    const sgAt = by31.get(sgKey);
    if (sgAt === undefined) continue;
    const body = readSgText(data, sgAt, layout.textOff);
    if (!body || isPlaceholderRef(body)) continue;
    // PACKAGE 针号/短标不进胶片；只收 PRELIMINARY 等长水印。
    if (cls === kClassPackage && body.length < 4) continue;
    const xMm = units.rawToMm(i32(data, i + layout.xyOff));
    const yMm = units.rawToMm(i32(data, i + layout.xyOff + 4));
    if (!Number.isFinite(xMm) || !Number.isFinite(yMm)) continue;
    if (Math.abs(xMm) > kCoordAbsMaxMm || Math.abs(yMm) > kCoordAbsMaxMm) continue;
    const dedupe = `${kind.use}:${kind.onBottom ? "B" : "T"}:${body}@${xMm.toFixed(3)},${yMm.toFixed(3)}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    const metrics = refdesMetrics(data, i, fonts);
    out.push({
      text: body,
      refdes: cls === kClassRefdes ? body : undefined,
      xMm,
      yMm,
      heightMm: metrics.heightMm,
      charWidthMm: metrics.charWidthMm,
      advanceMm: metrics.advanceMm,
      strokeMm: metrics.strokeMm,
      align: metrics.align,
      mirror: metrics.mirror,
      angleDeg: metrics.angleDeg,
      onBottom: kind.onBottom,
      use: kind.use,
    });
  }
  return out;
}

/**
 * 扫描位号与板级字。0x0d 真实坐标 + 0x36/0x08 FontDef 字号 + Cadence ansifont stick。
 * FAB 尺寸字暂缓：stick 字模与金标笔画 XOR 会抬 FAB（板内筛选仍净增 ~150）。
 */
export function readTexts(board: AllegroBoard, data: Buffer): void {
  const dimAll = collectDimTexts(data, board.units, board.magic);
  const fonts = readFontBlocks(data, board.units, board.magic);
  const refs = collectRefdesTexts(data, board.units, board.magic, fonts);
  board.texts = refs;
  const silk = refs.filter((t) => t.use === "silk").length;
  const assy = refs.filter((t) => t.use === "assembly").length;
  const dimN = dimAll.filter((t) => t.use === "dimension").length;
  board.notes.push(
    `texts: refdes0x0d+pkgWatermark silk=${silk} assy=${assy} fontBlocks=${fonts.size} dim=0/${dimN} (ansifont stick; FAB dim text deferred)`,
  );
}
