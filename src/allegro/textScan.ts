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
/** ETCH：铜层上的 TEXT（subclass = 铜层序号）。 */
const kClassEtchText = 0x06;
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
/** PACKAGE SILKSCREEN（Native16：F7=顶、F6=底；与 gfxScan / 金标 SST·SSB 一致）。 */
const kSubPkgSilkT = 0xf7;
const kSubPkgSilkB = 0xf6;
/**
 * 样板 03 板级 F7/F6 针号约数十；样板 01 同子类洪水 >1k（灌 SST 会炸）。
 * 超过此数则整板不收 PACKAGE SILKSCREEN 数字字。
 */
const kPkgSilkDigitFloodMax = 200;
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
  magic: number,
): { use: NonNullable<AllegroText["use"]>; onBottom: boolean } {
  if (layerClass === kClassBoard) {
    // Native16：BOARD F0 丝印在 SSB、F1 在 SST（与 gfxScan LINE 一致；样板 03「RX_CH1」@F1）。
    const native16 = (magic & kMagicMask) < kMagic17;
    if (subclass === kSubSilkTop || subclass === kSubAutoTop) {
      return { use: "silk", onBottom: native16 };
    }
    if (subclass === kSubSilkBot || subclass === kSubAutoBot) {
      return { use: "silk", onBottom: !native16 };
    }
  }
  return { use: "dimension", onBottom: false };
}

function readSgText(data: Buffer, off: number, textOff: number, keepSpaces = false): string {
  if (off < 0 || off + textOff >= data.length) return "";
  const len = u16(data, off + kSgLenOff);
  if (len === 0 || len > 256) return "";
  const start = off + textOff;
  if (start + len > data.length) return "";
  let raw = data.subarray(start, start + len);
  const nul = raw.indexOf(0);
  if (nul >= 0) raw = raw.subarray(0, nul);
  const body = raw.toString("latin1");
  return keepSpaces && body.trim() ? body : body.trim();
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
    const { use, onBottom } = boardTextUse(layerClass, subclass, magic);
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
  // PACKAGE Native16：F7/F6=SILKSCREEN_TOP/BOTTOM（与 gfxScan 一致；针号「8」等同点兼有 fd+f7）。
  // 未收时金标 SST/PLACE 呈 figure-8 stick 残差 ~11 mm²。
  // FC/FD（上表 kSubRefSilk*）亦承载板级极性字「E/B/C」→ ASB+SSB。
  if (subclass === kSubPkgSilkT) return { use: "silk", onBottom: false };
  if (subclass === kSubPkgSilkB) return { use: "silk", onBottom: true };
  return null;
}

/** 字块尺寸（mm）。spaceMm = FontDef CharacterSpace（字距）。 */
type FontBlock = { wMm: number; hMm: number; pwMm: number; spaceMm: number; strokeFromZero?: boolean };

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
      // 小字 h=0.5→2.3 mil 时装配金标仍 6 mil：记 strokeFromZero，write 仅抬 assembly。
      let strokeFromZero = false;
      if (!(pwRaw > 0)) {
        pwRaw = Math.max(1, Math.round(hRaw * 0.116));
        strokeFromZero = true;
      }
      out.set(idx, {
        hMm: units.rawToMm(hRaw),
        wMm: units.rawToMm(wRaw),
        spaceMm: spaceRaw > 0 ? units.rawToMm(spaceRaw) : 0,
        pwMm: units.rawToMm(pwRaw),
        strokeFromZero,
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
  strokeFromZero?: boolean;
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
    strokeFromZero: !!blk.strokeFromZero,
    align,
    mirror: data[wrapAt + 23] !== 0,
    // Native16 旋转是 +36 的毫度（90000→90°），不是 +20 低 16 位。
    angleDeg: u32(data, wrapAt + 36) / 1000,
  };
}

/**
 * 从 0x30 REFDES（+PACKAGE 长字水印）读真实坐标（勿用元件原点代替）。
 * PACKAGE `0x09`：fa/fb/fc/fd + F7/F6 丝印子类。板级长水印（PRELIMINARY）+ 纯数字针号
 * （金标 SST/AST/PLACE 有「8」「15」等；针号常 fd 与 F7 各一份）+ 短字母极性标
 * （样板 03「E/B/C」@F6/FC，ASB/SSB 双胶片）；拒「3.4」等尺寸短标。
 */
