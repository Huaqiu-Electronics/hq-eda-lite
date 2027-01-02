import { emptyPt } from "./types.js";
import { isLayout25 } from "./layout25.js";
/** 17.x padstack geometry (AllegroPadGeom.cpp, kCuBaseOld=0x3fc, stride 0x90). */

import { i32, u32 } from "./buf.js";
import type { AllegroBoard, AllegroPadGeom, AllegroPadLayer, AllegroPt } from "./types.js";
import type { AllegroUnits } from "./units.js";

const kCuBase = 0x3fc;
const kCuStride = 0x90;
const kTechBaseOld = 0xc0;
const kTechBaseNew = 0xe0;
const kTechStride = 36;
const kOffDrill = 64;
const kFigCircle = 2;
const kFigRoundSq = 3;
const kFigSquare = 5;
const kFigOblong = 6;
/** 17.x / Native16 长圆（SMD010X055 等）；落库前归一成 11。 */
const kFigOblong12 = 12;
const kFigOblong2 = 11;
const kFigShape = 22;
/** Donut（Cadence/KiCad TYPE_DONUT=0x19）：外径 + Z1 内径。 */
const kFigDonut = 25;
const kMagicMask = 0xffffff00;
const kPadLayout15 = 0x00150000;

/** 17.2 类型 27、28 的高字按左下、右下、右上、左上声明处理的角。 */
function cornerSlot(layer:AllegroPadLayer, mask:number, radius:number, type:number, w:number, h:number): void {
  // 圆角在短边中点相切时没有直线，不能生成反向短边。
  const r=type===27 ? Math.min(radius,w,h) : radius;
  const out:AllegroPt[]=[];
  for (let i=0;i<4;i++) {
    const sx=i===0 || i===3 ? -1 : 1, sy=i<2 ? -1 : 1;
    const d=mask & (1<<i) ? r : 0;
    const xMm=sx*(w-(i%2 ? d : 0)), yMm=sy*(h-(i%2 ? 0 : d));
    const last=out.at(-1);
    if (!last || last.xMm!==xMm || last.yMm!==yMm) out.push({...emptyPt(),xMm,yMm});
    // 倒角直接连接同一对切点。圆弧数据属于到达点，镜像与旋转由引脚放置统一处理。
    if (!d) continue;
    const end={...emptyPt(),xMm:sx*(w-(i%2 ? 0 : d)),yMm:sy*(h-(i%2 ? d : 0))};
    out.push(type===28 ? end : {...end,isArc:true,clockwise:false,radiusMm:d,
      cxMm:sx*(w-d),cyMm:sy*(h-d)});
  }
  layer.figType=kFigShape;
  layer.sourceFigType=type;
  layer.outline=out;
}

function isCopperFig(type: number): boolean {
  return (
    type === kFigCircle ||
    type === kFigRoundSq ||
    type === kFigSquare ||
    type === kFigOblong ||
    type === kFigOblong2 ||
    type === kFigOblong12 ||
    type === kFigShape ||
    type === kFigDonut
  );
}

/**
 * Donut → 单环接缝多边形（FreePoly / earcut 填成圆环，中心不填）。
 * 外圆先回到角 0，再沿同一射线切入内圆并原路返回，接缝面积为 0。
 * 若在最后一瓣直接跳进内圆，两条径向边错开 360°/n，圆环缺一瓣。
 */
function donutOutlineMm(outerMm: number, innerMm: number): AllegroPt[] {
  const outerR = outerMm * 0.5;
  const innerR = innerMm * 0.5;
  if (!(outerR > 0.01) || !(innerR > 0) || !(innerR < outerR - 1e-4)) return [];
  const kSeg = 32;
  const twoPi = Math.PI * 2;
  const at = (radius: number, angle: number): AllegroPt => ({
    xMm: radius * Math.cos(angle),
    yMm: radius * Math.sin(angle),
    isArc: false,
    cxMm: 0,
    cyMm: 0,
    radiusMm: 0,
    clockwise: false,
    widthMm: 0,
  });
  const ring: AllegroPt[] = [];
  for (let i = 0; i < kSeg; i++) ring.push(at(outerR, (twoPi * i) / kSeg));
  // 补上外圆最后一瓣；接缝固定在角 0，回程与去程重合。
  ring.push(at(outerR, 0));
  ring.push(at(innerR, 0));
  for (let i = kSeg - 1; i >= 1; i--) ring.push(at(innerR, (twoPi * i) / kSeg));
  ring.push(at(innerR, 0));
  return ring;
}

