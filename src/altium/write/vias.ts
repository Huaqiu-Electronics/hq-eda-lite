import type { AltiumBoard, AltiumRule, AltiumVia } from "../types.js";
import { LayerType, mmToStore } from "../layers.js";
import { TableId } from "./context.js";
import { WriteCtx, resolveNetName } from "./context.js";
import { boardSolderExpandMm } from "./pads.js";

const viaStackCache = new WeakMap<object, Map<string, string>>();

/** Via 阻焊规则：优先 SCOPE=IsVia（Altium PRIORITY 越小越高）。 */
function pickViaSolderMaskRule(rules: AltiumRule[]): AltiumRule | undefined {
  let bestVia: AltiumRule | undefined;
  let bestPri = Number.POSITIVE_INFINITY;
  for (const rule of rules) {
    if (rule.kind.toUpperCase() !== "SOLDERMASKEXPANSION" || !rule.enabled) continue;
    const s1 = rule.scope1.trim().toLowerCase();
    if (s1 !== "isvia" && s1 !== "via" && !s1.includes("isvia")) continue;
    if (rule.priority < bestPri) {
      bestPri = rule.priority;
      bestVia = rule;
    }
  }
  return bestVia;
}

/** 任一盘 Pads6 subs[5]≥596（APAD6）→ 板级 Remove Unused；过孔内层按走线触及导出。 */
function boardRemoveUnusedPadShapes(src: AltiumBoard): boolean {
  return src.pads.some((p) => p.removeUnusedPadShapes);
}

function viaStackKey(
  via: AltiumVia,
  maskExp: number,
  fromHole: boolean,
  removeUnused: boolean,
): string {
  const ru = removeUnused ? "_ru1" : "";
  return `ad_via_${via.sizeMm.toFixed(4)}_d${via.drillMm.toFixed(4)}_m${maskExp.toFixed(4)}_fh${fromHole ? 1 : 0}_tt${via.tentTop ? 1 : 0}_tb${via.tentBot ? 1 : 0}${ru}`;
}

function ensureViaPadstack(
  ctx: WriteCtx,
  key: string,
  sizeMm: number,
  drillMm: number,
  from: number,
  to: number,
  maskTopDia: number,
  maskBotDia: number,
  tentTop: boolean,
  tentBot: boolean,
): string {
  let cache = viaStackCache.get(ctx.edit);
  if (!cache) {
    cache = new Map();
    viaStackCache.set(ctx.edit, cache);
  }
  if (cache.has(key)) return cache.get(key)!;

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
  const dia = mmToStore(sizeMm);
  for (let L = from; L <= to; L++) {
    let scope = `Inner_${L - from}`;
    if (L === from) scope = "Begin";
    else if (L === to && to !== from) scope = "End";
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
  if (!tentTop && maskTopDia > 0) {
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
  if (!tentBot && maskBotDia > 0) {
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
  cache.set(key, stackId);
  return stackId;
}

export function writeVias(ctx: WriteCtx, src: AltiumBoard): void {
  const from = LayerType.Conductor1;
  const to = from + ctx.copper - 1;
  const viaRule = pickViaSolderMaskRule(src.rules);
  const maskExp = viaRule ? viaRule.gapMm : boardSolderExpandMm(src);
  const fromHole = !!viaRule?.solderFromHole;
  // Pads6+Vias6 偶发同坐标同孔径双写（AD024 安装孔）：via 全层 top 径会盖掉
  // 铺铜开窗+mid 盘，In* XOR≈5.1mm；金标仅 ComponentPad mid。
  const thruPadKeys = new Set<string>();
  for (const pad of src.pads) {
    if (!pad.thruHole || !(pad.drillMm > 0.05)) continue;
    thruPadKeys.add(
      `${pad.xMm.toFixed(4)},${pad.yMm.toFixed(4)},${pad.drillMm.toFixed(4)}`,
    );
  }
  const boardExp = boardSolderExpandMm(src);
  const removeUnusedVias = boardRemoveUnusedPadShapes(src);
  for (const via of src.vias) {
    const sizeMm = Math.max(via.sizeMm, via.drillMm);
    const drillMm = Math.max(via.drillMm, 0.05);
    const padDupKey = `${via.xMm.toFixed(4)},${via.yMm.toFixed(4)},${via.drillMm.toFixed(4)}`;
    if (thruPadKeys.has(padDupKey)) continue;
    // SOLDERMASKFROMHOLE（AD052）：基径=孔径；否则=外径。负外扩→开窗≤0 不写（AD011 全盖油）。
    // AD034：via 规则 −0.3429 本应盖油，但仅顶盖油（tentTop&&!tentBot）底面金标仍按板规开窗 C0.6024。
    const maskBase = fromHole ? drillMm : sizeMm;
    const viaMaskDia = Math.max(0, maskBase + 2 * maskExp);
    const boardMaskDia = Math.max(0, maskBase + 2 * boardExp);
    let maskTopDia = via.tentTop ? 0 : viaMaskDia;
    let maskBotDia = via.tentBot ? 0 : viaMaskDia;
    if (viaMaskDia <= 1e-9 && boardMaskDia > 1e-9) {
      if (!via.tentTop && via.tentBot) maskTopDia = boardMaskDia;
      if (via.tentTop && !via.tentBot) maskBotDia = boardMaskDia;
    }
    const key = viaStackKey(via, maskExp, fromHole, removeUnusedVias);
    const stackId = ensureViaPadstack(
      ctx,
      key,
      sizeMm,
      drillMm,
      from,
      to,
      maskTopDia,
      maskBotDia,
      via.tentTop,
      via.tentBot,
    );
    const net = resolveNetName(ctx.nets, via.netName);
    const viaId = ctx.edit.nextId("via", TableId.Via);
    const x = mmToStore(via.xMm);
    const y = mmToStore(via.yMm);
    const half = mmToStore(sizeMm / 2);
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
      is_blind_buried: "0",
      ismicro: "0",
      is_tented_top: via.tentTop ? "1" : "0",
      is_tented_bottom: via.tentBot ? "1" : "0",
    });
    ctx.edit.addNode(viaId);
    ctx.stats.viaWritten++;
  }
}