function collectRefdesTexts(
  filmWidths: ReadonlyMap<string, number>,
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
    if (cls !== kClassRefdes && cls !== kClassPackage && cls !== kClassBoard) continue;
    const key = u32(data, i + 4);
    if (!key || by31.has(key)) continue;
    by31.set(key, i);
  }
  if (!by31.size) return [];
  // 预扫 PACKAGE F7/F6 板级数字字数量，防样板 01 类洪水。
  let pkgSilkDigitN = 0;
  for (let i = 0; i + layout.wrapSize <= data.length; i++) {
    if (data[i] !== kTypeStrWrap || data[i + 1] !== 0) continue;
    if (data[i + 2] !== kClassPackage) continue;
    const sub = data[i + 3]!;
    if (sub !== kSubPkgSilkT && sub !== kSubPkgSilkB) continue;
    const sgAt = by31.get(u32(data, i + layout.ptrOff));
    if (sgAt === undefined) continue;
    const body = readSgText(data, sgAt, layout.textOff);
    if (!/^\d+$/.test(body)) continue;
    const xMm = units.rawToMm(i32(data, i + layout.xyOff));
    const yMm = units.rawToMm(i32(data, i + layout.xyOff + 4));
    if (!Number.isFinite(xMm) || !Number.isFinite(yMm)) continue;
    if (Math.hypot(xMm, yMm) < 6) continue;
    pkgSilkDigitN++;
  }
  const allowPkgSilkDigits = pkgSilkDigitN > 0 && pkgSilkDigitN <= kPkgSilkDigitFloodMax;

  const seen = new Set<string>();
  const out: AllegroText[] = [];
  for (let i = 0; i + layout.wrapSize <= data.length; i++) {
    if (data[i] !== kTypeStrWrap || data[i + 1] !== 0) continue;
    const cls = data[i + 2]!;
    const sub = data[i + 3]!;
    let kind: { use: NonNullable<AllegroText["use"]>; onBottom: boolean } | null = null;
    if (cls === kClassRefdes || cls === kClassPackage) {
      if ((magic >>> 16) === 0x13 && cls === kClassPackage &&
          (sub === kSubPkgSilkT || sub === kSubPkgSilkB)) continue;
      // Native16 位号只接受放置实例的文字链，不能用正文内容猜测模板。
      if ((magic >>> 16) === 0x13 && cls === kClassRefdes && (sub === kSubRefAssyT || sub === kSubRefAssyB)) continue;
      kind = refdesUse(sub);
      if (
        kind &&
        cls === kClassPackage &&
        (sub === kSubPkgSilkT || sub === kSubPkgSilkB) &&
        !allowPkgSilkDigits
      ) {
        kind = null;
      }
    } else if (cls === kClassBoard) {
      // BOARD GEOMETRY/SILKSCREEN_*（样板 03「RX_CH1」）；FAB_NOTES 等仍走 dim 暂缓。
      // Native16 板级丝印仅由头部 0x90 链发布，不能再从负载线性搜索补入。
      if ((magic >>> 16) === 0x13 && (sub === kSubSilkTop || sub === kSubSilkBot)) continue;
      const bu = boardTextUse(cls, sub, magic);
      if (bu.use === "silk") kind = bu;
    }
    if (!kind) continue;
    const sgKey = u32(data, i + layout.ptrOff);
    const sgAt = by31.get(sgKey);
    if (sgAt === undefined) continue;
    const body = readSgText(data, sgAt, layout.textOff);
    if (!body || isPlaceholderRef(body)) continue;
    // PACKAGE：长水印一律收；短字收纯数字针号 + 字母极性标（E/B/C）；拒「3.4」等。
    const pkgShortDigit = /^\d+$/.test(body);
    const pkgShortAlpha = /^[A-Za-z]{1,3}$/.test(body);
    if (
      cls === kClassPackage &&
      body.length < 4 &&
      !pkgShortDigit &&
      !pkgShortAlpha
    ) {
      continue;
    }
    const xMm = units.rawToMm(i32(data, i + layout.xyOff));
    const yMm = units.rawToMm(i32(data, i + layout.xyOff + 4));
    if (!Number.isFinite(xMm) || !Number.isFinite(yMm)) continue;
    if (Math.abs(xMm) > kCoordAbsMaxMm || Math.abs(yMm) > kCoordAbsMaxMm) continue;
    // 定义侧本地针号/极性字（|xy|≲数 mm 或负象限）勿当板坐标；实例副本已在板坐标。
    if (
      cls === kClassPackage &&
      (pkgShortDigit || pkgShortAlpha) &&
      (Math.hypot(xMm, yMm) < 6 || xMm < 0 || yMm < 0)
    ) {
      continue;
    }
    // PACKAGE「PRELIMINARY」：样板 03 金标 AST 无底缘一条（y≈2.6@45°）；其余三条对齐。
    if (
      cls === kClassPackage &&
      body.length >= 4 &&
      /PRELIMINARY/i.test(body) &&
      yMm < 5
    ) {
      continue;
    }
    // 板外 STACKUP 注记（x≪0）不进 ROI 丝印。
    if (cls === kClassBoard && (xMm < -1 || xMm > 200 || yMm < -1 || yMm > 500)) continue;
    const dedupe = `${kind.use}:${kind.onBottom ? "B" : "T"}:${body}@${xMm.toFixed(3)},${yMm.toFixed(3)}`;
    if (seen.has(dedupe)) continue;
    const metrics = refdesMetrics(data, i, fonts);
    // 17.x 的零宽字采用本面胶片声明。显式零表示不出笔画，不能按字高补宽。
    if ((magic >>> 16) === 0x14 && kind.use === "silk" && metrics.strokeFromZero) {
      const width = filmWidths.get(kind.onBottom ? "SILK_BOTTOM" : "SILK_TOP");
      if (!width) continue;
      metrics.strokeMm = width * units.unitToMm();
      metrics.strokeFromZero = false;
    }
    seen.add(dedupe);
    out.push({
      text: body,
      refdes: cls === kClassRefdes ? body : undefined,
      xMm,
      yMm,
      heightMm: metrics.heightMm,
      charWidthMm: metrics.charWidthMm,
      advanceMm: metrics.advanceMm,
      strokeMm: metrics.strokeMm,
      strokeFromZero: metrics.strokeFromZero,
      align: metrics.align,
      mirror: metrics.mirror,
      angleDeg: metrics.angleDeg,
      onBottom: kind.onBottom,
      use: kind.use,
      packagePin: cls === kClassPackage && /^\d+$/.test(body),
      packagePolarity: cls === kClassPackage && pkgShortAlpha,
    });
  }
  return out;
}

