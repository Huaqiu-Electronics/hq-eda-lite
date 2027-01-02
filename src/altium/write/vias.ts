import { openingKey, planeOpenings, writeOpenings, type PlaneOpening } from "../planeContact.js";
import type { AltiumBoard, AltiumRule, AltiumVia } from "../types.js";
import { altiumCopperIndex, LayerType, mmToStore } from "../layers.js";
import { TableId } from "./context.js";
import { WriteCtx, resolveNetName } from "./context.js";

const viaStackCache = new WeakMap<object, Map<string, string>>();

/** 整条表达式必须成立。名称里的 IsVia 和 Not IsVia 均不能选中过孔。 */
function viaScopeMatches(scope: string, via: AltiumVia): boolean {
  if (/^(?:IsVia|Via|\(\s*IsVia\s*\)|\(\s*ObjectKind\s*=\s*'Via'\s*\))$/i.test(scope)) return true;
  if (/^IsVia\s+And\s+Not\s*\(\s*Locked\s*\)$/i.test(scope)) return !via.locked;
  // 单引号在名称内写成两个单引号。只对完整的网络谓词做反转义。
  const net = /^IsVia\s+And\s+InNet\s*\(\s*'((?:[^']|'')+)'\s*\)$/i.exec(scope);
  return !!net && net[1]!.replace(/''/g, "'").toUpperCase() === via.netName.toUpperCase();
}

/** 全板规则与过孔专用规则统一比较源 PRIORITY，未命中时调用方读取该孔的 CSE。 */
function pickViaSolderMaskRule(rules: AltiumRule[], via: AltiumVia): AltiumRule | undefined {
  let best: AltiumRule | undefined;
  for (const rule of rules) {
    if (!rule.enabled || rule.kind.toUpperCase() !== "SOLDERMASKEXPANSION") continue;
    if (best && rule.priority >= best.priority) continue;
    if (rule.scopeAll || viaScopeMatches(rule.scope1.trim(), via)) best = rule;
  }
  return best;
}

/**
 * 盲埋跨层：STARTLAYER/ENDLAYER（Altium 层号）→ 物理铜序 → Conductor 层 ID。
 * 缺省 1/32 = Top→Bottom 通孔；无法映射时回退全栈。
 */
function viaSpanConductorIds(
  via: AltiumVia,
  copper: number,
  stackCu: AltiumBoard["stack"]["copper"],
): { from: number; to: number; startL: number; endL: number } {
  const first = LayerType.Conductor1;
  const last = first + copper - 1;
  const startL = via.startAltiumLayer && via.startAltiumLayer > 0 ? via.startAltiumLayer : 1;
  const endL = via.endAltiumLayer && via.endAltiumLayer > 0 ? via.endAltiumLayer : 32;
  let fromIdx = 0;
  let toIdx = copper - 1;
  const si = altiumCopperIndex(startL, copper, stackCu);
  const ei = altiumCopperIndex(endL, copper, stackCu);
  if (si >= 0) fromIdx = si;
  if (ei >= 0) toIdx = ei;
  if (fromIdx > toIdx) {
    const t = fromIdx;
    fromIdx = toIdx;
    toIdx = t;
  }
  return { from: first + fromIdx, to: first + toIdx, startL, endL };
}

/**
 * 解析 via 各物理铜层盘径：layerSizeMm / sizeBotMm（ASCII）或二进制已展平数组。
 * NaN/缺省 → sizeMm；≤0 → drillMm（金标 0mil 层闪孔径）。
 */
function resolveViaLayerSizesMm(
  via: AltiumVia,
  copper: number,
  stack: AltiumBoard["stack"]["copper"],
  sizeMm: number,
  drillMm: number,
): number[] | undefined {
  const raw = via.layerSizeMm ?? [];
  if (!raw.length && !via.unusedMidRemoved?.some(Boolean)) return undefined;
  const out: number[] = [];
  for (let i = 0; i < copper; i++) {
    const layer = stack[i]?.altiumIndex ?? (i === copper - 1 && copper > 1 ? 32 : i + 1);
    // 去盘是独立的制造属性，优先于所有槽径。负片开窗和钻孔各自写入。
    if (layer >= 1 && layer <= 32 && via.unusedMidRemoved?.[layer - 1]) {
      out.push(0);
      continue;
    }
    let v: number;
    if (via.sizeSlotMode) {
      // 与 Vias6 相同，三段式只共用信号内层。内电层没有 MIDLAYER 槽。
      const slot = via.sizeSlotMode === 1 && layer > 1 ? 1 : layer - 1;
      if (layer === 32) v = via.sizeBotMm ?? Number.NaN;
      else v = layer >= 1 && layer <= 31 ? raw[slot] ?? Number.NaN : Number.NaN;
    } else if (i === copper - 1 && copper > 1 && via.sizeBotMm != null) {
      v = via.sizeBotMm;
    } else if (i < raw.length) {
      v = raw[i]!;
    } else {
      v = Number.NaN;
    }
    if (!Number.isFinite(v)) out.push(sizeMm);
    else if (v <= 1e-9) out.push(drillMm);
    else out.push(v);
  }
  // 与全 sizeMm 相同则不必特化键。
  if (out.every((d) => Math.abs(d - sizeMm) < 1e-9)) return undefined;
  return out;
}