function normalizeDonutLayer(
  data: Buffer,
  slotBase: number,
  units: AllegroUnits,
  layer: AllegroPadLayer,
): void {
  if (layer.figType !== kFigDonut) return;
  const outerMm = Math.max(layer.sizeXMm, layer.sizeYMm);
  const innerDbu = slotBase >= 0 && slotBase + 20 <= data.length ? i32(data, slotBase + 16) : 0;
  const innerMm = dbuOk(innerDbu, units) ? units.rawToMm(Math.abs(innerDbu)) : 0;
  const ring = donutOutlineMm(outerMm, innerMm);
  if (ring.length < 6) {
    layer.figType = kFigCircle;
    return;
  }
  layer.outline = ring;
  layer.figType = kFigShape;
}

function dbuOk(dbu: number, units: AllegroUnits, minMm = 0.05): boolean {
  const absVal = Math.abs(dbu);
  if (absVal <= 0) return false;
  const lo = Math.max(1, units.mmToRaw(minMm));
  const hi = Math.max(lo, units.mmToRaw(127));
  return absVal >= lo && absVal <= hi;
}

function readSlot(
  data: Buffer,
  padOff: number,
  slot: number,
  units: AllegroUnits,
  minMm = 0.05,
): { w: number; h: number; figType: number; figKey: number; offsetX: number; offsetY: number } | null {
  const base = padOff + slot;
  if (base < 0 || base + 16 > data.length) return null;
  const rawType = i32(data, base);
  // 17.2 固定导体与工艺槽共用角位布局。排除相邻的负片和热焊盘子槽。
  const techRole = (slot - kTechBaseOld) / kTechStride - 14;
  const regular = slot >= kCuBase && (slot - kCuBase) % kCuStride === 0;
  const fixedSlot = u32(data, 0) === 0x140400 && (u32(data, padOff) & 65535) === 0x1c &&
    (regular || (Number.isInteger(techRole) && techRole >= 0 && techRole < 4)) && base + 36 <= data.length &&
    !u32(data, base + 4) && i32(data, base + 8) > 0 && i32(data, base + 12) > 0;
  // 带四角位的类型 6 仍为直角。27 为圆角，28 为等距直倒角。
  const type = fixedSlot && rawType === 0x000f0006 ? 6 : rawType;
  const fig = type & 65535, mask = type >>> 16;
  const corners = fixedSlot && (fig===27 || fig===28) && mask>0 && mask<=15 && i32(data,base+16)>0;
  if (!isCopperFig(type) && !corners) return null;
  if (fig===28) {
    // 同一条边被两端切角时需容纳两份切边长度。非法值不缩短、不补角。
    const cut=i32(data,base+16);
    const nx=(mask&3)===3 || (mask&12)===12 ? 2 : 1;
    const ny=(mask&6)===6 || (mask&9)===9 ? 2 : 1;
    if (cut*nx>i32(data,base+8) || cut*ny>i32(data,base+12)) return null;
  }
  const a = i32(data, base + 4);
  const b = i32(data, base + 8);
  const c = i32(data, base + 12);
  let width = 0;
  let height = 0;
  // 17.2 的 0x1c 固定槽用零哨兵和正尺寸直接描述图元，不受旧候选的 127 mm 限制。
  const fixed = u32(data,0) === 0x140400 && (u32(data,padOff) & 65535) === 0x1c;
  if (a === 0 && ((fixed && b > 0 && c > 0) || (dbuOk(b, units, minMm) && dbuOk(c, units, minMm)))) {
    width = b;
    height = c;
  } else if (dbuOk(a, units, minMm) && dbuOk(b, units, minMm) && (c === 0 || !dbuOk(c, units, minMm))) {
    width = a;
    height = b;
  } else {
    return null;
  }
  const figKey = type === kFigShape ? u32(data, base + 32) : 0;
  // 17.2 的 type,0,w,h 槽用有符号源单位记录焊盘相对 PIN 的偏移。
  const magic = u32(data, 0) & kMagicMask;
  const hasOffset = ((magic >= 0x00140400 && magic <= 0x00140700) || isLayout25(magic)) &&
    a === 0 && base + 28 <= data.length;
  return {
    w: Math.abs(width),
    h: Math.abs(height),
    figType: type,
    figKey,
    offsetX: hasOffset ? i32(data, base + 20) : 0,
    offsetY: hasOffset ? i32(data, base + 24) : 0,
  };
}

