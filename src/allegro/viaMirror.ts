/** Via instance byte3 bit 0x20: padstack copper span mirrored through the stack. */

import type { AllegroPadLayer, AllegroPt, AllegroVia } from "./types.js";

/** `0x33` byte3 bit `0x20`（样板 30 取值 `0x30`）。同栈 L2–L3 金标改闪对侧盲埋层。 */
export const kViaMirrorSpan = 0x20;

function mirrorPt(pt: AllegroPt): AllegroPt {
  return {
    ...pt,
    xMm: -pt.xMm,
    cxMm: -pt.cxMm,
    clockwise: pt.isArc ? !pt.clockwise : pt.clockwise,
  };
}

function mirrorLayerIndex(layerIndex: number, copperCount: number): number {
  if (layerIndex >= 0) return copperCount - 1 - layerIndex;
  if (layerIndex === -1) return -2;
  if (layerIndex === -2) return -1;
  if (layerIndex === -3) return -4;
  if (layerIndex === -4) return -3;
  return layerIndex;
}

function cloneLayer(layer: AllegroPadLayer): AllegroPadLayer {
  return {
    ...layer,
    outline: layer.outline.map((pt) => ({ ...pt })),
  };
}

/**
 * 过孔实例 byte3 bit 0x20 时，把 padstack 铜槽/工艺槽按层叠对侧重标。
 * 通孔跨度对调后仍是全栈；盲埋孔起止层换成对侧（30：L2–L3 → L10–L11）。
 */
export function mirrorViaSpan(via: AllegroVia, copperCount: number): void {
  if (copperCount < 2) return;
  via.layerGeometries = via.layerGeometries.map((layer) => {
    const next = cloneLayer(layer);
    next.layerIndex = mirrorLayerIndex(layer.layerIndex, copperCount);
    next.offsetXMm = -(layer.offsetXMm ?? 0);
    next.outline = layer.outline.map(mirrorPt);
    if (layer.holeOutline) next.holeOutline = layer.holeOutline.map(mirrorPt);
    // 局部槽随过孔翻面，不能改动其它实例共享的源符号。
    const t = layer.thermal;
    if (t) next.thermal = { ...t, x: -t.x, mirrored: !t.mirrored,
      rings: t.rings.map(r => r.map(mirrorPt)) };
    if (layer.antipad) next.antipad = { ...layer.antipad, x: -layer.antipad.x };
    return next;
  });
  let from = -1;
  let to = -1;
  for (const layer of via.layerGeometries) {
    if (layer.layerIndex < 0) continue;
    if (from < 0 || layer.layerIndex < from) from = layer.layerIndex;
    if (layer.layerIndex > to) to = layer.layerIndex;
  }
  via.layerFromIndex = from;
  via.layerToIndex = to;
}
