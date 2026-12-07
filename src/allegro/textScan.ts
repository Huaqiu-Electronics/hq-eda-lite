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
/** REFDES class（样板 03：fa/fb=装配，fc/fd=丝印）。 */
const kClassRefdes = 0x0d;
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
const kDefaultRefH = 0.55;
/** Cadence Text Blk 常见 Height≈48 mil。 */
const kRefdesHeightMm = 48 * 0.0254;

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
  if (subclass === kSubRefAssyT) return { use: "assembly", onBottom: false };
  if (subclass === kSubRefAssyB) return { use: "assembly", onBottom: true };
  if (subclass === kSubRefSilkT) return { use: "silk", onBottom: false };
  if (subclass === kSubRefSilkB) return { use: "silk", onBottom: true };
  return null;
}

/** 从 0x30 REFDES class 读真实坐标（勿用元件原点代替）。 */
function collectRefdesTexts(
  data: Buffer,
  units: AllegroUnits,
  magic: number,
): AllegroText[] {
  const layout = layoutOf(magic);
  const by31 = new Map<number, number>();
  for (let i = 0; i + kSGraphicSize <= data.length; i++) {
    if (data[i] !== kTypeSGraphic || data[i + 1] !== 0) continue;
    if (data[i + 2] !== kClassRefdes) continue;
    const key = u32(data, i + 4);
    if (!key || by31.has(key)) continue;
    by31.set(key, i);
  }
  if (!by31.size) return [];
  const seen = new Set<string>();
  const out: AllegroText[] = [];
  for (let i = 0; i + layout.wrapSize <= data.length; i++) {
    if (data[i] !== kTypeStrWrap || data[i + 1] !== 0) continue;
    if (data[i + 2] !== kClassRefdes) continue;
    const kind = refdesUse(data[i + 3]!);
    if (!kind) continue;
    const sgKey = u32(data, i + layout.ptrOff);
    const sgAt = by31.get(sgKey);
    if (sgAt === undefined) continue;
    const body = readSgText(data, sgAt, layout.textOff);
    if (!body || isPlaceholderRef(body)) continue;
    const xMm = units.rawToMm(i32(data, i + layout.xyOff));
    const yMm = units.rawToMm(i32(data, i + layout.xyOff + 4));
    if (!Number.isFinite(xMm) || !Number.isFinite(yMm)) continue;
    if (Math.abs(xMm) > kCoordAbsMaxMm || Math.abs(yMm) > kCoordAbsMaxMm) continue;
    const dedupe = `${kind.use}:${kind.onBottom ? "B" : "T"}:${body}@${xMm.toFixed(3)},${yMm.toFixed(3)}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    out.push({
      text: body,
      refdes: body,
      xMm,
      yMm,
      heightMm: kRefdesHeightMm,
      angleDeg: readAngleDeg(data, i, layout),
      onBottom: kind.onBottom,
      use: kind.use,
    });
  }
  return out;
}

/**
 * 扫描位号与板级字。0x0d 真实坐标 + Cadence `ansifont.dat`→`allegro-stick`。
 * dim 仍暂缓（曾弄坏 FAB）。
 */
export function readTexts(board: AllegroBoard, data: Buffer): void {
  const dim = collectDimTexts(data, board.units, board.magic);
  const refs = collectRefdesTexts(data, board.units, board.magic);
  board.texts = refs;
  const silk = refs.filter((t) => t.use === "silk").length;
  const assy = refs.filter((t) => t.use === "assembly").length;
  board.notes.push(
    `texts: refdes0x0d silk=${silk} assy=${assy} dim=${dim.length} (ansifont stick; dim deferred)`,
  );
}