/** 各层独立读取半径和角位，圆角半边在源网格上截断，直倒角向外取整。 */
function applyCorners(layer:AllegroPadLayer, slot:NonNullable<ReturnType<typeof readSlot>>,
                      data:Buffer, at:number, units:AllegroUnits): void {
  const kind = slot.figType & 65535;
  if (kind !== 27 && kind !== 28) return;
  const half = (size:number) => units.rawToMm(kind === 27 ? Math.floor(size/2) : Math.ceil(size/2));
  cornerSlot(layer,slot.figType>>>16,units.rawToMm(i32(data,at+16)),kind,half(slot.w),half(slot.h));
}

export function copperBaseForMagic(magic: number): number {
  return (magic & kMagicMask) >= kPadLayout15 ? 0x41c : kCuBase;
}

/**
 * 17.x 每层三子槽：REGULAR +0x00、FLASH/AntiPad +0x48、THERMAL +0x6c
 * （0x90 步长内；实测 14 via 2200raw：+0x48=3200 antipad、+0x6c=3200 thermal OD）。
 * type 23/28 为 FLASH/符号型；尺寸编码与 regular 相同（type,0,w,h）。
 */
function readSubSlot17(
  data: Buffer,
  padOff: number,
  slot: number,
  units: AllegroUnits,
): { wMm: number; hMm: number } | null {
  const base = padOff + slot;
  if (base < 0 || base + 16 > data.length) return null;
  const type = i32(data, base);
  if (type === 0) return null;
  const a = i32(data, base + 4);
  const b = i32(data, base + 8);
  const c = i32(data, base + 12);
  let w = 0;
  let h = 0;
  if (a === 0 && dbuOk(b, units, 0.05) && dbuOk(c, units, 0.05)) {
    w = b;
    h = c;
  } else if (dbuOk(a, units, 0.05) && dbuOk(b, units, 0.05)) {
    w = a;
    h = b;
  } else {
    return null;
  }
  return { wMm: units.rawToMm(Math.abs(w)), hMm: units.rawToMm(Math.abs(h)) };
}

