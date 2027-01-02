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

/** LAYER* NEXT 链上的导体槽（含 altiumIndex=逻辑层号）。 */
export type AltiumCuSlot = { altiumIndex: number; isPlane?: boolean };

/**
 * Internal Plane（叠构 isPlane 或经典槽 39–54）。
 * 成面 Polygon/多岛仍屏蔽；显式 Region/Fill/文字开窗走 area_figure NonConductor。
 */
export function isAltiumPlaneStackLayer(
  altiumLayer: number,
  stackCopper?: readonly AltiumCuSlot[] | null,
): boolean {
  if (stackCopper && stackCopper.length > 0) {
    const hit = stackCopper.find((c) => c.altiumIndex === altiumLayer);
    if (hit) return !!hit.isPlane;
  }
  return altiumLayer >= 39 && altiumLayer <= 54;
}

/**
 * Altium 逻辑层号 → 物理叠层导体下标。
 * 有 stackCopper 时按 LAYER* NEXT / V9 解析顺序查找（AD048 等 Mid 重排：
 * 逻辑 MID6=layer7 在物理第 6 层，而非公式 idx=layer-1）。
 * 无层叠时回退经典公式 Top=0 / MidN=N / Bottom=last。
 */
export function altiumCopperIndex(
  altiumLayer: number,
  copperCount: number,
  stackCopper?: readonly AltiumCuSlot[] | null,
): number {
  if (stackCopper && stackCopper.length >= 2) {
    for (let i = 0; i < stackCopper.length; i++) {
      if (stackCopper[i]!.altiumIndex === altiumLayer) return i;
    }
    return -1;
  }
  const copper = Math.max(2, copperCount);
  if (altiumLayer === 1) return 0;
  if (altiumLayer === 32) return copper - 1;
  if (altiumLayer >= 2 && altiumLayer <= 31) {
    const idx = altiumLayer - 1;
    if (idx >= 0 && idx < copper) return idx;
  }
  return -1;
}

/**
 * 是否 Altium 导体层（信号 + Internal Plane 39–54）。
 * Plane 上显式 Region/Fill 开窗由 `isAltiumPlaneStackLayer` + area_figure 另写；
 * 成面 Polygon 仍不进 pour。
 */
export function isAltiumCopperLayer(
  altiumLayer: number,
  stackCopper?: readonly AltiumCuSlot[] | null,
): boolean {
  // 有完整 NEXT 链时只接受实际启用的物理层，包括负片层。
  if (stackCopper && stackCopper.length >= 2) return stackCopper.some(cu => cu.altiumIndex === altiumLayer);
  if (altiumCopperIndex(altiumLayer, 32, stackCopper) >= 0) return true;
  if (altiumLayer >= 39 && altiumLayer <= 54) return true;
  return false;
}

/**
 * 焊盘是否参与 Gerber 铜/阻焊/锡膏：仅 Top / Mid / Bottom / MultiLayer。
 * Mechanical / Overlay / Paste / Mask 等层上的 Pad（如 AD008 Mech14 装配点）
 * 若当 SMD 写出，会在底铜/底阻焊/底锡膏多出整片 Ø1 开窗（B Paste ~75、B Mask 部分）。
 * Paste 层 Pad（35/36）走 `isAltiumPastePadLayer`，只写锡膏、不写铜。
 * Overlay 层 Pad（33/34）走 `isAltiumSilkPadLayer`，只写丝印、不写铜。
 */
export function isAltiumSignalPadLayer(
  altiumLayer: number,
  copperCount: number,
  stackCopper?: readonly AltiumCuSlot[] | null,
): boolean {
  if (altiumLayer === 74) return true; // MultiLayer
  return altiumCopperIndex(altiumLayer, copperCount, stackCopper) >= 0;
}

/** Altium Top Paste(35) / Bottom Paste(36) 专用焊盘（通孔旁手工锡膏窗等）。 */
export function isAltiumPastePadLayer(altiumLayer: number): boolean {
  return altiumLayer === 35 || altiumLayer === 36;
}

/** Altium Top/Bottom Overlay(33/34) 专用焊盘（丝印闪光条，AD100 金标 ~227 D03）。 */
export function isAltiumSilkPadLayer(altiumLayer: number): boolean {
  return altiumLayer === 33 || altiumLayer === 34;
}

/** Map Altium internal layer id to hqpcbx layer_id. */
export function mapAltiumLayerId(
  altiumLayer: number,
  copperCount: number,
  stackCopper?: readonly AltiumCuSlot[] | null,
): number | null {
  const topCu = LayerType.Conductor1;
  const cu = altiumCopperIndex(altiumLayer, copperCount, stackCopper);
  if (cu >= 0) return topCu + cu;
  if (altiumLayer === 33) return eSilkscreenTop;
  if (altiumLayer === 34) return eSilkscreenBottom;
  if (altiumLayer === 35) return ePasteTop;
  if (altiumLayer === 36) return ePasteBottom;
  if (altiumLayer === 37) return eSolderTop;
  if (altiumLayer === 38) return eSolderBottom;
  // 未入叠构的 Internal Plane 槽（39–54）仍落到 User，避免丢几何；
  // 已在 LAYER*NEXT 纳入 stack.copper 时上方 altiumCopperIndex 已命中导体。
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

/**
 * Keepout 图元层映射（对齐 V5 `mapKeepoutLayer`）。
 * 带禁布标志的铜、丝印、钢网、阻焊图元只写约束层，不能再按原层出片。
 * 金标 Board_Profile 不含 keepout 实心；74→Outline 曾把 keepout 填进 Edge G36
 *（AD024×29 / AD028×20 / AD013×9）。
 */
export function mapKeepoutLayer(
  altiumLayer: number,
  copperCount: number,
  stackCopper?: readonly AltiumCuSlot[] | null,
): number {
  if (isAltiumCopperLayer(altiumLayer, stackCopper) || (altiumLayer >= 33 && altiumLayer <= 38) ||
      altiumLayer === 56 || altiumLayer === 74) {
    return LayerType.Keepout1;
  }
  const mapped = mapAltiumLayerId(altiumLayer, copperCount, stackCopper);
  if (mapped == null || mapped === LayerType.Outline) return LayerType.Keepout1;
  return mapped;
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
  if (
    n === "DRILLDRAWING" ||
    n === "DRILL DRAWING" ||
    n === "DRILLGUIDE" ||
    n === "DRILL GUIDE"
  )
    return 73;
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
  // Internal Plane N（39–54）：分割平面的 Polygon/Fill 原语挂在这类层名下
  //（AD057 LAYER=PLANE2 / Internal Plane 2）。正式层名，非启发。
  const plane = /^(?:INTERNAL\s*PLANE|PLANE)\s*(\d+)$/.exec(n);
  if (plane) {
    const idx = Number.parseInt(plane[1]!, 10);
    if (idx >= 1 && idx <= 16) return 38 + idx;
  }
  return 0;
}

/**
 * `.Layer_Name` 金标用 Board `LAYER{n}NAME`（AD051 MID1=`Signal Layer 1`），
 * 缺省才回退 `Mid Layer n` / `Top Layer`。
 */
export function altiumLayerDisplayName(
  altiumLayer: number,
  boardProps: { get(key: string): string | undefined },
  copperCount: number,
): string {
  const raw = (
    boardProps.get(`LAYER${altiumLayer}NAME`) ??
    boardProps.get(`layer${altiumLayer}name`) ??
    ""
  ).trim();
  if (raw) return raw;
  return altiumPlotLayerName(altiumLayer, copperCount);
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