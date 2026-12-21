import type { AltiumComp, AltiumPad } from "../types.js";

/**
 * Pads6 hole_offset 在焊盘局部坐标。
 * SMD 无钻：偏移并入闪点（AD001 U5/SW3）。
 * PTH：孔心留在 LOCATION，铜/阻焊偏移写在 pad_geometry.offset_*（AD058）。
 */
export function padFlashXy(pad: AltiumPad): { x: number; y: number } {
  let x = pad.xMm;
  let y = pad.yMm;
  if (pad.thruHole && pad.drillMm > 1e-9) return { x, y };
  const ox = pad.holeOffsetXMm || 0;
  const oy = pad.holeOffsetYMm || 0;
  if (Math.abs(ox) < 1e-12 && Math.abs(oy) < 1e-12) return { x, y };
  const rad = (pad.angleDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return { x: x + ox * c - oy * s, y: y + ox * s + oy * c };
}

export function padToLocal(
  pad: AltiumPad,
  host: AltiumComp | null,
): { x: number; y: number; rot: number } {
  const flash = padFlashXy(pad);
  // 无孔圆角矩形关于中心旋转 180° 后几何不变；保留源角度供孔偏移定位。
  const symmetricRot = pad.cornerRMm > 1e-9 && !pad.thruHole
    ? ((pad.angleDeg % 180) + 180) % 180
    : pad.angleDeg;
  if (!host) {
    return { x: flash.x, y: flash.y, rot: symmetricRot };
  }
  const dx = flash.x - host.xMm;
  const dy = flash.y - host.yMm;
  const rad = (-host.angleDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const delta = symmetricRot - host.angleDeg;
  return {
    x: dx * c - dy * s,
    y: dx * s + dy * c,
    // 与 V5 pinAngle 一致：底面器件局部角取反，worldPinAngle 再按 is_mirrored 还原板角。
    rot: host.onBottom ? -delta : delta,
  };
}