export function readPadGeom17(
  data: Buffer,
  padOff: number,
  units: AllegroUnits,
  copperCount: number,
  figures: Map<number, AllegroPt[]>,
  thermals?: (first: number, name: number) => AllegroPt[][] | undefined,
  flash?: { names: ReadonlyMap<number,string>; positiveOnly: boolean },
): AllegroPadGeom | null {
  if (padOff < 0 || padOff + 40 > data.length) return null;
  const magic = u32(data, 0) & kMagicMask;
  const copperBase = copperBaseForMagic(magic);
  let drillMm = 0;
  const rawDrill = i32(data, padOff + kOffDrill);
  // 与铜槽分开读取固定孔径，不能由盘径反推钻孔。
  const fixed = u32(data,0) === 0x140400 && (u32(data,padOff) & 65535) === 0x1c;
  if ((fixed && rawDrill > 0) || dbuOk(rawDrill, units)) drillMm = units.rawToMm(Math.abs(rawDrill));

  const layers: AllegroPadLayer[] = [];
  let outW = 0;
  let outH = 0;
  let outFig = 0;
  // 17.2 单铜槽从物理槽零读取，高字节只描述其在局部叠层中的位置。
  const first = data[padOff+3]!;
  const single = (magic === 0x00140400 || isLayout25(magic)) && padOff+68 <= data.length &&
    u32(data,padOff+44) === 1 && rawDrill === 0;
  if (single && first >= copperCount) return null;
  // 17.2 钻孔栈 +3 是起层，+44 是连续槽数。局部槽从零开始，零槽只保留钻孔和工艺层。
  const drilled = fixed && rawDrill > 0;
  const layerTotal = drilled ? u32(data,padOff+44) : single ? 1 : Math.max(1, copperCount);
  const baseLayer = single || (drilled && layerTotal) ? first : 0;
  if (drilled && baseLayer + layerTotal > copperCount) return null;
  for (let layerIndex = 0; layerIndex < layerTotal; layerIndex++) {
    const slot = readSlot(data, padOff, copperBase + layerIndex * kCuStride, units);
    if (!slot) continue;
    const layer: AllegroPadLayer = {
      singleCopperSlot: single,
      layerIndex: baseLayer + layerIndex,
      sizeXMm: units.rawToMm(slot.w),
      sizeYMm: units.rawToMm(slot.h),
      figType: slot.figType,
      sourceFigType: slot.figType,
      offsetXMm: units.rawToMm(slot.offsetX),
      offsetYMm: units.rawToMm(slot.offsetY),
      outline: slot.figKey ? [...(figures.get(slot.figKey) ?? [])] : [],
    };
    // type=6 is FIG_RECTANGLE (AllegroPadShape); type=12→11 oblong（同 padScan/Native16）。
    // 类型 3 以原生对边距定义正八边形，不按近似等轴转为圆。
    if (slot.figType === 3 && slot.w !== slot.h) {
      layer.figType = 5;
    } else if (slot.figType === kFigOblong12) {
      layer.figType = kFigOblong2;
    }
    const layerOff = copperBase + layerIndex * kCuStride;
    applyCorners(layer,slot,data,padOff+layerOff,units);
    normalizeDonutLayer(data, padOff + layerOff, units, layer);
    // 17.2 每层四槽依次为 AntiPad、Thermal、Regular、保留槽。
    // AntiPad 与 Thermal 位于本层 Regular 之前，+0x48 已是下一层的 AntiPad。
    const slots172 = magic === 0x00140400;
    const antiOff = layerOff + (slots172 ? -0x48 : 0x48);
    const thermOff = layerOff + (slots172 ? -0x24 : 0x6c);
    if (slots172 && padOff + layerOff + 36 <= data.length) {
      const a = padOff + antiOff, t = padOff + thermOff;
      const aType = i32(data, a), fig = aType === kFigOblong12 ? kFigOblong2 : aType;
      const aw = i32(data, a + 8), ah = i32(data, a + 12);
      if ([2, 5, 6, 11].includes(fig) && i32(data, a + 4) === 0 && aw > 0 && ah > 0) {
        layer.antipad = { fig, w: units.rawToMm(aw), h: units.rawToMm(ah),
          x: units.rawToMm(i32(data, a + 20)), y: units.rawToMm(i32(data, a + 24)) };
      }
      if (thermals && i32(data, t) === 23 && i32(data, t + 4) === 0 && i32(data, t + 8) > 0 && i32(data, t + 12) > 0) {
        const key = u32(data, t + 32);
        // 普通槽与本层热槽各有独立名称引用。只有同一键可将正片圆盘绑定到定义符号。
        const name = u32(data,t+28);
        const shared = fixed && name && slot.figType===2 && name===u32(data,padOff+layerOff+28)
          ? flash?.names.get(name) : undefined;
        const rings = shared || !flash?.positiveOnly ? thermals(key,name) : undefined;
        if (rings) {
          // FDEF、子形和整圈段链均经验证后才能发布正片引用。
          if (shared) layer.regularFlashName = shared;
          layer.thermal = { key, rings, x: units.rawToMm(i32(data, t + 20)), y: units.rawToMm(i32(data, t + 24)) };
          layer.thermalSizeXMm = units.rawToMm(i32(data, t + 8));
          layer.thermalSizeYMm = units.rawToMm(i32(data, t + 12));
        }
      }
    }
    // AntiPad：尺寸 ≥ regular 才认（同 16.x clearProbe 口径）。
    const anti = readSubSlot17(data, padOff, antiOff, units);
    if (
      anti &&
      Math.max(anti.wMm, anti.hMm) >= Math.max(layer.sizeXMm, layer.sizeYMm) - 1e-6
    ) {
      layer.clearSizeXMm = anti.wMm;
      layer.clearSizeYMm = anti.hMm;
    }
    // THERMAL：OD 尺寸（type 23/2 均按 (type,0,w,h) 编码）。
    const therm = readSubSlot17(data, padOff, thermOff, units);
    if (
      therm && !layer.thermal &&
      therm.wMm > 0.01 && therm.wMm < 5 &&
      therm.hMm > 0.01 && therm.hMm < 5
    ) {
      layer.thermalSizeXMm = therm.wMm;
      layer.thermalSizeYMm = therm.hMm;
    }
    layers.push(layer);
    if (!outW) {
      outW = slot.w;
      outH = slot.h;
      outFig = layer.figType;
    }
  }
  // Fixed tech slots 14–17: SolderTop/Bottom, PasteTop/Bottom (AllegroPadGeom.cpp).
  const techBase = (magic & kMagicMask) >= kPadLayout15 ? kTechBaseNew : kTechBaseOld;
  for (let role = 0; role < 4; role++) {
    // Tech openings may be as small as ~0.025 mm; copper still uses 0.05 mm.
    const offset = techBase + (14 + role) * kTechStride;
    const slot = readSlot(data, padOff, offset, units, 0.001);
    if (!slot) continue;
    const techLayer: AllegroPadLayer = {
      layerIndex: -role - 1,
      sizeXMm: units.rawToMm(slot.w),
      sizeYMm: units.rawToMm(slot.h),
      figType: slot.figType === kFigOblong12 ? kFigOblong2 : slot.figType,
      sourceFigType: slot.figType,
      offsetXMm: units.rawToMm(slot.offsetX),
      offsetYMm: units.rawToMm(slot.offsetY),
      outline: slot.figKey ? [...(figures.get(slot.figKey) ?? [])] : [],
    };
    applyCorners(techLayer,slot,data,padOff+offset,units);
    normalizeDonutLayer(data, padOff + offset, units, techLayer);
    layers.push(techLayer);
  }
  const hasCopper = layers.some((layer) => layer.layerIndex >= 0);
  if (!hasCopper && drillMm <= 0 && layers.length === 0) return null;
  return {
    xMm: units.rawToMm(outW),
    yMm: units.rawToMm(outH),
    drillMm,
    figType: outFig,
    hasCopper,
    layers,
  };
}

