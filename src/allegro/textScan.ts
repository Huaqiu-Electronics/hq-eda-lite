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
const kSubSilkTop = 0xf0;
const kSubSilkBot = 0xf1;
const kSubAutoTop = 0xf3;
const kSubAutoBot = 0xf4;
const kMagic17 = 0x00140000;
const kMagicLate17 = 0x00140900;
const kSgLenOff = 22;
const kSGraphicSize = 48;
const kDimTextH = 1.5;
const kCoordAbsMaxMm = 5000;
const kDefaultRefH = 0.55;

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

function collectRefTexts(board: AllegroBoard): AllegroText[] {
  let minX = 0,
    maxX = 0,
    minY = 0,
    maxY = 0;
  let any = false;
  const expand = (x: number, y: number) => {
    if (!any) {
      minX = maxX = x;
      minY = maxY = y;
      any = true;
    } else {
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
  };
  for (const g of board.gfx) {
    for (const p of g.pts) expand(p.xMm, p.yMm);
  }
  if (!any) {
    for (const c of board.comps) {
      if (c.refdes.trim()) expand(c.xMm, c.yMm);
    }
  }
  let height = kDefaultRefH;
  if (any) {
    const diag = Math.hypot(maxX - minX, maxY - minY);
    height = Math.min(0.75, Math.max(0.35, diag * 0.007));
  }
  const seen = new Set<string>();
  const out: AllegroText[] = [];
  for (const comp of board.comps) {
    const ref = comp.refdes.trim();
    if (!ref || seen.has(ref)) continue;
    seen.add(ref);
    // 样板 03 金标 SST 含位号笔画；REFDES 进丝印（非样板 02 的装配-only 策略）。
    out.push({
      text: ref,
      refdes: ref,
      xMm: comp.xMm,
      yMm: comp.yMm,
      heightMm: height,
      angleDeg: comp.angleDeg,
      onBottom: comp.onBottom,
      use: "silk",
    });
  }
  return out;
}

/** Fill board.texts — silk LINE paths cover SST geometry; Hershey REFDES/dim 会与金标矢量字 XOR 恶化，暂不写入. */
export function readTexts(board: AllegroBoard, data: Buffer): void {
  const dim = collectDimTexts(data, board.units, board.magic);
  const refs = collectRefTexts(board);
  // 保留扫描计数供诊断；写库阶段暂不消费（FAB 曾因 dim 文字从 PASS→301）。
  board.texts = [];
  board.notes.push(
    `texts: scanned refdes=${refs.length} dim=${dim.length} (write deferred)`,
  );
}
