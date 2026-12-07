/** Altium layer enum → V5 LayerType (mirrors AltiumPrimScan.cpp / LayerConfiguration.h). */

import { LayerType, MAXIMUM_SUB_LAYERS, mmToStore } from "../kicad/layers.js";

export { LayerType, MAXIMUM_SUB_LAYERS, mmToStore };

const TopLayerType = {
  Conductor: 0,
  Mask: 1,
  User: 7,
  Manufacturing: 6,
} as const;

const eSilkscreenTop = LayerType.SilkTop;
const eSilkscreenBottom = LayerType.SilkBottom;
const ePasteTop = LayerType.PastemaskTop;
const ePasteBottom = LayerType.PastemaskBottom;
const eSolderTop = LayerType.SoldermaskTop;
const eSolderBottom = LayerType.SoldermaskBottom;
const eUser1 = TopLayerType.User * MAXIMUM_SUB_LAYERS;
const eUser10 = eUser1 + 9;
const eNCDrillFigure =
  TopLayerType.Manufacturing * MAXIMUM_SUB_LAYERS + 4;

export function altiumCopperIndex(
  altiumLayer: number,
  copperCount: number,
): number {
  const copper = Math.max(2, copperCount);
  if (altiumLayer === 1) return 0;
  if (altiumLayer === 32) return copper - 1;
  if (altiumLayer >= 2 && altiumLayer <= 31) {
    const idx = altiumLayer - 1;
    if (idx >= 0 && idx < copper) return idx;
  }
  return -1;
}

export function isAltiumCopperLayer(altiumLayer: number): boolean {
  return altiumCopperIndex(altiumLayer, 32) >= 0;
}

/** Map Altium internal layer id to hqpcbx layer_id. */
export function mapAltiumLayerId(
  altiumLayer: number,
  copperCount: number,
): number | null {
  const copper = Math.max(2, copperCount);
  const topCu = LayerType.Conductor1;
  const botCu = topCu + copper - 1;
  if (altiumLayer === 1) return topCu;
  if (altiumLayer === 32) return botCu;
  if (altiumLayer >= 2 && altiumLayer <= 31) {
    const idx = altiumLayer - 1;
    if (idx >= 0 && idx < copper) return topCu + idx;
  }
  if (altiumLayer === 33) return eSilkscreenTop;
  if (altiumLayer === 34) return eSilkscreenBottom;
  if (altiumLayer === 35) return ePasteTop;
  if (altiumLayer === 36) return ePasteBottom;
  if (altiumLayer === 37) return eSolderTop;
  if (altiumLayer === 38) return eSolderBottom;
  if (altiumLayer >= 39 && altiumLayer <= 54) {
    return Math.min(eUser1 + (altiumLayer - 39), eUser10);
  }
  if (altiumLayer === 55 || altiumLayer === 73) return eNCDrillFigure;
  if (altiumLayer === 56) return LayerType.Keepout1;
  if (altiumLayer >= 57 && altiumLayer <= 72) {
    return Math.min(eUser1 + (altiumLayer - 57), eUser10);
  }
  if (altiumLayer === 74) return LayerType.Outline;
  return null;
}

/** 0-based conductor index → LayerType conductor id (V5 copperLayerId). */
export function copperLayerId(layerIndex: number, copperCount: number): number {
  const copper = Math.max(2, copperCount);
  const first = LayerType.Conductor1;
  const last = first + copper - 1;
  if (layerIndex <= 0) return first;
  if (layerIndex >= copper - 1) return last;
  return first + layerIndex;
}

export function altiumLayerFromName(layerName: string): number {
  const n = layerName.trim().toUpperCase();
  if (!n) return 0;
  if (n === "TOP" || n === "TOP LAYER") return 1;
  if (n === "BOTTOM" || n === "BOTTOM LAYER") return 32;
  if (
    n === "TOPOVERLAY" ||
    n === "TOP OVERLAY" ||
    n === "TOPSILK" ||
    n.includes("TOP SILK")
  )
    return 33;
  if (
    n === "BOTTOMOVERLAY" ||
    n === "BOTTOM OVERLAY" ||
    n === "BOTTOMSILK" ||
    n.includes("BOTTOM SILK")
  )
    return 34;
  if (
    n === "TOPSOLDER" ||
    n === "TOP SOLDER" ||
    n.includes("TOP SOLDER MASK") ||
    n === "TOPSOLDERMASK"
  )
    return 37;
  if (
    n === "BOTTOMSOLDER" ||
    n === "BOTTOM SOLDER" ||
    n.includes("BOTTOM SOLDER MASK") ||
    n === "BOTTOMSOLDERMASK"
  )
    return 38;
  if (n === "TOPPASTE" || n === "TOP PASTE" || n.includes("TOP PASTE")) return 35;
  if (n === "BOTTOMPASTE" || n === "BOTTOM PASTE" || n.includes("BOTTOM PASTE"))
    return 36;
  if (n === "KEEPOUT" || n === "KEEP-OUT" || n === "KEEP OUT LAYER") return 56;
  if (n === "MULTILAYER" || n === "MULTI LAYER" || n === "MULTI-LAYER") return 74;
  const mech = /^MECHANICAL\s*(\d+)$/.exec(n);
  if (mech) {
    const idx = Number.parseInt(mech[1]!, 10);
    if (idx >= 1 && idx <= 16) return 56 + idx;
  }
  const unk = /^UNKNOWN\s*(\d+)$/.exec(n);
  if (unk) {
    const idx = Number.parseInt(unk[1]!, 10);
    if (idx > 0 && idx < 256) return idx;
  }
  const mid = /^(?:MID(?:DLE)?(?:\s*-?\s*LAYER)?|SIGNAL)\s*(\d+)$/.exec(n);
  if (mid) {
    const idx = Number.parseInt(mid[1]!, 10);
    if (idx >= 1 && idx <= 30) return 1 + idx;
  }
  return 0;
}

/** `.Layer_Name` 在 Gerber 里展开成的 Altium 层名（不是 V5 的 Conductor1）。 */
export function altiumPlotLayerName(altiumLayer: number, copperCount: number): string {
  const copper = Math.max(2, copperCount);
  if (altiumLayer === 1) return "Top Layer";
  if (altiumLayer === 32) return "Bottom Layer";
  if (altiumLayer >= 2 && altiumLayer <= 31) {
    const idx = altiumLayer - 1;
    if (idx > 0 && idx < copper - 1) return `Mid Layer ${idx}`;
  }
  if (altiumLayer === 33) return "Top Overlay";
  if (altiumLayer === 34) return "Bottom Overlay";
  if (altiumLayer === 35) return "Top Paste";
  if (altiumLayer === 36) return "Bottom Paste";
  if (altiumLayer === 37) return "Top Solder";
  if (altiumLayer === 38) return "Bottom Solder";
  if (altiumLayer === 55 || altiumLayer === 73) return "Drill Drawing";
  if (altiumLayer === 56) return "Keep-Out Layer";
  if (altiumLayer >= 57 && altiumLayer <= 72) return `Mechanical ${altiumLayer - 56}`;
  return "";
}