export function indexPadstackOffsets(data: Buffer): Map<number, number> {
  const map = new Map<number, number>();
  for (let i = 0; i + 40 <= data.length; i++) {
    if (data[i] !== 0x1c || data[i + 1] !== 0 || data[i + 2]! > 0x20) continue;
    const key = u32(data, i + 4);
    if (key !== 0 && key <= 0xffffffff && !map.has(key)) map.set(key, i);
  }
  return map;
}

/** 17.2 底面背钻由实例栈的起止层和本板 NCBACKDRILL 成员共同确认。
 * 第九号技术槽给出背钻开窗。仅接受同心的圆槽，普通栈或其他层跨沿用原槽。
 */
export function bottomDrillMask172(data:Buffer, board:AllegroBoard, ref:number, pad:number, owner:number):number {
  if (board.magic!==0x140400 || ref<0 || ref+28>data.length || pad<0 || !owner ||
      u32(data,ref)!==0x2f || u32(data,ref+12)!==owner || u32(data,ref+16)!==board.copperCount ||
      u32(data,ref+20)!==0 || u32(data,pad)!==0x1c || u32(data,pad+4)!==u32(data,ref+8)) return 0;
  const span = u32(data,ref+24)/256;
  if (!Number.isInteger(span) || span<1 || span>=board.copperCount ||
      !board.manufacturingSubNames?.includes(`NCBACKDRILL-${board.copperCount}-${board.copperCount+1-span}`)) return 0;
  const at=pad+kTechBaseOld+9*kTechStride;
  if (at+kTechStride>data.length || u32(data,at)!==2 || i32(data,at+8)<=0 ||
      i32(data,at+8)!==i32(data,at+12) || data.subarray(at+16,at+kTechStride).some(Boolean)) return 0;
  return board.units.rawToMm(i32(data,at+8));
}

/** 只改实例副本。背钻引脚保留另一面的普通开窗，过孔的开窗仍受制片成员限制。 */
export function drillMaskLayers172(layers:AllegroPadLayer[], diameter:number, pinBottom?:boolean):AllegroPadLayer[] {
  if (!(diameter>0) || layers.some(g=>g.layerIndex===-1)) return layers;
  const stock=layers.filter(g=>g.layerIndex===-2);
  if (stock.length!==1 || stock[0]!.figType!==2 || stock[0]!.offsetXMm || stock[0]!.offsetYMm) return layers;
  const source=stock[0]!;
  const mask={...source,layerIndex:pinBottom ? -1 : -2,sizeXMm:diameter,sizeYMm:diameter};
  // 孔栈保留局部坐标，底面通孔引脚稍后仍由放置变换进行一次换面。
  const out=layers.filter(g=>g.layerIndex!==-2);
  if (pinBottom!==undefined) out.push({...source,layerIndex:pinBottom ? -2 : -1});
  out.push(mask);
  return out;
}

/** 0x2f 把实例键回指到过孔，并把 +8 指向真正的 0x1c 焊盘栈。 */
export function indexPadstackRefs(data: Buffer): Map<number, number> {
  const map = new Map<number, number>();
  for (let i = 0; i + 16 <= data.length; i += 4) {
    if (data[i] !== 0x2f || data[i + 1] !== 0) continue;
    const key = u32(data, i + 4);
    if (key !== 0 && key <= 0xffffffff) map.set(key, map.has(key) ? -1 : i);
  }
  return map;
}

export function resolvePadstackOffset(
  data: Buffer,
  padKey: number,
  ownerKey: number,
  pads: ReadonlyMap<number, number>,
  refs: ReadonlyMap<number, number>,
): number | undefined {
  const direct = pads.get(padKey);
  if (direct !== undefined) return direct;
  const at = refs.get(padKey);
  if (at === undefined || at < 0 || at + 16 > data.length) return undefined;
  if (u32(data, at + 12) !== ownerKey) return undefined;
  return pads.get(u32(data, at + 8));
}
