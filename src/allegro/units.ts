/** Allegro BoardUnits / UnitsDivisor (AllegroUnits.cpp). */

import { i32, u32 } from "./buf.js";

export const kAlgUnitMils = 0x01;
export const kAlgUnitInch = 0x02;
export const kAlgUnitMm = 0x03;
export const kAlgUnitCm = 0x04;
export const kAlgUnitUm = 0x05;

const kUnitsOff = 0x180;
const kDivOff = 0x26c;
const kUnitsOff15 = 0x1ac;
const kDivOff15 = 0x28c;
const kMagicMask = 0xffffff00;
const kMagicV15Head = 0x00150000;

function unitsKnown(units: number): boolean {
  return (
    units === kAlgUnitMils ||
    units === kAlgUnitInch ||
    units === kAlgUnitMm ||
    units === kAlgUnitCm ||
    units === kAlgUnitUm
  );
}

function slotsForMagic(magic: number): { unitsOff: number; divOff: number } {
  const masked = magic & kMagicMask;
  if (masked === kMagicV15Head) return { unitsOff: 0x18c, divOff: 0x26c };
  if (masked >= kMagicV15Head) return { unitsOff: kUnitsOff15, divOff: kDivOff15 };
  return { unitsOff: kUnitsOff, divOff: kDivOff };
}

export class AllegroUnits {
  boardUnits = kAlgUnitMils;
  unitsDiv = 100;

  constructor(units = kAlgUnitMils, div = 100) {
    this.boardUnits = units;
    this.unitsDiv = div === 0 ? 100 : div;
  }

  loadHdr(data: Buffer, notes?: string[]): boolean {
    this.boardUnits = kAlgUnitMils;
    this.unitsDiv = 100;
    let { unitsOff, divOff } =
      data.length >= 4 ? slotsForMagic(u32(data, 0)) : { unitsOff: kUnitsOff, divOff: kDivOff };
    if (data.length > unitsOff) this.boardUnits = data[unitsOff]!;
    if (!unitsKnown(this.boardUnits)) {
      const altUnits = unitsOff === kUnitsOff ? kUnitsOff15 : kUnitsOff;
      const altDiv = divOff === kDivOff ? kDivOff15 : kDivOff;
      if (data.length > altUnits) {
        const alt = data[altUnits]!;
        if (unitsKnown(alt)) {
          this.boardUnits = alt;
          unitsOff = altUnits;
          divOff = altDiv;
        }
      }
    }
    if (data.length >= divOff + 4) {
      const div = u32(data, divOff);
      if (div !== 0) this.unitsDiv = div;
    }
    if (!unitsKnown(this.boardUnits)) {
      notes?.push(
        `BoardUnits@0x${unitsOff.toString(16)}=${this.boardUnits}（未知，按 mils 降级）`,
      );
      this.boardUnits = kAlgUnitMils;
    } else if (notes && this.boardUnits !== kAlgUnitMils) {
      notes.push(
        `BoardUnits=${this.boardUnits} unitsDiv=${this.unitsDiv}（按 ${this.unitName()} 换算，槽 0x${unitsOff.toString(16)}/0x${divOff.toString(16)}）`,
      );
    }
    return true;
  }

  divOrDef(): number {
    return this.unitsDiv === 0 ? 100 : this.unitsDiv;
  }

  unitToMm(): number {
    switch (this.boardUnits) {
      case kAlgUnitInch:
        return 25.4;
      case kAlgUnitMm:
        return 1;
      case kAlgUnitCm:
        return 10;
      case kAlgUnitUm:
        return 0.001;
      default:
        return 0.0254;
    }
  }

  unitName(): string {
    switch (this.boardUnits) {
      case kAlgUnitMils:
        return "mils";
      case kAlgUnitInch:
        return "inches";
      case kAlgUnitMm:
        return "mm";
      case kAlgUnitCm:
        return "cm";
      case kAlgUnitUm:
        return "um";
      default:
        return `units=${this.boardUnits}`;
    }
  }

  rawToMm(raw: number): number {
    return raw * this.unitToMm() / this.divOrDef();
  }

  mmToRaw(mm: number): number {
    const scale = this.unitToMm();
    if (scale <= 0) return 0;
    return Math.round(mm * this.divOrDef() / scale);
  }

  /** Near-axis 90° bends use chord span; otherwise |file radius|. */
  arcRadiusMm(sx: number, sy: number, ex: number, ey: number, radiusMmF: number): number {
    const fileR = Math.abs(radiusMmF);
    const dxMm = Math.abs(this.rawToMm(ex - sx));
    const dyMm = Math.abs(this.rawToMm(ey - sy));
    if (dxMm > 0.05 && dyMm > 0.05) {
      const span = Math.max(dxMm, dyMm);
      if (Math.abs(dxMm - dyMm) <= 0.02 * span + 1e-9) return 0.5 * (dxMm + dyMm);
    }
    return fileR;
  }

  arcPreferCw(radiusMmF: number, flagByte: number): boolean {
    const fromSign = radiusMmF < 0;
    const fromFlag = (flagByte & 0x40) !== 0;
    return fromSign !== fromFlag;
  }

  rawI32ToMm(data: Buffer, at: number): number {
    return this.rawToMm(i32(data, at));
  }
}
