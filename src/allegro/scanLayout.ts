/** Board box and layout offsets (ScanLayout.cpp). */

import { i32 } from "./buf.js";
import type { AllegroBoard, AllegroComp } from "./types.js";
import type { AllegroUnits } from "./units.js";
import { kXMaxDef, kXMinDef, kYMaxDef, kYMinDef } from "./scanLimits.js";

export type BoardBox = {
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
  coreXMin: number;
  coreXMax: number;
  coreYMin: number;
  coreYMax: number;
  fromPlace: boolean;
};

export type SegLayout = { widthOff: number; xyOff: number };
export type ViaLayout = { xOff: number; yOff: number; padOff: number };
export type ArcLayout = {
  x1Off: number;
  y1Off: number;
  x2Off: number;
  y2Off: number;
  legacyOff: number;
};

export function makeSegLayout(segLayout16: boolean): SegLayout {
  if (segLayout16) return { widthOff: 16, xyOff: 20 };
  return { widthOff: 20, xyOff: 24 };
}

export function makeViaLayout(segLayout16: boolean): ViaLayout {
  if (segLayout16) return { xOff: 24, yOff: 28, padOff: 36 };
  return { xOff: 32, yOff: 36, padOff: 44 };
}

export function makeArcLayout(segLayout16: boolean): ArcLayout {
  if (segLayout16) return { x1Off: 24, y1Off: 28, x2Off: 32, y2Off: 36, legacyOff: 40 };
  return { x1Off: 28, y1Off: 32, x2Off: 36, y2Off: 40, legacyOff: 44 };
}

/** Single-sided percent grow. Core box is unchanged (ScanLayout::expandBox). */
export function expandBoxPct(box: BoardBox, pct: number): BoardBox {
  const ratio = pct < 0 ? 0 : pct;
  const spanX = Math.max(1, box.xMax - box.xMin);
  const spanY = Math.max(1, box.yMax - box.yMin);
  const padX = Math.trunc((spanX * ratio) / 100);
  const padY = Math.trunc((spanY * ratio) / 100);
  return {
    ...box,
    xMin: box.xMin - padX,
    xMax: box.xMax + padX,
    yMin: box.yMin - padY,
    yMax: box.yMax + padY,
  };
}

function scaledDefault(unitsDiv: number): BoardBox {
  const scale = Math.max(1, unitsDiv / 100);
  const xMin = Math.trunc(kXMinDef * scale);
  const xMax = Math.trunc(kXMaxDef * scale);
  const yMin = Math.trunc(kYMinDef * scale);
  const yMax = Math.trunc(kYMaxDef * scale);
  return {
    xMin,
    xMax,
    yMin,
    yMax,
    coreXMin: xMin,
    coreXMax: xMax,
    coreYMin: yMin,
    coreYMax: yMax,
    fromPlace: false,
  };
}

export function makeBoardBox(board: AllegroBoard): BoardBox {
  const box = scaledDefault(board.units.unitsDiv);
  if (!board.comps.length) return box;
  let minX = 0;
  let maxX = 0;
  let minY = 0;
  let maxY = 0;
  let any = false;
  for (const comp of board.comps) {
    if (!comp.refdes.trim()) continue;
    const x = board.units.mmToRaw(comp.xMm);
    const y = board.units.mmToRaw(comp.yMm);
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
  }
  if (!any) return scaledDefault(board.units.unitsDiv);
  const spanX = Math.max(1, maxX - minX);
  const spanY = Math.max(1, maxY - minY);
  const pad = Math.max(100000, Math.trunc(Math.max(spanX, spanY) / 4));
  box.coreXMin = minX;
  box.coreXMax = maxX;
  box.coreYMin = minY;
  box.coreYMax = maxY;
  box.xMin = minX - pad;
  box.xMax = maxX + pad;
  box.yMin = minY - pad;
  box.yMax = maxY + pad;
  box.fromPlace = true;
  return box;
}

export function expandBox(box: BoardBox, marginRaw: number): BoardBox {
  return {
    ...box,
    xMin: box.xMin - marginRaw,
    xMax: box.xMax + marginRaw,
    yMin: box.yMin - marginRaw,
    yMax: box.yMax + marginRaw,
  };
}

export function inBoard(x: number, y: number, box: BoardBox): boolean {
  return x >= box.xMin && x <= box.xMax && y >= box.yMin && y <= box.yMax;
}

export function compRaw(comp: AllegroComp, units: AllegroUnits): { x: number; y: number } {
  return { x: units.mmToRaw(comp.xMm), y: units.mmToRaw(comp.yMm) };
}

export function readI32At(data: Buffer, at: number): number {
  return i32(data, at);
}