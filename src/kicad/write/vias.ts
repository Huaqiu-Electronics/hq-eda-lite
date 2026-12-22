import type { KicadBoard, KicadFp, KicadPad, KicadSeg, KicadVia } from "../types";
import { resolveKicadViaTenting } from "../pcbPlotParams";
import { mapKicadLayer, mmToStore } from "../layers";
import { mapLocal } from "../scanUtil";
import { TBL } from "./ids";
import { WriteCtx, conductorNet } from "./context";

const viaStackCache = new WeakMap<object, Map<string, string>>();

function fullViaSpan(fromId: number, toId: number): number[] {
  const full: number[] = [];
  for (let L = fromId; L <= toId; L++) full.push(L);
  return full;
}

/**
 * KiCad 的条件铜环在连通性检查中使用 NEVER_FLASHED，即钻孔圆。
 * 走线是有限直线或有向圆弧加两端圆帽。所有长度用毫米，端点和线宽取源值。
 */
function trackHitsDrill(via: KicadVia, seg: KicadSeg): boolean {
  const limit = (via.drillMm + seg.widthMm) / 2;
  const ax = seg.x1Mm - via.xMm, ay = seg.y1Mm - via.yMm;
  const bx = seg.x2Mm - via.xMm, by = seg.y2Mm - via.yMm;
  if (ax * ax + ay * ay < limit * limit || bx * bx + by * by < limit * limit) return true;
  if (!seg.isArc) {
    const dx = bx - ax, dy = by - ay;
    const projection = -(ax * dx + ay * dy);
    const length2 = dx * dx + dy * dy;
    if (projection <= 0 || projection >= length2) return false;
    const cross = ax * dy - ay * dx;
    return cross * cross < limit * limit * length2;
  }
  // 径向投影必须落在实际扫角内。大弧取两个半平面的并集，小弧取交集。
  const x = via.xMm - seg.cxMm, y = via.yMm - seg.cyMm;
  if (Math.abs(Math.hypot(x, y) - seg.radiusMm) >= limit) return false;
  const sx = seg.x1Mm - seg.cxMm, sy = seg.y1Mm - seg.cyMm;
  const ex = seg.x2Mm - seg.cxMm, ey = seg.y2Mm - seg.cyMm;
  const sign = seg.clockwise ? -1 : 1;
  const afterStart = sign * (sx * y - sy * x) >= 0;
  const beforeEnd = sign * (x * ey - y * ex) >= 0;
  return sign * (sx * ey - sy * ex) < 0
    ? afterStart || beforeEnd : afterStart && beforeEnd;
}

/** 叠层名称和反向盲孔跨度按写入孔记录时的同一规则解析。 */
function viaSpan(via: KicadVia, copper: number, names: readonly string[]): [number, number] {
  const from = mapKicadLayer(via.layerFrom, copper, names) ?? mapKicadLayer("F.Cu", copper, names)!;
  const to = mapKicadLayer(via.layerTo, copper, names) ?? mapKicadLayer("B.Cu", copper, names)!;
  return from > to ? [to, from] : [from, to];
}

/** KiCad 的圆形接触半径先量化直径，再整除二，单位纳米。 */
function maxRadius(via: KicadVia): number {
  return Math.trunc(mmToStore(Math.max(via.sizeMm, via.drillMm)) / 2);
}

function contactRadius(via: KicadVia, layer: number, first: number, last: number): number {
  const fixed = !via.removeUnusedLayers || (via.keepEndLayers && (layer === first || layer === last));
  return Math.trunc(mmToStore(fixed ? via.sizeMm : via.drillMm) / 2);
}

/** 端层和显式铜区连接直接保留。其余层按同网导体的几何连通性处理。 */
export function viaPadLayers(
  via: KicadVia,
  fromId: number,
  toId: number,
  copper: number,
  segments: KicadSeg[],
  allVias: KicadVia[] = [],
  copperNames: readonly string[] = [],
  footprints: readonly KicadFp[] = [],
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
  const pads: number[] = [];
  const x = mmToStore(via.xMm), y = mmToStore(via.yMm);
  for (const other of allVias) {
    if (other === via || !sameNet(other, via)) continue;
    // 先用两孔可能达到的最大半径排除不相交的孔，避免为远处的孔解析叠层。
    const dx = mmToStore(other.xMm) - x, dy = mmToStore(other.yMm) - y;
    const reach = maxRadius(via) + maxRadius(other);
    if ((dx || dy) && (Math.abs(dx) >= reach || Math.abs(dy) >= reach)) continue;
    const [first, last] = viaSpan(other, copper, copperNames);
    const lo = Math.max(first, fromId), hi = Math.min(last, toId);
    if (lo > hi) continue;
    const dist2 = BigInt(dx) ** 2n + BigInt(dy) ** 2n;
    for (let lid = lo; lid <= hi; lid++) {
      const radius = contactRadius(via, lid, fromId, toId) + contactRadius(other, lid, first, last);
      if (dist2 !== 0n && dist2 >= BigInt(radius) ** 2n) continue;
      // 任一共同层相交建立对象连接。IsConnectedOnLayer 再按对方实际跨度限制保留层。
      if (lo === fromId && hi === toId) return fullViaSpan(fromId, toId);
      pads.push(...fullViaSpan(lo, hi));
      break;
    }
  }
  if (via.keepEndLayers) {
    pads.push(fromId);
    if (toId !== fromId) pads.push(toId);
  }
  for (const name of via.zoneLayerConnections) {
    const lid = mapKicadLayer(name, copper, copperNames);
    if (lid != null && lid >= fromId && lid <= toId) pads.push(lid);
  }
  for (const seg of segments) {
    if (!sameNet(seg, via) || !trackHitsDrill(via, seg)) continue;
    const lid = mapKicadLayer(seg.layer, copper, copperNames);
    if (lid != null && lid >= fromId && lid <= toId) pads.push(lid);
  }
  // KiCad IsConnectedOnLayer 含同网焊盘：盘中过孔（0084 U8）即使无走线也 Flash F.Cu。
  const viaR = Math.max(via.sizeMm * 0.5, 0.01);
  for (const fp of footprints) {
    for (const pad of fp.pads) {
      if (!sameNet(pad, via)) continue;
      if (!viaHitsPad(via, viaR, fp, pad)) continue;
      for (let lid = fromId; lid <= toId; lid++) {
        if (padOnCopperLayer(pad, lid, copper, copperNames)) pads.push(lid);
      }
    }
  }
  const uniq = [...new Set(pads)].sort((a, b) => a - b);
  if (!uniq.length) {
    uniq.push(fromId);
    if (toId !== fromId) uniq.push(toId);
  }
  return uniq;
}

