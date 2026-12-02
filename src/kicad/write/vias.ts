import type { KicadBoard, KicadSeg, KicadVia } from "../types";
import { mapKicadLayer, mmToStore } from "../layers";
import { TBL } from "./ids";
import { WriteCtx, resolveNet } from "./context";

const viaStackCache = new WeakMap<object, Map<string, string>>();

/** Copper layers that keep a via ring (V5 PoViaStack / remove_unused_layers). */
export function viaPadLayers(
  via: KicadVia,
  fromId: number,
  toId: number,
  copper: number,
  segments: KicadSeg[],
): number[] {
  if (!via.removeUnusedLayers) {
    const full: number[] = [];
    for (let L = fromId; L <= toId; L++) full.push(L);
    return full;
  }
  const pads: number[] = [];
  if (via.keepEndLayers) {
    pads.push(fromId);
    if (toId !== fromId) pads.push(toId);
  }
  for (const name of via.zoneLayerConnections) {
    const lid = mapKicadLayer(name, copper);
    if (lid != null && lid >= fromId && lid <= toId) pads.push(lid);
  }
  const eps2 = 0.02 * 0.02;
  for (const seg of segments) {
    if (seg.netId !== via.netId) continue;
    const d1 =
      (seg.x1Mm - via.xMm) * (seg.x1Mm - via.xMm) +
      (seg.y1Mm - via.yMm) * (seg.y1Mm - via.yMm);
    const d2 =
      (seg.x2Mm - via.xMm) * (seg.x2Mm - via.xMm) +
      (seg.y2Mm - via.yMm) * (seg.y2Mm - via.yMm);
    if (d1 > eps2 && d2 > eps2) continue;
    const lid = mapKicadLayer(seg.layer, copper);
    if (lid != null && lid >= fromId && lid <= toId) pads.push(lid);
  }
  const uniq = [...new Set(pads)].sort((a, b) => a - b);
  if (!uniq.length) {
    uniq.push(fromId);
    if (toId !== fromId) uniq.push(toId);
  }
  return uniq;
}

function scopesForPads(
  fromId: number,
  toId: number,
  padLayers: number[],
): { scope: string; layer: number }[] {
  const out: { scope: string; layer: number }[] = [];
  for (const lid of padLayers) {
    if (lid === fromId) out.push({ scope: "Begin", layer: lid });
    else if (lid === toId && toId !== fromId)
      out.push({ scope: "End", layer: lid });
    else out.push({ scope: `Inner_${lid - fromId}`, layer: lid });
  }
  return out;
}

function ensureViaPadstack(
  ctx: WriteCtx,
  key: string,
  sizeMm: number,
  drillMm: number,
  from: number,
  to: number,
  padLayers: number[],
): string {
  let cache = viaStackCache.get(ctx.edit);
  if (!cache) {
    cache = new Map();
    viaStackCache.set(ctx.edit, cache);
  }
  if (cache.has(key)) return cache.get(key)!;

  const stackId = ctx.edit.nextId("padstack_def", TBL.PadstackDef);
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
  for (const s of scopesForPads(from, to, padLayers)) {
    const gid = ctx.edit.nextId("pad_geometry", TBL.PadGeometry);
    ctx.edit.table("pad_geometry").add({
      id: gid,
      layer_scope: s.scope,
      layer_id: String(s.layer),
      pad_use_type: "1",
      geometry_type: "2",
      width_mm: String(dia),
      height_mm: String(dia),
      diameter_mm: String(dia),
    });
    ctx.edit.addNode(gid, stackNode);
  }
  if (drillMm > 0) {
    const did = ctx.edit.nextId("drill_geometry", TBL.DrillGeometry);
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

export function writeVias(ctx: WriteCtx, src?: KicadBoard) {
  const board = src || ctx.src;
  for (const via of board.vias) {
    writeOneVia(ctx, via, board);
  }
}

function writeOneVia(ctx: WriteCtx, via: KicadVia, board: KicadBoard) {
  let from =
    mapKicadLayer(via.layerFrom, ctx.copper) ??
    mapKicadLayer("F.Cu", ctx.copper)!;
  let to =
    mapKicadLayer(via.layerTo, ctx.copper) ??
    mapKicadLayer("B.Cu", ctx.copper)!;
  if (from > to) [from, to] = [to, from];

  const sizeMm = via.sizeMm > 0.01 ? via.sizeMm : 0.45;
  const padLayers = viaPadLayers(
    via,
    from,
    to,
    ctx.copper,
    board.segments,
  );
  const padKeySuffix = via.removeUnusedLayers
    ? "u" + padLayers.join(".")
    : "full";
  const key = `kicad_via_${sizeMm.toFixed(4)}_${via.drillMm.toFixed(4)}_${from}_${to}_${padKeySuffix}`;
  const stackId = ensureViaPadstack(
    ctx,
    key,
    sizeMm,
    via.drillMm,
    from,
    to,
    padLayers,
  );

  const net = resolveNet(ctx.nets, via.netId);
  const viaId = ctx.edit.nextId("via", TBL.Via);
  const x = mmToStore(via.xMm);
  const y = mmToStore(via.yMm);
  const half = mmToStore(sizeMm / 2);
  const first = 0;
  const last = ctx.copper - 1;
  const blind = from > first || to < last;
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
    ismicro: via.isMicro ? "1" : "0",
  });
  ctx.edit.addNode(viaId);
  ctx.stats.viaWritten++;
}
