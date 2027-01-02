import { positionDbu } from "./position.js";
import { padGeometryWriter } from "./pads.js";
import { copperLayerId, mmToStore } from "../layers.js";
import type { AllegroPadLayer } from "../types.js";
import { TableId, resolveNetName, type WriteCtx } from "./context.js";

function scopeFor(lid: number, from: number, to: number): string {
  if (lid === from) return "Begin";
  if (lid === to && to !== from) return "End";
  return `Inner_${lid - from}`;
}

function techKey(layers: AllegroPadLayer[]): string {
  return layers
    .filter((l) => l.layerIndex < 0)
    .map(
      (l) =>
        [l.layerIndex,l.figType,l.sourceFigType,...[l.sizeXMm,l.sizeYMm,l.offsetXMm ?? 0,l.offsetYMm ?? 0]
          .map(mmToStore),...l.outline.flatMap(p=>[p.xMm,p.yMm])].join(":"),
    )
    .join("|");
}

/** 源槽已将 FIG 12 解码为长圆。方形、矩形和长圆都需要两个轴，不能折算成包络圆。 */
function shapedRegular(layer: AllegroPadLayer): boolean {
  return (layer.figType === 5 || layer.figType === 6 || layer.figType === 11)
    && layer.sizeXMm > 0 && layer.sizeYMm > 0;
}

function copperKey(layers: AllegroPadLayer[]): string {
  return layers
    .filter((l) => l.layerIndex >= 0)
    .map((l) => {
      const c = Math.max(l.clearSizeXMm ?? 0, l.clearSizeYMm ?? 0);
      const t = l.thermalConnected && l.thermal, a = l.antipadActive && l.antipad;
      // 同一栈的不同实例可以分别落在实铜、内孔或异网岛内。
      const slot = t ? ["T", t.key, +!!t.mirrored, ...[t.x, t.y,
        l.thermalSizeXMm!, l.thermalSizeYMm!].map(mmToStore)] :
        a ? ["A", a.fig, ...[a.x, a.y, a.w, a.h].map(mmToStore)] :
        l.regularRelief ? ["R", l.figType, mmToStore(l.sizeXMm), mmToStore(l.sizeYMm)] : [];
      // 相同外径的圆、方盘和长圆必须分栈，偏移使用翻面后的局部坐标。
      const shape = shapedRegular(l) ? ["G", l.figType, l.sourceFigType,
        ...[l.sizeXMm, l.sizeYMm, l.offsetXMm ?? 0, l.offsetYMm ?? 0].map(mmToStore)] : [];
      return [l.layerIndex, mmToStore(Math.max(l.sizeXMm, l.sizeYMm)), mmToStore(c), ...shape,
        mmToStore(Math.max(l.thermalSizeXMm ?? 0, l.thermalSizeYMm ?? 0)), ...slot].join(":");
    })
    .join("|");
}