/** PTH 解析后占全部铜层；其余按 layers / *.Cu。NPTH 仅在 FlashLayer 仍出铜时算连接。 */
function padOnCopperLayer(
  pad: KicadPad,
  lid: number,
  copper: number,
  copperNames: readonly string[],
): boolean {
  const attr = pad.attr.trim().toLowerCase();
  if (attr === "np_thru_hole") {
    const drill = pad.drillOval
      ? Math.max(pad.drillXMm, pad.drillYMm)
      : pad.drillMm;
    const size = Math.max(pad.sizeXMm, pad.sizeYMm || pad.sizeXMm);
    if (drill > 0 && drill >= size && pad.drillOffsetXMm === 0 && pad.drillOffsetYMm === 0) {
      return false;
    }
  }
  if (attr === "thru_hole") return lid >= 0 && lid < copper;
  const joined = pad.layers.join(",").toLowerCase();
  if (joined.includes("*.cu") || joined.includes("*.*") || pad.layers.length === 0) {
    return lid >= 0 && lid < copper;
  }
  if (pad.layers.some((l) => /^f&b\.cu$/i.test(l)) && (lid === 0 || lid === copper - 1)) {
    return true;
  }
  for (const raw of pad.layers) {
    const mapped = mapKicadLayer(raw.trim(), copper, copperNames);
    if (mapped === lid) return true;
  }
  return false;
}

/** 过孔圆盘与焊盘铜外形是否严格相交（相切不算）。 */
function viaHitsPad(via: KicadVia, viaR: number, fp: KicadFp, pad: KicadPad): boolean {
  const at = mapLocal(pad.xMm, pad.yMm, fp.xMm, fp.yMm, fp.angleDeg, false);
  // 入库后 pad 角已相对封装；世界角 = 封装角 + 相对角。
  const worldAng = fp.angleDeg + pad.angleDeg;
  const off = mapLocal(
    pad.drillOffsetXMm,
    pad.drillOffsetYMm,
    0,
    0,
    worldAng,
    false,
  );
  const cx = at.x + off.x;
  const cy = at.y + off.y;
  const dx = via.xMm - cx;
  const dy = via.yMm - cy;
  const rad = (-worldAng * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  // 与 mapLocal 互逆：先平移再旋回焊盘局部。
  const lx = dx * c + dy * s;
  const ly = -dx * s + dy * c;
  const hx = Math.max(pad.sizeXMm, 0.01) * 0.5;
  const hy = Math.max(pad.sizeYMm || pad.sizeXMm, 0.01) * 0.5;
  const shape = pad.shape.trim().toLowerCase();
  if (shape === "circle") {
    return lx * lx + ly * ly < (hx + viaR) * (hx + viaR) - 1e-12;
  }
  if (shape === "oval" || shape === "obround" || shape === "oblong") {
    const rx = hx + viaR;
    const ry = hy + viaR;
    return (lx * lx) / (rx * rx) + (ly * ly) / (ry * ry) < 1 - 1e-12;
  }
  // rect / roundrect / custom：轴对齐盒外扩 viaR，盘中过孔必中。
  return Math.abs(lx) < hx + viaR - 1e-12 && Math.abs(ly) < hy + viaR - 1e-12;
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
  const [from, to] = viaSpan(via, ctx.copper, names);
  const sizeMm = via.sizeMm > 0.01 ? via.sizeMm : 0.45;
  const padLayers = viaPadLayers(
    via,
    from,
    to,
    ctx.copper,
    board.segments,
    board.vias,
    names,
    board.footprints,
  );
  const padKeySuffix = via.removeUnusedLayers
    ? "u" + padLayers.join(".")
    : "full";
  // 栈键与几何都取整数纳米，避免近似尺寸误用同一个栈。
  const key = `kicad_via_${mmToStore(sizeMm)}_${mmToStore(via.drillMm)}_${from}_${to}_${padKeySuffix}`;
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