/** 板级工艺字只能由 STR_WRAP 主链和 SGRAPHIC 的双向引用共同证明。 */
export function boardToolingTexts(data: Buffer, magic: number): Map<number, number> {
  return boardTextWraps(data,magic,false);
}

/** 普通 ETCH 与工艺字均按板级包装链读取。02 标志的 ETCH 正文另由轮廓文字扫描器发布。 */
function boardTextWraps(data: Buffer, magic: number, etch: boolean): Map<number, number> {
  const layout = layoutOf(magic);
  const result = new Map<number, number>();
  if (data.length < 0x94) return result;
  const strings = new Map<number, number>();
  const links = new Map<number, number>();
  // 同键冲突保留为无效记录，不按扫描先后选择。
  function add(table: Map<number, number>, at: number, key = u32(data, at + 4)) {
    if (key) table.set(key, table.has(key) ? -1 : at);
  }
  for (let i = 0; i + 12 <= data.length; i += 4) {
    const h = u32(data,i);
    // ETCH 和 BOARD 可复用正文键。联合成员码与正文键索引，低 32 位为正文键。
    if ((h & 0xffff) === kTypeSGraphic || (etch && (h & 0xffffff) === 0x060231))
      add(strings,i,u32(data,i+4)+(etch ? (h >>> 16)*0x100000000 : 0));
  }
  for (let i = 0; i + 12 <= data.length; i += 4) {
    const h = u32(data, i);
    if ((h & 0xffff) === 3) { add(links, i); continue; }
    if ((h & 0xffff) !== kTypeStrWrap || i + layout.wrapSize > data.length) continue;
    const ptr = u32(data,i+layout.ptrOff);
    const sg = strings.get(ptr+(etch ? (h >>> 16)*0x100000000 : 0));
    if (!ptr || sg === undefined || sg < 0 || u32(data,sg+4) !== ptr || u32(data,sg+8) !== u32(data,i+4)) continue;
    const tag = u32(data,sg);
    // 带标志的字串可连接主链，不能在这里二次出片。
    if (tag !== h+1 && !(etch && (h & 0xffffff) === 0x060030 && tag === h+0x201)) continue;
    add(links,i);
  }
  const tail = u32(data, 0x8c);
  let key = u32(data, 0x90);
  const seen = new Set<number>();
  // 仅板头可达的字参与出片。FDEF 的文字链回到定义，不能混入。
  while (tail && key !== tail) {
    const at = links.get(key);
    if (!key || at === undefined || at < 0 || seen.has(key)) return new Map();
    seen.add(key);
    const h = u32(data,at);
    if (etch ? (h & 0xffffff) === 0x060030 : h === 0xfa010030) {
      const sg = strings.get(u32(data,at+layout.ptrOff)+(etch ? (h >>> 16)*0x100000000 : 0))!;
      if (u32(data,sg) === h+1) result.set(at,sg);
    }
    key = u32(data, at + 8);
  }
  return result;
}