function ensureViaStack(
  ctx: WriteCtx,
  cache: Map<string, string>,
  sizeMm: number,
  drillMm: number,
  from: number,
  to: number,
  layers: AllegroPadLayer[],
): string {
  const key = `allegro_via_${sizeMm.toFixed(4)}_${drillMm.toFixed(4)}_${from}_${to}_${copperKey(layers)}_${techKey(layers)}`;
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
  const writeGeom = padGeometryWriter(ctx, stackNode, from, to);
  const byIndex = new Map<number, AllegroPadLayer>();
  for (const layer of layers) {
    if (layer.layerIndex >= 0) byIndex.set(layer.layerIndex, layer);
  }
  const writeCircle = (
    layerId: number,
    scope: string,
    diaMm: number,
    padUseType: string,
  ) => {
    const dia = mmToStore(diaMm);
    const gid = ctx.edit.nextId("pad_geometry", TableId.PadGeometry);
    ctx.edit.table("pad_geometry").add({
      id: gid,
      layer_scope: scope,
      layer_id: String(layerId),
      pad_use_type: padUseType,
      geometry_type: "2",
      shape_class: "circle",
      width_mm: String(dia),
      height_mm: String(dia),
      diameter_mm: String(dia),
    });
    ctx.edit.addNode(gid, stackNode);
  };
  // Propagate AntiPad across copper slots: End/near-bottom often lack slot+1
  // while Begin..Inner carry clearSize (07 L6/L7, 09 L10/L11).
  let stackAnti = 0;
  for (let lid = from; lid <= to; lid++) {
    const src = byIndex.get(lid);
    const c = src
      ? Math.max(src.clearSizeXMm ?? 0, src.clearSizeYMm ?? 0)
      : 0;
    if (c > stackAnti) stackAnti = c;
  }
  for (let lid = from; lid <= to; lid++) {
    const scope = scopeFor(lid, from, to);
    // copperLayerId(i) === i for Allegro stacks; padstack layerIndex matches.
    // Honor Allegro padstack slots only — never invent Regular from sizeMm when
    // Regular is null/0 or the layer is absent from layerGeometries (Null REGULAR-PAD).
    const src = byIndex.get(lid);
    if (!src) continue;
    // 铜片未声明 VIA CLASS 时，该层不写过孔盘。
    if (ctx.src.filmViaByLayer?.[lid] === false) continue;
    const regular = Math.max(src.sizeXMm, src.sizeYMm);
    const clearRaw = Math.max(src.clearSizeXMm ?? 0, src.clearSizeYMm ?? 0);
    const clear = clearRaw > 0.05 ? clearRaw : stackAnti;
    const members = ctx.src.filmViaMembers?.[lid];
    if (members) {
      // 将每个成员的实际常规盘投到本张片。同径槽的重复曝光同样保留，空槽不补盘。
      for (const slot of members) {
        for (const member of layers) {
          if (member.layerIndex === slot && member.sizeXMm > 0 && member.sizeYMm > 0)
            writeGeom(lid,scope,member);
        }
      }
    } else if (regular > 0.01) {
      // 只替换 Regular，避让和热焊盘仍由各自的槽决定。
      if (shapedRegular(src)) writeGeom(lid, scope, src);
      else writeCircle(lid, scope, regular, "1");
    }
    if (src.regularRelief) {
      writeGeom(lid, scope, src, "4");
      continue;
    }
    const a = src.antipadActive && src.antipad;
    if (a) {
      writeGeom(lid, scope, { ...src, figType: a.fig, sourceFigType: a.fig,
        sizeXMm: a.w, sizeYMm: a.h, offsetXMm: a.x, offsetYMm: a.y, outline: [] }, "3");
      continue;
    }
    // pad_use_type 3 = AntiPad — plane CLEAR flash (gold Negative D03).
    // Keep AntiPad even when Regular is null (positive-plane clearance only).
    if (clear > 0.05 && clear >= regular - 1e-4) {
      writeCircle(lid, scope, clear, "3");
    }
    // 形定义中的每个外环独立落库，包络尺寸不参与热开窗投影。
    const t = src.thermalConnected && src.thermal;
    if (t) {
      writeGeom(lid, scope, { ...src, figType: 2, sourceFigType: 23,
        sizeXMm: src.thermalSizeXMm!, sizeYMm: src.thermalSizeYMm!,
        offsetXMm: t.x, offsetYMm: t.y, outline: [] }, "4");
      continue;
    }
    const thermal = Math.max(src.thermalSizeXMm ?? 0, src.thermalSizeYMm ?? 0);
    if (thermal > 0.01 && thermal < 5) {
      writeCircle(lid, scope, thermal, "4");
    }
  }
  // 工艺层沿用焊盘的形状编码，长圆、矩形及局部偏移不可简化为外径。
  const writeTech = (layerId:number, scope:string, source:AllegroPadLayer) =>
    writeGeom(layerId,scope,source,"1");
  for (const source of layers) {
    if (source.layerIndex === -1) writeTech(1000, "Solder_Top", source);
    else if (source.layerIndex === -2) writeTech(1001, "Solder_Bottom", source);
    else if (source.layerIndex === -3) writeTech(1002, "Paste_Top", source);
    else if (source.layerIndex === -4) writeTech(1003, "Paste_Bottom", source);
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
    const layers = via.layerGeometries ?? [];
    const stackId = ensureViaStack(ctx, cache, sizeMm, drillMm, from, to, layers);
    const net = resolveNetName(ctx.nets, via.netName);
    const viaId = ctx.edit.nextId("via", TableId.Via);
    // Square and circular pads share this centre with incident routes.
    // Quantize once before computing the bounding box so the stored position and
    // the spatial index describe exactly the same via on every conductor.
    const x = positionDbu(ctx.src.units, via.xMm);
    const y = positionDbu(ctx.src.units, via.yMm);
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