function viaStackKey(
  via: AltiumVia,
  maskExp: number,
  fromHole: boolean,
  from: number,
  to: number,
  layerSizes: number[] | undefined,
): string {
  // 跨层写入键，避免盲埋与通孔复用同一 padstack。
  const span = `_L${from}-${to}`;
  // 按存储单位（nm）区分孔径、外径和分层焊盘，避免不同尺寸共享首个栈。
  const ls =
    layerSizes && layerSizes.length > 0
      ? `_ls${layerSizes.map((d) => d.toFixed(6)).join("x")}`
      : "";
  return `ad_via_${via.sizeMm.toFixed(6)}_d${via.drillMm.toFixed(6)}_m${maskExp.toFixed(6)}_fh${fromHole ? 1 : 0}_tt${via.tentTop ? 1 : 0}_tb${via.tentBot ? 1 : 0}${span}${ls}`;
}

function ensureViaPadstack(
  ctx: WriteCtx,
  base: string,
  openings: PlaneOpening[],
  sizeMm: number,
  drillMm: number,
  from: number,
  to: number,
  maskTopDia: number,
  maskBotDia: number,
  tentTop: boolean,
  tentBot: boolean,
  writeMaskTop: boolean,
  writeMaskBot: boolean,
  layerSizes: number[] | undefined,
): string {
  let cache = viaStackCache.get(ctx.edit);
  if (!cache) {
    cache = new Map();
    viaStackCache.set(ctx.edit, cache);
  }
  const cacheKey = base + openingKey(openings);
  if (cache.has(cacheKey)) return cache.get(cacheKey)!;
  const key = openings.length ? base + "_p" + cache.size : base;

  const stackId = ctx.edit.nextId("padstack_def", TableId.PadstackDef);
  ctx.edit.table("padstack_def").add({
    id: stackId,
    padstack_name: key,
    definition_key: key,
    unit_name: "mm",
    object_type: "2",
    drill_type: drillMm > 0 ? "1" : "0",
    layer_from_id: String(from),
    layer_to_id: String(to),
  });
  const stackNode = ctx.edit.addNode(stackId);
  writeOpenings(ctx, stackNode, from, openings);
  const boardFirst = LayerType.Conductor1;
  for (let L = from; L <= to; L++) {
    let scope = `Inner_${L - from}`;
    if (L === from) scope = "Begin";
    else if (L === to && to !== from) scope = "End";
    const cidx = L - boardFirst;
    const layerDia =
      layerSizes && cidx >= 0 && cidx < layerSizes.length
        ? layerSizes[cidx]!
        : sizeMm;
    // 只写实际存在的正片铜环。显式零槽径已在上游转换成孔径。
    if (layerDia <= 0) continue;
    const dia = mmToStore(layerDia);
    const gid = ctx.edit.nextId("pad_geometry", TableId.PadGeometry);
    ctx.edit.table("pad_geometry").add({
      id: gid,
      layer_scope: scope,
      layer_id: String(L),
      pad_use_type: "1",
      geometry_type: "2",
      shape_class: "circle",
      width_mm: String(dia),
      height_mm: String(dia),
      diameter_mm: String(dia),
    });
    ctx.edit.addNode(gid, stackNode);
  }
  // 仅跨到外层时写阻焊开窗（盲埋不碰 Bottom 不写 bot Mask）。
  if (writeMaskTop && !tentTop && maskTopDia > 0) {
    const gid = ctx.edit.nextId("pad_geometry", TableId.PadGeometry);
    const md = mmToStore(maskTopDia);
    ctx.edit.table("pad_geometry").add({
      id: gid,
      layer_scope: "Solder_Top",
      layer_id: String(LayerType.SoldermaskTop),
      pad_use_type: "2",
      geometry_type: "2",
      shape_class: "circle",
      width_mm: String(md),
      height_mm: String(md),
      diameter_mm: String(md),
    });
    ctx.edit.addNode(gid, stackNode);
  }
  if (writeMaskBot && !tentBot && maskBotDia > 0) {
    const gid = ctx.edit.nextId("pad_geometry", TableId.PadGeometry);
    const md = mmToStore(maskBotDia);
    ctx.edit.table("pad_geometry").add({
      id: gid,
      layer_scope: "Solder_Bottom",
      layer_id: String(LayerType.SoldermaskBottom),
      pad_use_type: "2",
      geometry_type: "2",
      shape_class: "circle",
      width_mm: String(md),
      height_mm: String(md),
      diameter_mm: String(md),
    });
    ctx.edit.addNode(gid, stackNode);
  }
  if (drillMm > 0) {
    const did = ctx.edit.nextId("drill_geometry", TableId.DrillGeometry);
    ctx.edit.table("drill_geometry").add({
      id: did,
      drill_name: key,
      drill_type: "1",
      diameter_mm: String(mmToStore(drillMm)),
    });
    ctx.edit.addNode(did, stackNode);
  }
  cache.set(cacheKey, stackId);
  return stackId;
}