/** 17.2 的 OUTLINE 字只认板头，带状态的 ETCH 字还可来自板级 SHAPE 的属性链。 */
export function filmTextLinks172(data:Buffer, strings:ReadonlyMap<number,number>) {
  const result=new Map<number,number>();
  if (!strings.size || data.length<0x94 || u32(data,0)!==0x140400) return result;
  const head=u32(data,0x54);
  const links=new Map<number,Map<number,number>>(), shapes=new Map<number,number>();
  // 同一个键在不同父链上可能重用，同一父链上的重键不可解引用。
  function add(group:Map<number,number>,key:number,at:number) {
    if (key) group.set(key,group.has(key) ? -1 : at);
  }
  for (let at=0;at+16<=data.length;at+=4) {
    const tag=u32(data,at)&65535, key=u32(data,at+4), owner=u32(data,at+12);
    if (tag===0x28 && owner===head && at+76<=data.length) add(shapes,key,at);
    if (!owner || !key || (tag!==3 && tag!==0x30)) continue;
    if (!links.has(owner)) links.set(owner,new Map());
    add(links.get(owner)!,key,at);
  }
  // 先验证完整闭链。链头为零、错误尾键或循环均不能发布部分文字。
  function members(group:ReadonlyMap<number,number>|undefined,owner:number,key:number) {
    const offsets=new Set<number>();
    if (!owner || !group) return offsets;
    while (key!==owner) {
      const at=group.get(key);
      if (at===undefined || at<0 || offsets.has(at)) return new Set<number>();
      offsets.add(at);
      key=u32(data,at+8);
    }
    return offsets;
  }
  function collect(owner:number,first:number) {
    for (const at of members(links.get(owner),owner,first)) {
      const tag=u32(data,at);
      const outline=tag===0xfd010030 && owner===u32(data,0x8c);
      if ((!outline && (tag&0xffffff)!==0x060030) || at+56>data.length) continue;
      const sg=strings.get(u32(data,at+28));
      // 同一物理层的正文必须回指包装，两个原点均用整数 DBU 校验。
      if (sg===undefined || sg<0 || sg+24>data.length || u32(data,sg)!==tag+(outline?1:0x201) ||
          u32(data,sg+8)!==u32(data,at+4) || u32(data,sg+12)!==u32(data,at+40) ||
          u32(data,sg+16)!==u32(data,at+44)) continue;
      result.set(at,sg);
    }
  }
  collect(u32(data,0x8c),u32(data,0x90));
  for (const at of members(shapes,head,u32(data,0x58))) collect(u32(data,at+4),u32(data,at+48));
  return result;
}

