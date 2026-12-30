/** Board6 layer stack (mirrors AltiumStackScan.cpp). */

import type { AltiumStack, AltiumStackCu } from "./types.js";
import { parseLenMm, type PropMap } from "./util.js";

function layerProp(props: PropMap, index: number, suffix: string): string {
  return props.get(`LAYER${index}${suffix}`) ?? "";
}

/** Altium 经典层号 39–54 = Internal Plane 1–16（非 Mechanical；Mechanical 为 57–72）。 */
function isInternalPlaneLayerIndex(index: number): boolean {
  return index >= 39 && index <= 54;
}

/**
 * V9 层名 → 导体（信号 / 内电平面）。
 * 平面只认名含 plane / internal plane（与 LAYER 39–54 枚举一致）；
 * 勿用 gnd/pwr 别名启发（LAYER*NEXT 链才是权威）。
 */
function classifyV9CopperName(name: string): "signal" | "plane" | null {
  const n = name.trim().toLowerCase();
  if (!n) return null;
  if (
    n.includes("dielectric") ||
    n.includes("overlay") ||
    n.includes("solder") ||
    n.includes("paste") ||
    n.includes("drill") ||
    n.includes("mech")
  ) {
    return null;
  }
  if (n.includes("plane") || n.includes("internal plane")) return "plane";
  if (
    n.includes("top layer") ||
    n.includes("bottom layer") ||
    n.includes("mid layer") ||
    n.includes("mid-layer") ||
    n.includes("signal") ||
    n.includes("ground")
  ) {
    return "signal";
  }
  return null;
}

function isV9MaskName(name: string): { isMask: boolean; isTop: boolean } {
  const n = name.trim().toLowerCase();
  if (!n.includes("solder") || n.includes("paste")) return { isMask: false, isTop: false };
  if (n.includes("top")) return { isMask: true, isTop: true };
  if (n.includes("bottom") || n.includes("bot")) return { isMask: true, isTop: false };
  return { isMask: false, isTop: false };
}

function collectV9Layers(boardProps: PropMap): Map<number, PropMap> {
  const out = new Map<number, PropMap>();
  const re = /^V9_STACK_LAYER(\d+)_(.+)$/;
  for (const [key, val] of boardProps) {
    const m = re.exec(key);
    if (!m) continue;
    const idx = Number.parseInt(m[1]!, 10);
    if (!out.has(idx)) out.set(idx, new Map());
    out.get(idx)!.set(m[2]!, val);
  }
  return out;
}

function fillMaskFromV9(v9Layers: Map<number, PropMap>, stack: AltiumStack): void {
  for (const fields of v9Layers.values()) {
    const name = fields.get("NAME")?.trim() ?? "";
    const { isMask, isTop } = isV9MaskName(name);
    if (!isMask) continue;
    const thick = parseLenMm(fields.get("DIELHEIGHT") ?? "");
    if (!(thick > 0)) continue;
    if (isTop) {
      stack.maskTopMm = thick;
      stack.hasMaskTop = true;
    } else {
      stack.maskBotMm = thick;
      stack.hasMaskBot = true;
    }
  }
}

function fillCopperFromV9(v9Layers: Map<number, PropMap>, stack: AltiumStack): void {
  stack.copper = [];
  fillMaskFromV9(v9Layers, stack);
  let pending: AltiumStackCu | null = null;
  let midOrdinal = 0;
  let planeOrdinal = 0;
  const sorted = [...v9Layers.keys()].sort((a, b) => a - b);
  for (const idx of sorted) {
    const fields = v9Layers.get(idx)!;
    const name = fields.get("NAME")?.trim() ?? "";
    if (isV9MaskName(name).isMask) {
      pending = null;
      continue;
    }
    const lower = name.toLowerCase();
    if (lower.includes("dielectric")) {
      const diel = parseLenMm(fields.get("DIELHEIGHT") ?? "");
      if (pending && diel > 0) {
        pending.hasDiel = true;
        pending.dielMm = diel;
        pending.dielMaterial = fields.get("DIELMATERIAL")?.trim() ?? "";
        pending.dielConst = Number.parseFloat(fields.get("DIELCONST") ?? "0");
        pending.dielType = Number.parseInt(fields.get("DIELTYPE") ?? "0", 10);
      }
      pending = null;
      continue;
    }
    const kind = classifyV9CopperName(name);
    if (!kind) {
      pending = null;
      continue;
    }
    const cu: AltiumStackCu = {
      altiumIndex: 0,
      name,
      isPlane: kind === "plane",
      hasCopper: false,
      copperMm: 0,
      hasDiel: false,
      dielMm: 0,
      dielMaterial: "",
      dielConst: 0,
      dielType: 0,
    };
    if (lower.includes("top layer")) cu.altiumIndex = 1;
    else if (lower.includes("bottom layer")) cu.altiumIndex = 32;
    else if (kind === "plane") {
      // V9 无经典层号时占 Internal Plane 槽（39+），供 map 回退；有 LAYER* 时以链表为准。
      planeOrdinal++;
      cu.altiumIndex = Math.min(38 + planeOrdinal, 54);
    } else {
      midOrdinal++;
      cu.altiumIndex = midOrdinal + 1;
      if (cu.altiumIndex >= 32) cu.altiumIndex = 31;
    }
    const copperMm = parseLenMm(fields.get("COPTHICK") ?? "");
    cu.hasCopper = copperMm > 0;
    cu.copperMm = copperMm;
    stack.copper.push(cu);
    pending = stack.copper[stack.copper.length - 1]!;
  }
}

