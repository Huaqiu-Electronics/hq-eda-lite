import { copperLayerId, mmToStore } from "../layers.js";
import { TableId, resolveNetName, type WriteCtx } from "./context.js";

function scopeFor(lid: number, from: number, to: number): string {
  if (lid === from) return "Begin";
  if (lid === to && to !== from) return "End";
  return `Inner_${lid - from}`;
}

function ensureViaStack(
  ctx: WriteCtx,
  cache: Map<string, string>,
  sizeMm: number,
  drillMm: number,
  from: number,
  to: number,
): string {
  const key = `allegro_via_${sizeMm.toFixed(4)}_${drillMm.toFixed(4)}_${from}_${to}`;
  const hit = cache.get(key);
  if (hit) return hit;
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
  for (let lid = from; lid <= to; lid++) {
    const gid = ctx.edit.nextId("pad_geometry", TableId.PadGeometry);
    ctx.edit.table("pad_geometry").add({
      id: gid,
      layer_scope: scopeFor(lid, from, to),
      layer_id: String(lid),
      pad_use_type: "1",
      geometry_type: "2",
      width_mm: String(dia),
      height_mm: String(dia),
      diameter_mm: String(dia),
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

export function writeVias(ctx: WriteCtx): void {
  const copper = ctx.copper;
  const first = copperLayerId(0, copper);
  const last = copperLayerId(copper - 1, copper);
  const cache = new Map<string, string>();
  for (const via of ctx.src.vias) {
    const sizeMm = via.sizeMm > 0.01 ? via.sizeMm : 0.45;
    const drillMm = via.drillMm > 0.01 ? via.drillMm : 0.2;
    let from = first;
    let to = last;
    if (via.layerFromIndex >= 0 && via.layerToIndex >= via.layerFromIndex) {
      from = copperLayerId(via.layerFromIndex, copper);
      to = copperLayerId(via.layerToIndex, copper);
      if (from > to) {
        const swap = from;
        from = to;
        to = swap;
      }
    }
    const stackId = ensureViaStack(ctx, cache, sizeMm, drillMm, from, to);
    const net = resolveNetName(ctx.nets, via.netName);
    const viaId = ctx.edit.nextId("via", TableId.Via);
    const x = mmToStore(via.xMm);
    const y = mmToStore(via.yMm);
    const half = mmToStore(sizeMm * 0.5);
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
      is_blind_buried: from > first || to < last ? "1" : "0",
    });
    ctx.edit.addNode(viaId);
    ctx.stats.viaWritten++;
  }
}