/** 按 FontDef 还原板级工艺字，胶片选择独立处理。 */
function collectToolingTexts(
  data: Buffer,
  units: AllegroUnits,
  magic: number,
  fonts: Map<number, FontBlock>,
): AllegroText[] {
  const layout = layoutOf(magic);
  const out: AllegroText[] = [];
  const seen = new Set<string>();
  for (const [i, sgAt] of boardToolingTexts(data, magic)) {
    const body = readSgText(data, sgAt, layout.textOff);
    if (!body) continue;
    const xMm = units.rawToMm(i32(data, i + layout.xyOff));
    const yMm = units.rawToMm(i32(data, i + layout.xyOff + 4));
    if (!Number.isFinite(xMm) || !Number.isFinite(yMm)) continue;
    if (Math.abs(xMm) > kCoordAbsMaxMm || Math.abs(yMm) > kCoordAbsMaxMm) continue;
    const dedupe = `${body}@${xMm.toFixed(3)},${yMm.toFixed(3)}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    const metrics = refdesMetrics(data, i, fonts);
    out.push({
      text: body,
      xMm,
      yMm,
      heightMm: metrics.heightMm,
      charWidthMm: metrics.charWidthMm,
      advanceMm: metrics.advanceMm,
      strokeMm: metrics.strokeMm,
      strokeFromZero: metrics.strokeFromZero,
      align: metrics.align,
      mirror: metrics.mirror,
      angleDeg: metrics.angleDeg,
      onBottom: false,
      use: "tooling",
    });
  }
  return out;
}


/**
 * ETCH/<铜层> 上的 TEXT：源记录 class=ETCH、subclass=铜层序号，金标该铜层按 FontDef 落笔
 * （20 BOTTOM「C6R2」）。层归属只读源 subclass，不看胶片列表。
 */
function collectEtchTexts(
  data: Buffer,
  units: AllegroUnits,
  magic: number,
  fonts: Map<number, FontBlock>,
  copperCount: number,
  filmWidths: ReadonlyMap<string,number>,
  boardSubToCopper?: Map<number, number>,
  defKeys?: ReadonlySet<number>,
  outlineLayers:readonly number[]=[],
): AllegroText[] {
  const layout = layoutOf(magic);
  // 两个来源的正文键分别索引。板级同名子类不能覆盖 ETCH 记录。
  const etchStrings = new Map<number, number>(), boardStrings = new Map<number, number>();
  const flagged = new Map<number,number>();
  for (let i = 0; i + kSGraphicSize <= data.length; i++) {
    if (data[i] === kTypeSGraphic && magic===0x140400 && !(i%4) &&
        ((u32(data,i)&0xffffff)===0x060231 || (outlineLayers.length && u32(data,i)===0xfd010031))) {
      const key=u32(data,i+4);
      if (key) flagged.set(key,flagged.has(key) ? -1 : i);
      continue;
    }
    if (data[i] !== kTypeSGraphic || data[i + 1] !== 0) continue;
    const cls = data[i + 2];
    if (cls !== kClassEtchText && !(boardSubToCopper?.size && cls === kClassBoard)) continue;
    const records = cls === kClassEtchText ? etchStrings : boardStrings;
    const key = u32(data, i + 4);
    if (key && !records.has(key)) records.set(key, i);
  }
  const out: AllegroText[] = [], boardLabels: AllegroText[] = [];
  const selected=filmTextLinks172(data,flagged);
  if (!etchStrings.size && !boardStrings.size && !selected.size) return out;
  // 16.x 的定义模板可以含有完整的 ETCH 字串对，唯有板头主链能证明板级归属。
  const native = (magic >>> 16) === 0x13 ? boardTextWraps(data,magic,true) : undefined;
  const seen = new Set<string>();
  for (let i = 0; i + layout.wrapSize <= data.length; i++) {
    if (data[i] !== kTypeStrWrap || data[i + 1] !== 0) continue;
    const isEtch = data[i + 2] === kClassEtchText;
    // 16.x 的 BOARD 字由胶片链单独解析，此处只映射其它布局。
    const boardCopper = data[i + 2] === kClassBoard ? boardSubToCopper?.get(data[i + 3]!) : undefined;
    const outline=selected.has(i) && u32(data,i)===0xfd010030;
    if (!isEtch && !outline && boardCopper === undefined) continue;
    // 17.x 包装 +12 为父键。定义侧模板文字不进入板级铜片。
    if (defKeys?.has(u32(data, i + 12))) continue;
    const targets=outline ? outlineLayers : [isEtch ? data[i + 3]! : boardCopper!];
    // 状态位只影响正文归属。字形、字距、旋转和笔宽由原 FontDef 路径解释。
    const sgAt = isEtch && native ? native.get(i) :
      selected.get(i) ?? (isEtch ? etchStrings : boardStrings).get(u32(data, i + layout.ptrOff));
    if (sgAt === undefined) continue;
    // 前后空格占用字位，保留原文。
    const body = readSgText(data, sgAt, layout.textOff, true);
    if (!body) continue;
    const xMm = units.rawToMm(i32(data, i + layout.xyOff));
    const yMm = units.rawToMm(i32(data, i + layout.xyOff + 4));
    if (!Number.isFinite(xMm) || !Number.isFinite(yMm)) continue;
    if (Math.abs(xMm) > kCoordAbsMaxMm || Math.abs(yMm) > kCoordAbsMaxMm) continue;
    // 在板框几何被拆成各层路径之前，保留每张铜片独立的 OUTLINE 选择和制片笔宽。
    for (const sub of targets) {
      if (sub>=copperCount) continue;
      // 去重键保留源整数锚点，近邻文字不因毫米格式化而合并。
      const dedupe = JSON.stringify([data[i+2],sub,body,i32(data,i+layout.xyOff),i32(data,i+layout.xyOff+4)]);
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      const metrics = refdesMetrics(data, i, fonts);
      (isEtch ? out : boardLabels).push({
        text: body,
        strokeGridMm: units.rawToMm(1),
        xMm,
        yMm,
        heightMm: metrics.heightMm,
        charWidthMm: metrics.charWidthMm,
        advanceMm: metrics.advanceMm,
        // 铜片零宽文字保留未定义状态或使用明确的本层笔宽，不能由字高估算。
        strokeMm: metrics.strokeFromZero ? (filmWidths.get(`ETCH/${sub}`) ?? 0) * units.unitToMm() : metrics.strokeMm,
        strokeFromZero: metrics.strokeFromZero,
        align: metrics.align,
        mirror: metrics.mirror,
        // 17.2 板级 ETCH 包装的角度在锚点之后，+36 仍是引用区。
        angleDeg: magic === 0x140400 ? i32(data,i+52)/1000 : metrics.angleDeg,
        onBottom: false,
        use: "etch",
        copperLayer: sub,
      });
    }
  }
  // 与原生 collectEtchTexts 一致，先输出 ETCH，再按源顺序输出 BOARD GEOMETRY。
  return out.concat(boardLabels);
}

/**
 * 扫描位号与板级字。0x0d 真实坐标 + 0x36/0x08 FontDef 字号 + Cadence ansifont stick。
 * FAB 尺寸字暂缓：stick 字模与金标笔画 XOR 会抬 FAB（板内筛选仍净增 ~150）。
 */
export function readTexts(board: AllegroBoard, data: Buffer, filmWidths: ReadonlyMap<string, number> = new Map()): void {
  const dimAll = collectDimTexts(data, board.units, board.magic);
  const fonts = readFontBlocks(data, board.units, board.magic);
  const refs = collectRefdesTexts(filmWidths, data, board.units, board.magic, fonts);
  const tooling = collectToolingTexts(data, board.units, board.magic, fonts);
  const boardSubToCopper = new Map<number, number>();
  // 16.x 以 FILM 成员为准。同名既不能给未选中的层补字，也不能重复发布已选中的字。
  if ((board.magic & kMagicMask) >= kMagic17) (board.boardSubNames ?? []).forEach((n, idx) => {
    const ci = board.layerNames.findIndex((l) => l.toLowerCase() === n.toLowerCase());
    if (n && ci >= 0) boardSubToCopper.set(idx, ci);
  });
  const etchTexts = collectEtchTexts(
    data,
    board.units,
    board.magic,
    fonts,
    board.copperCount,
    filmWidths,
    boardSubToCopper,
    (board.magic & kMagicMask) >= kMagic17 && (board.magic & kMagicMask) < kMagicLate17 ? board.fpDefKeys : undefined,
    board.magic===0x140400 ? board.filmOutlineByLayer?.flatMap((use,i)=>use ? [i] : []) : [],
  );
  board.texts = refs.concat(tooling, etchTexts);
  const silk = refs.filter((t) => t.use === "silk").length;
  const assy = refs.filter((t) => t.use === "assembly").length;
  const dimN = dimAll.filter((t) => t.use === "dimension").length;
  board.notes.push(
    `texts: refdes0x0d+pkg+boardSilk silk=${silk} assy=${assy} tooling=${tooling.length} etchText=${etchTexts.length} fontBlocks=${fonts.size} dim=0/${dimN} (ansifont stick; FAB dim text deferred)`,
  );
}