function enrichCopperFromV9(v9Layers: Map<number, PropMap>, copper: AltiumStackCu[]): number {
  if (copper.length === 0 || v9Layers.size === 0) return 0;
  const copperByName = new Map<string, number>();
  const dielByName = new Map<string, number>();
  let lastSignal = "";
  const sorted = [...v9Layers.keys()].sort((a, b) => a - b);
  for (const idx of sorted) {
    const fields = v9Layers.get(idx)!;
    const name = fields.get("NAME")?.trim() ?? "";
    const lower = name.toLowerCase();
    if (lower.includes("dielectric")) {
      const diel = parseLenMm(fields.get("DIELHEIGHT") ?? "");
      if (lastSignal && diel > 0) dielByName.set(lastSignal.toLowerCase(), diel);
      lastSignal = "";
      continue;
    }
    if (!classifyV9CopperName(name)) {
      lastSignal = "";
      continue;
    }
    const cu = parseLenMm(fields.get("COPTHICK") ?? "");
    if (cu > 0) copperByName.set(lower, cu);
    lastSignal = name;
  }
  let filled = 0;
  for (const cu of copper) {
    const key = cu.name.trim().toLowerCase();
    if (!cu.hasCopper && copperByName.has(key)) {
      cu.copperMm = copperByName.get(key)!;
      cu.hasCopper = cu.copperMm > 0;
      filled++;
    }
    if (!cu.hasDiel && dielByName.has(key)) {
      cu.dielMm = dielByName.get(key)!;
      cu.hasDiel = cu.dielMm > 0;
      filled++;
    }
  }
  return filled;
}

// 机械层别名固定占用 57 到 72 槽，空槽也保留位置。
function parseUserAlias(boardProps: PropMap): { aliases: string[]; named: number } {
  const userAlias: string[] = new Array(16).fill("");
  let named = 0;
  for (let i = 0; i < 16; i++) {
    const name = layerProp(boardProps, 57 + i, "NAME").trim();
    userAlias[i] = name;
    if (name) named++;
  }
  return { aliases: userAlias, named };
}

function appendStackNotes(
  stack: AltiumStack,
  skippedPlane: number,
  aliasCount: number,
  source: string,
  notes: string[] | null,
): void {
  if (!notes) return;
  if (stack.copper.length > 0) {
    const names = stack.copper.map((c) => c.name).join(" / ");
    notes.push(`层叠：${source} 解析导体 ${stack.copper.length} 层（${names}）。`);
  }
  if (skippedPlane > 0) {
    notes.push(`层叠：跳过非导体链表节点 ${skippedPlane} 个（丝印/阻焊等）。`);
  }
  const planeN = stack.copper.filter((c) => c.isPlane).length;
  if (planeN > 0) {
    notes.push(`层叠：纳入 Internal Plane ${planeN} 层（Gerber InP / CopperPlane）。`);
  }
  if (aliasCount > 0) notes.push(`层叠：解析 Mechanical/User 别名 ${aliasCount} 个。`);
  if (stack.hasMaskTop || stack.hasMaskBot) {
    notes.push(
      `层叠：V9 阻焊厚度 top=${stack.hasMaskTop ? stack.maskTopMm : 0}mm bot=${stack.hasMaskBot ? stack.maskBotMm : 0}mm。`,
    );
  }
}

