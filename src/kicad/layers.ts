/** Map KiCad layer names → LayerType ids (MAXIMUM_SUB_LAYERS = 1000). */

export const MAXIMUM_SUB_LAYERS = 1000;

export const LayerType = {
  Conductor1: 0,
  SoldermaskTop: 1000,
  SoldermaskBottom: 1001,
  PastemaskTop: 1002,
  PastemaskBottom: 1003,
  SilkTop: 1004,
  SilkBottom: 1005,
  ComponentAreaTop: 2000,
  ComponentAreaBottom: 2001,
  AssemblyTop: 2002,
  AssemblyBottom: 2003,
  /**
   * Allegro Artwork Placement films.
   * IDs must match Domain LayerType::ePlacement* (contiguous after eAssemblyBottom).
   */
  PlacementTop: 2004,
  PlacementBottom: 2005,
  PlacementAll: 2006,
  Outline: 3000,
  ThroughViaHole: 3001,
  BlindBuriedViaHole: 3002,
  /** V5 正式约束层：路由允许区，区别于器件允许区。 */
  RouteKeepin: 4000,
  FootprintKeepin: 4001,
  Keepout1: 5000,
  /** Manufacturing — mirrors Domain LayerType::eDimensionTop. */
  DimensionTop: 6000,
  DimensionBottom: 6001,
} as const;

/**
 * Expand KiCad zone layer aliases into concrete layer names.
 */
export function expandZoneLayers(
  layers: string[],
  copperCount: number,
): string[] {
  const copper = Math.max(2, copperCount | 0);
  const out: string[] = [];
  const pushUnique = (name: string) => {
    if (!out.some((e) => e.toLowerCase() === name.toLowerCase())) {
      out.push(name);
    }
  };
  const pushAllCu = () => {
    pushUnique("F.Cu");
    for (let i = 1; i <= copper - 2; i++) pushUnique(`In${i}.Cu`);
    pushUnique("B.Cu");
  };
  for (const raw of layers) {
    const name = raw.trim();
    if (!name) continue;
    const lower = name.toLowerCase();
    if (lower === "*.cu") {
      pushAllCu();
      continue;
    }
    // KiCad InternalCuMask 只覆盖叠层中的内层。两层板上该集合为空。
    if (lower === "*in.cu") {
      for (let i = 1; i < copper - 1; i++) pushUnique(`In${i}.Cu`);
      continue;
    }
    if (lower === "f&b.cu") {
      pushUnique("F.Cu");
      pushUnique("B.Cu");
      continue;
    }
    if (lower === "*.mask") {
      pushUnique("F.Mask");
      pushUnique("B.Mask");
      continue;
    }
    if (lower === "f&b.mask") {
      pushUnique("F.Mask");
      pushUnique("B.Mask");
      continue;
    }
    if (lower === "*.silks") {
      pushUnique("F.SilkS");
      pushUnique("B.SilkS");
      continue;
    }
    if (lower === "*.paste") {
      pushUnique("F.Paste");
      pushUnique("B.Paste");
      continue;
    }
    if (lower === "f&b.paste") {
      pushUnique("F.Paste");
      pushUnique("B.Paste");
      continue;
    }
    pushUnique(name);
  }
  return out;
}

export function mapKicadLayer(
  layer: string,
  copperCount: number,
  /** `(layers)` 物理序铜名；缺省时仅认 F.Cu / B.Cu / InN.Cu。 */
  copperNames?: readonly string[],
): number | undefined {
  if (copperCount < 2) return undefined;
  const name = layer.trim();
  const lower = name.toLowerCase();
  if (lower === "f.cu" || lower === "top") return LayerType.Conductor1;
  if (lower === "b.cu" || lower === "bottom")
    return LayerType.Conductor1 + copperCount - 1;
  // 完整序号才是标准内层。不能把 In1Aux.Cu 截成 In1.Cu，也不能映射到底层。
  if (/^in[0-9]+[.]cu$/.test(lower)) {
    const idx = Number(lower.slice(2, -3));
    if (idx >= 1 && idx < copperCount - 1) {
      return LayerType.Conductor1 + idx;
    }
  }
  // 叠构声明的铜名（Gnd2.Cu / Inner1.Cu / TOP.Cu…）→ 物理下标；禁止按名字猜电源/地。
  if (copperNames && copperNames.length >= 2) {
    const at = copperNames.findIndex((n) => n.trim().toLowerCase() === lower);
    if (at >= 0 && at < copperCount) {
      return LayerType.Conductor1 + at;
    }
  }
  if (lower === "edge.cuts") return LayerType.Outline;
  if (lower.includes("silk")) {
    return lower.startsWith("b.") ? LayerType.SilkBottom : LayerType.SilkTop;
  }
  if (lower.includes("fab")) {
    return lower.startsWith("b.")
      ? LayerType.AssemblyBottom
      : LayerType.AssemblyTop;
  }
  if (lower.includes("crtyd")) {
    return lower.startsWith("b.")
      ? LayerType.ComponentAreaBottom
      : LayerType.ComponentAreaTop;
  }
  if (
    lower.includes("user") ||
    lower.includes("dwgs") ||
    lower.includes("cmts") ||
    lower.includes("eco") ||
    lower === "margin"
  ) {
    return undefined;
  }
  if (lower.includes("mask")) {
    return lower.startsWith("b.")
      ? LayerType.SoldermaskBottom
      : LayerType.SoldermaskTop;
  }
  if (lower.includes("paste")) {
    return lower.startsWith("b.")
      ? LayerType.PastemaskBottom
      : LayerType.PastemaskTop;
  }
  return undefined;
}

/** Area/keepout mapper: unknown → Keepout1 (matches AreaWrite fallback). */
export function mapAreaLayer(
  layer: string,
  copperCount: number,
  copperNames?: readonly string[],
): number {
  const id = mapKicadLayer(layer, copperCount, copperNames);
  return id === undefined ? LayerType.Keepout1 : id;
}

export function dbu(mm: number): number {
  return Math.round(mm * 1e6);
}

/** Alias used by some writers. */
export const mmToStore = dbu;

/**
 * RoundRect 圆角 → DBU：先按 KiCad Gerber 6 位小数定影，再入库。
 * `rratio×min(size)` 常落在 `*.xxxxx5` nm 边界；直接 `Math.round` 会进成 0.250000，
 * 而 Pcbnew 写出 0.249999（047 C_1808 Paste/Mask 各边 1px ≈0.085 mm²）。
 */
export function mmToStoreGerber6(mm: number): number {
  if (!Number.isFinite(mm) || mm === 0) return 0;
  return Math.round(Number(mm.toFixed(6)) * 1e6);
}
export const LAYER = {
  ...LayerType,
  BoardOutline: LayerType.Outline,
  SoldermaskTop: LayerType.SoldermaskTop,
  SilkscreenTop: LayerType.SilkTop,
  SilkscreenBottom: LayerType.SilkBottom,
};
