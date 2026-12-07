import type { AltiumBoard, AltiumRule, AltiumVia } from "../types.js";
import { LayerType, mmToStore } from "../layers.js";
import { TableId } from "./context.js";
import { WriteCtx, resolveNetName } from "./context.js";

const viaStackCache = new WeakMap<object, Map<string, string>>();

function solderExpandMm(rules: AltiumRule[]): number {
  let byName: AltiumRule | undefined;
  let byAll: AltiumRule | undefined;
  let allPri = -1;
  for (const rule of rules) {
    if (rule.kind.toUpperCase() !== "SOLDERMASKEXPANSION" || !rule.enabled) continue;
    if (rule.name.toLowerCase() === "soldermaskexpansion") byName = rule;
    if (rule.scopeAll && rule.priority >= allPri) {
      allPri = rule.priority;
      byAll = rule;
    }
  }
  const pick = byName ?? byAll;
  return pick ? pick.gapMm : 0;
}

function viaStackKey(via: AltiumVia): string {
  return `ad_via_${via.sizeMm.toFixed(4)}_d${via.drillMm.toFixed(4)}_tt${via.tentTop ? 1 : 0}_tb${via.tentBot ? 1 : 0}`;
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
  const maskExp = solderExpandMm(src.rules);
  for (const via of src.vias) {
    const sizeMm = Math.max(via.sizeMm, via.drillMm);
    const drillMm = Math.max(via.drillMm, 0.05);
    const maskDia = Math.max(0, sizeMm + 2 * maskExp);
    const key = viaStackKey(via);
    const stackId = ensureViaPadstack(
      ctx,
      key,
      sizeMm,
      drillMm,
      from,
      to,
      maskDia,
      maskDia,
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