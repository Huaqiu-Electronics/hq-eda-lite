/** Allegro byte-scan constants (ScanLimits.h). */

export const kTypeBranch = 0x04;
export const kTypeTrack = 0x05;
export const kTypeArc = 0x01;
export const kTypeSegH = 0x15;
export const kTypeSegD = 0x16;
export const kTypeSegV = 0x17;
export const kTypeShape = 0x28;
export const kTypeVia = 0x33;
export const kTypeVoid = 0x34;
export const kClassBoard = 0x01;
export const kClassEtch = 0x06;
export const kClassBoundary = 0x15;
export const kClassVia = 0x12;
export const kSubOutline = 0xea;
export const kSubDesignOut = 0xfd;
export const kVoidSize = 44;
export const kVoidParentOff = 12;
export const kVoidFirstOff = 20;
export const kVoidFirstAlt = 24;
export const kSpanMin = 100000;
export const kTrackSize = 68;
export const kSegSize = 44;
export const kArcSize = 80;
export const kShapeSize = 76;
export const kViaSize = 80;
export const kShapeParentOff = 12;
export const kShapeFirstOff17 = 40;
export const kShapeFirstOff16 = 32;
export const kTrackBranchOff = 12;
/** VIA/ETCH subclass 低 7 位为层/槽；bit7 为实例属性位（0x80|0x10=144 等仍是板级对象）。 */
export const kViaSubMax = 64;
/** 板级 VIA：清 bit7 后再与 kViaSubMax 比；金标 D03 实证 subclass 144/128/176 为真铜。 */
export function viaSubclassInRange(subclass: number): boolean {
  return (subclass & 0x7f) <= kViaSubMax;
}
/**
 * ETCH TRACK/LINE 层号：清 bit7 后作 conductor index；245/246 为既有底面特殊子类原样保留。
 * 返回 null 表示应丢弃（非铜层假阳性）。
 */
export function etchSubclassLayer(subclass: number): number | null {
  if (subclass === 245 || subclass === 246) return subclass;
  const layer = subclass & 0x7f;
  return layer <= kViaSubMax ? layer : null;
}
export const kKeyMax = 0xffffffff;
export const kWidthMin = 20;
export const kWidthMax = 80000;
/**
 * ETCH 线宽只认内部单位上下限 kWidthMin/kWidthMax。
 * 旧毫米上限 2.0 会丢掉 16_CREATABLE-D3 上 TRACK 链已证明的 2.5mm 段（raw=25000）。
 * 假阳性超粗段由 parent∈ETCH TRACK、软盒、H/V 端点一致性与 kWidthMax 剔除。
 */
export const kEtchWidthMaxMm = Number.POSITIVE_INFINITY;
export const kRingCloseMm = 0.05;
export const kXMinDef = -600000;
export const kXMaxDef = 900000;
export const kYMinDef = -200000;
export const kYMaxDef = 1600000;