export function writeVias(ctx: WriteCtx, src: AltiumBoard, gridNm = 0): void {
  const boardFirst = LayerType.Conductor1;
  const boardLast = boardFirst + ctx.copper - 1;
  // Pad 和 Via 为独立源对象，即使同心同孔也要按各自层栈转换。
  for (const source of src.vias) {
    // 英制制片的长度不经过 X45。公称盘与反焊盘各自只从 AU 转换一次。
    const via = gridNm && source.diameterAu && source.diameterAu > 0
      ? { ...source, sizeMm: source.diameterAu * 0.0254 / 10000 } : source;
    const clear = gridNm && via.clearDiameterAu ? Math.floor((via.clearDiameterAu * 127 + 25) / 50) : 0;
    const viaRule = pickViaSolderMaskRule(src.rules, via);
    // Manual（CSEV=2）：跟 via.solderExpMm（可 0；AD044 CSE 0/0.7874mil）。
    // Rule/缺省：IsVia 规则或板规；SOLDERMASKFROMHOLE 仅规则路径。
    const manualMask = via.solderFromRule === false && via.solderExpMm != null;
    const maskExp = manualMask
      ? via.solderExpMm!
      : viaRule
        ? viaRule.gapMm
        : via.solderExpMm ?? 0;
    // 手动外扩：via 自带 FROMHOLEEDGE 时基径=孔径（AD042 CSE 4mil → 0.4+2×0.1016）。
    const fromHole = manualMask
      ? !!via.solderFromHoleEdge
      : !!viaRule?.solderFromHole;
    const sizeMm = Math.max(via.sizeMm, via.drillMm);
    const drillMm = Math.max(via.drillMm, 0.05);
    const { from, to } = viaSpanConductorIds(via, ctx.copper, src.stack.copper);
    const touchesTop = from === boardFirst;
    const touchesBot = to === boardLast;
    const layerSizes = resolveViaLayerSizesMm(via, ctx.copper, src.stack.copper, sizeMm, drillMm);
    // 按实际物理面开窗。去盘留下的零径仍可外扩，只有未定义的层才继承公称盘径。
    const topBase = fromHole ? drillMm : (layerSizes?.[0] ?? sizeMm);
    const botBase = fromHole ? drillMm : (layerSizes?.[ctx.copper - 1] ?? sizeMm);
    // 底面独立外扩允许显式零。盲埋孔未到达的面和已盖油的面不产生开窗。
    const botExp = via.solderExpBotMm ?? maskExp;
    const maskTopDia = via.tentTop || !touchesTop ? 0 : Math.max(0, topBase + 2 * maskExp);
    const maskBotDia = via.tentBot || !touchesBot ? 0 : Math.max(0, botBase + 2 * botExp);
    const contact = clear && via.planeContact ? { ...via.planeContact, viaClearDiameter: clear } : via.planeContact;
    const openings = planeOpenings(src, contact, via.netName, via.drillMm, from, to);
    const key = viaStackKey(
      via,
      maskExp,
      fromHole,
      from,
      to,
      layerSizes,
    ) + (via.solderExpBotMm == null ? "" : "_sb" + mmToStore(maskBotDia));
    const stackId = ensureViaPadstack(
      ctx,
      key,
      openings,
      sizeMm,
      drillMm,
      from,
      to,
      maskTopDia,
      maskBotDia,
      via.tentTop,
      via.tentBot,
      touchesTop,
      touchesBot,
      layerSizes,
    );
    const net = resolveNetName(ctx.nets, via.netName);
    const viaId = ctx.edit.nextId("via", TableId.Via);
    const x = mmToStore(via.xMm);
    const y = mmToStore(via.yMm);
    const half = mmToStore(sizeMm / 2);
    const blind = from !== boardFirst || to !== boardLast;
    ctx.edit.table("via").add({
      id: viaId,
      net_id: String(net.id || 0),
      padstackdef_id: stackId,
      x_mm: String(x),
      y_mm: String(y),
      bbox_min_x: String(x - half),
      bbox_min_y: String(y - half),
      bbox_max_x: String(x + half),
      bbox_max_y: String(y + half),
      layer_from_id: String(from),
      layer_to_id: String(to),
      is_blind_buried: blind ? "1" : "0",
      ismicro: "0",
      is_tented_top: via.tentTop ? "1" : "0",
      is_tented_bottom: via.tentBot ? "1" : "0",
    });
    ctx.edit.addNode(viaId);
    ctx.stats.viaWritten++;
  }
}