export function parseAltiumStack(boardProps: PropMap, stack: AltiumStack, notes: string[] | null): void {
  stack.copper = [];
  // 调用方可以复用扫描对象，必须清除上一份板的层与阻焊状态。
  stack.userAlias = [];
  stack.hasMaskTop = false;
  stack.hasMaskBot = false;
  stack.maskTopMm = 0;
  stack.maskBotMm = 0;

  const { aliases, named: aliasCount } = parseUserAlias(boardProps);
  stack.userAlias = aliases;
  const v9Layers = collectV9Layers(boardProps);

  if (boardProps.size > 0 && boardProps.has("LAYER1NAME")) {
    let skippedPlane = 0;
    let index = 1;
    // TOP 是逻辑槽，不保证是物理链头。只沿双向一致的前驱找头，
    // 再按 NEXT 保留真正的物理顺序，避免改变盲埋孔的跨度。
    const seen = new Set<number>();
    while (!seen.has(index)) {
      seen.add(index);
      // 前驱不指回本层时，两条链不能拼接。
      const prev = Number(layerProp(boardProps, index, "PREV"));
      if (!Number.isSafeInteger(prev) || prev <= 0 || seen.has(prev) ||
          Number(layerProp(boardProps, prev, "NEXT")) !== index) break;
      index = prev;
    }
    // 前驱搜索只找起点，正向遍历按槽号独立排重，容许同名层。
    seen.clear();
    while (index > 0 && !seen.has(index)) {
      seen.add(index);
      const next = Number.parseInt(layerProp(boardProps, index, "NEXT").trim() || "0", 10);
      // 逻辑信号槽和负片槽共享一条物理链，夹在其中的非导体不占铜序。
      const asSignal = index >= 1 && index <= 32;
      const asPlane = isInternalPlaneLayerIndex(index);
      if (asSignal || asPlane) {
        const cu: AltiumStackCu = {
          altiumIndex: index,
          name: layerProp(boardProps, index, "NAME").trim(),
          isPlane: asPlane,
          hasCopper: false,
          copperMm: 0,
          hasDiel: false,
          dielMm: 0,
          dielMaterial: "",
          dielConst: 0,
          dielType: 0,
        };
        // 缺少显示名时仍用原始槽号确定层功能。
        if (!cu.name) {
          if (index === 1) cu.name = "Top Layer";
          else if (index === 32) cu.name = "Bottom Layer";
          else if (asPlane) cu.name = `Internal Plane ${index - 38}`;
          else cu.name = `Mid-Layer ${index - 1}`;
        }
        // 铜厚和介质高度均按各自的单位转换为毫米。
        const copper = parseLenMm(layerProp(boardProps, index, "COPTHICK"));
        cu.hasCopper = copper > 0;
        cu.copperMm = copper;
        const diel = parseLenMm(layerProp(boardProps, index, "DIELHEIGHT"));
        cu.hasDiel = diel > 0;
        cu.dielMm = diel;
        cu.dielMaterial = layerProp(boardProps, index, "DIELMATERIAL").trim();
        cu.dielConst = Number.parseFloat(layerProp(boardProps, index, "DIELCONST").trim() || "0");
        cu.dielType = Number.parseInt(layerProp(boardProps, index, "DIELTYPE").trim() || "0", 10);
        stack.copper.push(cu);
      } else {
        skippedPlane++;
      }
      index = next;
    }
    // 经典层链决定物理顺序，V9 仅补缺失的厚度。
    const enriched = enrichCopperFromV9(v9Layers, stack.copper);
    fillMaskFromV9(v9Layers, stack);
    if (enriched > 0 && notes) notes.push(`层叠：V9 补全厚度字段 ${enriched} 处。`);
    appendStackNotes(stack, skippedPlane, aliasCount, "LAYER*", notes);
    return;
  }

  if (v9Layers.size > 0) {
    fillCopperFromV9(v9Layers, stack);
    appendStackNotes(stack, 0, aliasCount, "V9_STACK", notes);
    return;
  }

  if (notes) {
    notes.push("层叠：Board 无 LAYER1NAME/V9_STACK，跳过。");
    if (aliasCount > 0) notes.push(`层叠：解析 Mechanical/User 别名 ${aliasCount} 个。`);
  }
}