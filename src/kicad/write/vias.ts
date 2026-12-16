import type { KicadBoard, KicadSeg, KicadVia } from "../types";
import { resolveKicadViaTenting } from "../pcbPlotParams";
import { mapKicadLayer, mmToStore } from "../layers";
import { TBL } from "./ids";
import { WriteCtx, conductorNet } from "./context";

const viaStackCache = new WeakMap<object, Map<string, string>>();

function fullViaSpan(fromId: number, toId: number): number[] {
  const full: number[] = [];
  for (let L = fromId; L <= toId; L++) full.push(L);
  return full;
}

/**
 * Copper layers that keep a via ring (V5 PoViaStack / remove_unused_layers).
 *
 * KiCad FlashLayer：端层 + zone_layer_connections + 走线端点层；
 * 另：同网络另一过孔铜盘**相交**（非仅相切）时整段跨度落铜环
 *（IsConnectedOnLayer 在每层对 via-via 成立；free / 非 free 均适用）。
 * 走线端点落在过孔铜盘半径内即算连接（非固定 0.02mm）。
 */
export function viaPadLayers(
  via: KicadVia,
  fromId: number,
  toId: number,
  copper: number,
  segments: KicadSeg[],
  allVias: KicadVia[] = [],
  copperNames: readonly string[] = [],
): number[] {
  if (!via.removeUnusedLayers) {
    return fullViaSpan(fromId, toId);
  }
  const sameNet = (
    a: { netId: number; netName?: string },
    b: { netId: number; netName?: string },
  ): boolean => {
    if (a.netId > 0 && b.netId > 0) return a.netId === b.netId;
    const an = (a.netName || "").trim();
    const bn = (b.netName || "").trim();
    if (an || bn) return an === bn;
    return a.netId === b.netId;
  };
  if (allVias.length) {
    const r = via.sizeMm * 0.5;
    for (const other of allVias) {
      if (other === via || !sameNet(other, via)) continue;
      const dx = other.xMm - via.xMm;
      const dy = other.yMm - via.yMm;
      const lim = r + other.sizeMm * 0.5;
      // 严格相交：相切（d == lim）不触发全跨度（vme net1 边缘相切对）。
      if (dx * dx + dy * dy < lim * lim - 1e-12) {
        return fullViaSpan(fromId, toId);
      }
    }
  }
  const pads: number[] = [];
  if (via.keepEndLayers) {
    pads.push(fromId);
    if (toId !== fromId) pads.push(toId);
  }
  for (const name of via.zoneLayerConnections) {
    const lid = mapKicadLayer(name, copper, copperNames);
    if (lid != null && lid >= fromId && lid <= toId) pads.push(lid);
  }
  const padR = Math.max(via.sizeMm * 0.5, 0.01);
  const padR2 = padR * padR;
  for (const seg of segments) {
    if (!sameNet(seg, via)) continue;
    const d1 =
      (seg.x1Mm - via.xMm) * (seg.x1Mm - via.xMm) +
      (seg.y1Mm - via.yMm) * (seg.y1Mm - via.yMm);
    const d2 =
      (seg.x2Mm - via.xMm) * (seg.x2Mm - via.xMm) +
      (seg.y2Mm - via.yMm) * (seg.y2Mm - via.yMm);
    if (d1 > padR2 && d2 > padR2) continue;
    const lid = mapKicadLayer(seg.layer, copper, copperNames);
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
  const names = ctx.copperNames;
  let from =
    mapKicadLayer(via.layerFrom, ctx.copper, names) ??
    mapKicadLayer("F.Cu", ctx.copper, names)!;
  let to =
    mapKicadLayer(via.layerTo, ctx.copper, names) ??
    mapKicadLayer("B.Cu", ctx.copper, names)!;
  if (from > to) [from, to] = [to, from];

  const sizeMm = via.sizeMm > 0.01 ? via.sizeMm : 0.45;
  const padLayers = viaPadLayers(
    via,
    from,
    to,
    ctx.copper,
    board.segments,
    board.vias,
    names,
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

  // 网名与走线使用同一映射，以便铺铜能识别同网络的过孔锚点。
  // 无网络的自由过孔仍用 0，不能回退到最后一个纯名称网络。
  const net = conductorNet(ctx.nets, via);
  // 主键不依赖网络编号，修复网名映射后仍能按同一对象 ID 对比历史 DRC。
  const viaId = ctx.edit.nextId("via", TBL.Via);
  const x = mmToStore(via.xMm);
  const y = mmToStore(via.yMm);
  const half = mmToStore(sizeMm / 2);
  const first = 0;
  const last = ctx.copper - 1;
  // 过孔的铜层跨度由层序决定，与是否绑定网络无关。
  const blind = from > first || to < last;
  // 板级 tenting / viasonmask → is_tented_*（导出按侧开阻焊窗）。
  const tent = resolveKicadViaTenting(via, board.setup.plotParams);
  // net_id 是后续铺铜与 DRC 的权威网络归属，不能只在显示字段中保存名称。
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
    is_tented_top: tent.tentTop ? "1" : "0",
    is_tented_bottom: tent.tentBot ? "1" : "0",
  });
  ctx.edit.addNode(viaId);
  ctx.stats.viaWritten++;
}
