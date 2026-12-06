/** 17.x padstack geometry (AllegroPadGeom.cpp, kCuBaseOld=0x3fc, stride 0x90). */

import { i32, u32 } from "./buf.js";
import type { AllegroPadGeom, AllegroPadLayer, AllegroPt } from "./types.js";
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
const kFigOblong2 = 11;
const kFigShape = 22;
const kMagicMask = 0xffffff00;
const kPadLayout15 = 0x00150000;

function isCopperFig(type: number): boolean {
  return (
    type === kFigCircle ||
    type === kFigRoundSq ||
    type === kFigSquare ||
    type === kFigOblong ||
    type === kFigOblong2 ||
    type === kFigShape
  );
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
): { w: number; h: number; figType: number; figKey: number } | null {
  const base = padOff + slot;
  if (base < 0 || base + 16 > data.length) return null;
  const type = i32(data, base);
  if (!isCopperFig(type)) return null;
  const a = i32(data, base + 4);
  const b = i32(data, base + 8);
  const c = i32(data, base + 12);
  let width = 0;
  let height = 0;
  if (a === 0 && dbuOk(b, units, minMm) && dbuOk(c, units, minMm)) {
    width = b;
    height = c;
  } else if (dbuOk(a, units, minMm) && dbuOk(b, units, minMm) && (c === 0 || !dbuOk(c, units, minMm))) {
    width = a;
    height = b;
  } else {
    return null;
  }
  const figKey = type === kFigShape ? u32(data, base + 32) : 0;
  return {
    w: Math.abs(width),
    h: Math.abs(height),
    figType: type,
    figKey,
  };
}

export function copperBaseForMagic(magic: number): number {
  return (magic & kMagicMask) >= kPadLayout15 ? 0x41c : kCuBase;
}

export function readPadGeom17(
  data: Buffer,
  padOff: number,
  units: AllegroUnits,
  copperCount: number,
  figures: Map<number, AllegroPt[]>,
): AllegroPadGeom | null {
  if (padOff < 0 || padOff + 40 > data.length) return null;
  const magic = u32(data, 0) & kMagicMask;
  const copperBase = copperBaseForMagic(magic);
  let drillMm = 0;
  const rawDrill = i32(data, padOff + kOffDrill);
  if (dbuOk(rawDrill, units)) drillMm = units.rawToMm(Math.abs(rawDrill));

  const layers: AllegroPadLayer[] = [];
  let outW = 0;
  let outH = 0;
  let outFig = 0;
  const layerTotal = Math.max(1, copperCount);
  for (let layerIndex = 0; layerIndex < layerTotal; layerIndex++) {
    const slot = readSlot(data, padOff, copperBase + layerIndex * kCuStride, units);
    if (!slot) continue;
    const layer: AllegroPadLayer = {
      layerIndex,
      sizeXMm: units.rawToMm(slot.w),
      sizeYMm: units.rawToMm(slot.h),
      figType: slot.figType,
      outline: slot.figKey ? [...(figures.get(slot.figKey) ?? [])] : [],
    };
    // type=6 is FIG_RECTANGLE (AllegroPadShape); type=11 stays oblong.
    if (slot.figType === 3) {
      layer.figType = Math.abs(layer.sizeXMm - layer.sizeYMm) < 1e-4 ? 2 : 5;
    }
    layers.push(layer);
    if (!outW) {
      outW = slot.w;
      outH = slot.h;
      outFig = slot.figType;
    }
  }
  // Fixed tech slots 14–17: SolderTop/Bottom, PasteTop/Bottom (AllegroPadGeom.cpp).
  const techBase = (magic & kMagicMask) >= kPadLayout15 ? kTechBaseNew : kTechBaseOld;
  for (let role = 0; role < 4; role++) {
    // Tech openings may be as small as ~0.025 mm; copper still uses 0.05 mm.
    const slot = readSlot(data, padOff, techBase + (14 + role) * kTechStride, units, 0.001);
    if (!slot) continue;
    layers.push({
      layerIndex: -role - 1,
      sizeXMm: units.rawToMm(slot.w),
      sizeYMm: units.rawToMm(slot.h),
      figType: slot.figType,
      outline: slot.figKey ? [...(figures.get(slot.figKey) ?? [])] : [],
    });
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