/**
 * Padstacks, symbols, and pins (AllegroStackJob + AllegroPadShape + AllegroPinWrite).
 * Copper and oversized mask FIG_SHAPE rings retain native line/arc records in pad_geometry_contour_segment.
 */

import { padContourDbu, placedPinDbu, positionDbu } from "./position.js";
import { LEGACY_OUTLINE_MAX, writePadGeometryContour } from "../../board/padContour.js";
import { LayerType } from "../../kicad/layers.js";
import { mmToStore } from "../layers.js";
import { emptyPt, type AllegroComp, type AllegroPad, type AllegroPadLayer, type AllegroPt } from "../types.js";
import { TableId, resolveNetName, type WriteCtx } from "./context.js";

const DEG = 0.017453292519943295;
const TWO_PI = Math.PI * 2;
const ARC_STEP = (10 * Math.PI) / 180;

function mapLocal(
  lx: number,
  ly: number,
  ox: number,
  oy: number,
  angleDeg: number,
  mirrorX: boolean,
): { x: number; y: number } {
  if (mirrorX) lx = -lx;
  const rad = angleDeg * DEG;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return { x: ox + lx * c - ly * s, y: oy + lx * s + ly * c };
}

/** Padstack 工艺槽：-1/-3=顶阻焊/钢网，-2/-4=底（Cadence TOP/BOTTOM 绝对面）。 */
function techSides(pad: AllegroPad): { top: boolean; bot: boolean } {
  let top = false;
  let bot = false;
  for (const layer of pad.layerGeometries) {
    if (layer.layerIndex === -1 || layer.layerIndex === -3) top = true;
    if (layer.layerIndex === -2 || layer.layerIndex === -4) bot = true;
  }
  return { top, bot };
}

/**
 * 同一封装内同时存在「仅顶工艺」与「仅底工艺」SMD → 双面金手指类封装。
 * 此时工艺槽表示板绝对面，不能再按器件 onBottom 把顶面栈镜像到 End。
 */
function dualSidedSmdFootprint(pads: readonly AllegroPad[]): boolean {
  let topOnly = false;
  let botOnly = false;
  for (const pad of pads) {
    if (pad.drillMm > 0.01) continue;
    const s = techSides(pad);
    if (s.top && !s.bot) topOnly = true;
    if (s.bot && !s.top) botOnly = true;
  }
  return topOnly && botOnly;
}

/**
 * SMD 铜皮落在板底？通孔 false。
 * 双面封装：仅底工艺→底、仅顶工艺→顶；单面底工艺栈→底；其余跟器件面。
 * 禁止用栈名 _BOT 启发（改认工艺槽）。
 */
function smdBoardBottom(
  pad: AllegroPad,
  placeOnBottom: boolean,
  siblings: readonly AllegroPad[],
): boolean {
  if (pad.drillMm > 0.01) return false;
  const s = techSides(pad);
  if (s.bot && !s.top) return true;
  if (dualSidedSmdFootprint(siblings) && s.top && !s.bot) return false;
  return placeOnBottom || !!pad.onBottom;
}

function bottomOnly(pad: AllegroPad): boolean {
  // 已按铜槽和放置解析的自由焊盘不再从工艺槽重选面别。
  if (pad.copperSideResolved) return !!pad.onBottom;
  let copperSlots = 0;
  for (const layer of pad.layerGeometries) {
    if (layer.layerIndex >= 0) copperSlots++;
  }
  if (copperSlots > 1) return false;
  // 底面单面铜 SMD：源 padstack 常只有 TOP 槽。必须单独成栈并映到 End，
  // 否则 PlacementTop 会吃进底面焊盘（样板 03：PLACE_TOP 多 ~400 flash，PLACE_BOT≈14 vs 金标~470）。
  // boardLevel MARK 与普通底面器件同一规则；通孔仍走多槽分支。
  // Component pins have already been projected. Never let a mask slot override the copper side.
  return pad.boardLevel ? smdBoardBottom(pad, !!pad.onBottom, [pad]) : pad.drillMm <= 0.01 && !!pad.onBottom;
}

function selectLayer(pad: AllegroPad, layerIndex: number): AllegroPadLayer {
  for (const layer of pad.layerGeometries) {
    if (layer.layerIndex === layerIndex) return layer;
  }
  return {
    layerIndex,
    sizeXMm: pad.sizeXMm,
    sizeYMm: pad.sizeYMm,
    figType: pad.figType,
    outline: [],
  };
}

/**
 * 交换栈的层槽，用于底面通孔以及局部 End 单铜栈的归一化。
 * 铜层 i ↔ copper-1-i，阻焊/钢网顶底对调。通孔仍跨全叠层，不改成单面盘。
 */
function reverseStackLayers(pad: AllegroPad, copper: number): AllegroPad {
  if (copper < 2) return pad;
  const last = copper - 1;
  return {
    ...pad,
    layerGeometries: pad.layerGeometries.map((layer) => {
      let layerIndex = layer.layerIndex;
      if (layerIndex >= 0 && layerIndex <= last) layerIndex = last - layerIndex;
      else if (layerIndex === -1) layerIndex = -2;
      else if (layerIndex === -2) layerIndex = -1;
      else if (layerIndex === -3) layerIndex = -4;
      else if (layerIndex === -4) layerIndex = -3;
      return { ...layer, layerIndex };
    }),
  };
}

/**
 * The 16.x and 17.2 single-slot 0x1c carries the starting copper index in the high byte. A component
 * instance reverses that local stack exactly once. Canonicalize an End-only
 * definition to Begin first so the writer can apply the resolved board side
 * to both copper and process layers without mutating the shared definition.
 */
function projectSingleSmd(pad: AllegroPad, copper: number, mirror: boolean): AllegroPad | undefined {
  if (pad.drillMm !== 0 || copper < 2) return;
  const slots = pad.layerGeometries.filter(g => g.layerIndex >= 0);
  if (slots.length !== 1 || !slots[0]!.figType) return;
  const index = slots[0]!.layerIndex;
  if (index !== 0 && index !== copper - 1) {
    // 有起层声明的单槽可以在内层。仅按放置反转一次，阻焊面不能覆盖物理铜层。
    if (!slots[0]!.singleCopperSlot || index < 0 || index >= copper) return;
    return { ...(mirror ? reverseStackLayers(pad,copper) : pad), onBottom:false, copperSideResolved:true };
  }
  const end = index === copper - 1;
  const local = end ? reverseStackLayers(pad, copper) : pad;
  return { ...local, onBottom: end !== mirror, copperSideResolved:true };
}

/** 引脚和焊盘栈使用同一个物理层。外层单面栈仍按已解析的放置面写入。 */
function pinLayer(pad: AllegroPad, bottom: number): number {
  if (pad.onBottom) return bottom;
  const slot = pad.layerGeometries.find(g => g.layerIndex >= 0);
  return pad.copperSideResolved && slot?.singleCopperSlot ? slot.layerIndex : 0;
}

function stackKeyOf(pad: AllegroPad): string {
  const name = pad.stackName.trim() || "default";
  const parts = pad.layerGeometries.map((layer) => {
    const ox =
      layer.outline.length >= 3
        ? (
            layer.outline.reduce((s, p) => s + p.xMm, 0) / layer.outline.length
          ).toFixed(3)
        : "0";
    const oy =
      layer.outline.length >= 3
        ? (
            layer.outline.reduce((s, p) => s + p.yMm, 0) / layer.outline.length
          ).toFixed(3)
        : "0";
    const cx = (layer.clearSizeXMm ?? 0).toFixed(4);
    const cy = (layer.clearSizeYMm ?? 0).toFixed(4);
    // 按落库 DBU 区分同名、等尺寸但锚点不同的焊盘层。
    const dx = mmToStore(layer.offsetXMm ?? 0);
    const dy = mmToStore(layer.offsetYMm ?? 0);
    const offset = dx || dy ? `:${dx},${dy}` : "";
    const t = layer.thermalConnected ? layer.thermal : undefined;
    const a = layer.antipadActive ? layer.antipad : undefined;
    const anti = a ? `:a${a.fig},${[a.w,a.h,a.x,a.y].map(mmToStore).join(",")}` : "";
    // 同名同外径的圆环仍可能使用不同内径。直接使用落库半径，避免小数格式截断。
    const ring = layer.holeOutline?.length
      ? ':annulus' + mmToStore(layer.outline[0]!.radiusMm) + ',' + mmToStore(layer.holeOutline[0]!.radiusMm)
      : "";
    const flash = layer.figType === 22 && layer.regularFlashName ? ":flash" + layer.thermal?.key : "";
    const connection = t ? `:t${t.key},${mmToStore(t.x)},${mmToStore(t.y)}` :
      layer.suppressRegular ? ":noRegular" : layer.regularRelief ? ":regularRelief" : flash;
    return `${layer.layerIndex}:${layer.figType}:${layer.sizeXMm.toFixed(4)}:${layer.sizeYMm.toFixed(4)}:c${cx}x${cy}@${ox},${oy}${offset}${connection}${anti}${ring}`;
  });
  const side = bottomOnly(pad) ? "_sideBot" : "";
  const film = pad.solderPadTop ? "_solderPadTop" : "";
  return `${name.toLowerCase()}_${pad.sizeXMm.toFixed(4)}x${pad.sizeYMm.toFixed(4)}_d${pad.drillMm.toFixed(4)}_c${pad.hasCopper ? 1 : 0}_k${pad.keepUnusedInternal ? 1 : 0}${side}${film}_l${parts.join(",")}`;
}

function sweepOf(a: AllegroPt, edge: AllegroPt): { a0: number; sweep: number } {
  const a0 = Math.atan2(a.yMm - edge.cyMm, a.xMm - edge.cxMm);
  const a1 = Math.atan2(edge.yMm - edge.cyMm, edge.xMm - edge.cxMm);
  let sweep = a1 - a0;
  if (edge.clockwise) {
    while (sweep > 0) sweep -= TWO_PI;
    if (sweep >= -1e-12) sweep = -TWO_PI;
  } else {
    while (sweep < 0) sweep += TWO_PI;
    if (sweep <= 1e-12) sweep = TWO_PI;
  }
  return { a0, sweep };
}

function sampleArc(ring: AllegroPt[], a: AllegroPt, edge: AllegroPt, includeEnd: boolean): void {
  // 金标 MACRO 从弧起点按 10° 步进，末段不足 10° 仍落到源终点。
  const { a0, sweep } = sweepOf(a, edge);
  const dir = sweep >= 0 ? 1 : -1;
  const span = Math.abs(sweep);
  for (let traveled = ARC_STEP; traveled < span - 1e-9; traveled += ARC_STEP) {
    const ang = a0 + dir * traveled;
    const mid = emptyPt();
    mid.xMm = edge.cxMm + edge.radiusMm * Math.cos(ang);
    mid.yMm = edge.cyMm + edge.radiusMm * Math.sin(ang);
    ring.push(mid);
  }
  if (includeEnd) ring.push(edge);
}

/** FIG_SHAPE → polyline vertices (arc edges sampled). Closing point is not repeated. */
export function tessellatePadOutline(outline: AllegroPt[]): AllegroPt[] {
  if (outline.length < 3) return [];
  let last = outline.length - 1;
  let closeEdge = emptyPt();
  let haveClose = false;
  const kDup = 1e-4;
  if (
    Math.abs(outline[0]!.xMm - outline[last]!.xMm) < kDup &&
    Math.abs(outline[0]!.yMm - outline[last]!.yMm) < kDup
  ) {
    closeEdge = outline[last]!;
    haveClose = true;
    last--;
  }
  const count = last + 1;
  if (count < 3) return [];
  const ring: AllegroPt[] = [outline[0]!];
  for (let i = 0; i < count; i++) {
    const a = outline[i]!;
    let edge: AllegroPt;
    if (i + 1 < count) edge = outline[i + 1]!;
    else if (haveClose) {
      edge = { ...closeEdge, xMm: outline[0]!.xMm, yMm: outline[0]!.yMm };
    } else edge = outline[0]!;
    const closing = i + 1 >= count;
    if (edge.isArc && edge.radiusMm > 0) sampleArc(ring, a, edge, !closing);
    else if (!closing) ring.push(edge);
  }
  return ring.length >= 3 ? ring : [];
}

function applyShape(source: AllegroPadLayer): {
  geometryType: number;
  shapeClass: string;
  width: number;
  height: number;
  diameter: number;
  corner: number;
  custom: boolean;
} {
  const width = mmToStore(source.sizeXMm);
  const height = mmToStore(source.sizeYMm);
  if (source.figType === 22 && source.outline.length >= 3) {
    return {
      geometryType: 5,
      shapeClass: "custom",
      width,
      height,
      diameter: 0,
      corner: 0,
      custom: true,
    };
  }
  const circle = Math.abs(source.sizeXMm - source.sizeYMm) < 1e-4;
  // 正多边形保留对边距与外接圆直径。两轴必须来自同一个等轴槽。
  if (source.figType === 3 && source.sizeXMm > 0 && source.sizeXMm === source.sizeYMm) {
    return { geometryType: 5, shapeClass: "octagon", width, height, corner: 0, custom: false,
      diameter: mmToStore(source.sizeXMm / Math.cos(Math.PI / 8)) };
  }
  if (source.figType === 2 || (source.figType === 0 && circle)) {
    return {
      geometryType: 2,
      shapeClass: "circle",
      width,
      height,
      diameter: mmToStore(source.sizeXMm),
      corner: 0,
      custom: false,
    };
  }
  if (source.figType === 11) {
    return {
      geometryType: 4,
      shapeClass: "oblong",
      width,
      height,
      diameter: 0,
      corner: mmToStore(Math.min(source.sizeXMm, source.sizeYMm) * 0.5),
      custom: false,
    };
  }
  if (source.figType === 22) {
    return {
      geometryType: 3,
      shapeClass: "roundrect",
      width,
      height,
      diameter: 0,
      corner: 0,
      custom: false,
    };
  }
  return {
    geometryType: 1,
    shapeClass: "rect",
    width,
    height,
    diameter: 0,
    corner: 0,
    custom: false,
  };
}

function ensureStack(
  ctx: WriteCtx,
  cache: Map<string, string>,
  pad: AllegroPad,
): string {
  const key = stackKeyOf(pad);
  const hit = cache.get(key);
  if (hit) return hit;
  const copper = ctx.copper;
  const top = 0;
  const bot = copper - 1;
  const thru = pad.drillMm > 0.01;
  const onBot = bottomOnly(pad);
  let stackLayer = 0;
  for (const layer of pad.layerGeometries) {
    if (layer.layerIndex >= 0) {
      stackLayer = layer.layerIndex;
      break;
    }
  }
  // 镜像不改变通孔贯穿的范围，首槽可能已翻转至底层。
  const fromId = onBot ? bot : thru ? top : top + stackLayer;
  const toId = onBot ? bot : thru ? bot : top + stackLayer;
  const sourceName = pad.stackName.trim();
  const stackId = ctx.edit.nextId("padstack_def", TableId.PadstackDef);
  ctx.edit.table("padstack_def").add({
    id: stackId,
    padstack_name: sourceName || key,
    definition_key: key,
    unit_name: "mm",
    object_type: thru ? "2" : "1",
    drill_type: thru ? "1" : "0",
    layer_from_id: String(fromId),
    layer_to_id: String(toId),
    // 正式落库：padstack 关闭未连接内层盘抑制。导出只读 usage_raw，不读 BRD。
    usage_raw: pad.keepUnusedInternal ? "keep_unused_internal" : "",
  });
  const stackNode = ctx.edit.addNode(stackId);
  const writeGeom = padGeometryWriter(ctx, stackNode, top, bot);
  let stackAntiX = 0;
  // 兼容缺少独立槽的普通层。
  let stackAntiY = 0;
  for (const layer of pad.layerGeometries) {
    if (layer.layerIndex < 0) continue;
    stackAntiX = Math.max(stackAntiX, layer.clearSizeXMm ?? 0);
    stackAntiY = Math.max(stackAntiY, layer.clearSizeYMm ?? 0);
  }
  const writeClearGeom = (
    layerId: number,
    scope: string,
    source: AllegroPadLayer,
  ) => {
    let cx = source.clearSizeXMm ?? 0;
    let cy = source.clearSizeYMm ?? 0;
    if (!(cx > 0.05) || !(cy > 0.05)) {
      cx = stackAntiX;
      cy = stackAntiY;
    }
    if (!(cx > 0.05) || !(cy > 0.05)) return;
    if (Math.max(cx, cy) < Math.max(source.sizeXMm, source.sizeYMm) - 1e-4) return;
    const clearLayer: AllegroPadLayer = {
      ...source,
      sizeXMm: cx,
      sizeYMm: cy,
      figType: Math.abs(cx - cy) < 1e-4 ? 2 : source.figType,
      outline: [],
    };
    writeGeom(layerId, scope, clearLayer, "3");
  };
  const writeThermalGeom = (
    layerId: number,
    scope: string,
    source: AllegroPadLayer,
  ) => {
    const tx = source.thermalSizeXMm ?? 0;
    const ty = source.thermalSizeYMm ?? 0;
    if (!source.thermalConnected && (!(tx > 0.01) || !(ty > 0.01) || tx >= 5 || ty >= 5)) return;
    const thermalLayer: AllegroPadLayer = {
      ...source,
      sizeXMm: tx,
      sizeYMm: ty,
      figType: 2,
      outline: [],
    };
    if (source.thermalConnected && source.thermal) {
      thermalLayer.sourceFigType = 23;
      thermalLayer.offsetXMm = source.thermal.x;
      thermalLayer.offsetYMm = source.thermal.y;
    }
    writeGeom(layerId, scope, thermalLayer, "4");
  };
  if (pad.layerGeometries.length) {
    // Only serialize layers present in the source; do not invent mask/paste from copper.
    for (const source of pad.layerGeometries) {
      const index = source.layerIndex;
      if (index >= 0 && index < copper && pad.hasCopper) {
        const boardIndex = onBot ? bot : top + index;
        // 铜片未声明 PIN 时，该层不写元件盘。过孔仍由 VIA CLASS 成员决定。
        if (ctx.src.filmPinByLayer?.[boardIndex] === false) continue;
        const scope = onBot
          ? "End"
          : index === 0
            ? "Begin"
            : index === copper - 1
              ? "End"
              : `Inner_${index}`;
        // 空普通槽没有尺寸。合法的微小铜盘保留源直径，不按最小显示宽度删除。
        const regular = Math.max(source.sizeXMm, source.sizeYMm);
        if (regular > 0 && !source.suppressRegular) {
          writeGeom(boardIndex, scope, source);
          // 与外层 PIN 共用实例变换和局部轮廓，装配层不参与铜区连通。
          if (ctx.src.assemblyPinLayers?.has(boardIndex)) {
            const front = boardIndex === top;
            writeGeom(front ? LayerType.AssemblyTop : LayerType.AssemblyBottom,
              front ? "Assembly_Top" : "Assembly_Bottom",source);
          }
          // 贴装层和装配层各有独立的图元归属。
          if (boardIndex === top) {
            writeGeom(LayerType.PlacementTop, "Placement_Top", source);
            if (pad.solderPadTop) writeGeom(9100, "SolderPad_Top", source);
            writeGeom(LayerType.PlacementAll, "Placement_All", source);
          } else if (boardIndex === bot) {
            writeGeom(LayerType.PlacementBottom, "Placement_Bottom", source);
            writeGeom(LayerType.PlacementAll, "Placement_All", source);
          }
        }
        const a = source.antipadActive ? source.antipad : undefined;
        if (source.regularRelief) {
          // 连通模式已在导入时消化，正式热槽沿用普通盘的长短轴和偏移。
          writeGeom(boardIndex, scope, source, "4");
        } else if (a) {
          // 异网负片开窗只保存本层源图形，避免把普通盘或其它层的尺寸套到该引脚。
          writeGeom(boardIndex, scope, { ...source, figType: a.fig, sourceFigType: a.fig,
            sizeXMm: a.w, sizeYMm: a.h, offsetXMm: a.x, offsetYMm: a.y, outline: [] }, "3");
        } else {
          writeClearGeom(boardIndex, scope, source);
          writeThermalGeom(boardIndex, scope, source);
        }
      } else if (index === -1) {
        // Padstack Soldermask_Top is the component side; bottom SMD → board bottom mask.
        writeGeom(
          onBot ? 1001 : 1000,
          onBot ? "Solder_Bottom" : "Solder_Top",
          source,
        );
      } else if (index === -2) {
        writeGeom(
          onBot ? 1000 : 1001,
          onBot ? "Solder_Top" : "Solder_Bottom",
          source,
        );
      } else if (index === -3) {
        writeGeom(
          onBot ? 1003 : 1002,
          onBot ? "Paste_Bottom" : "Paste_Top",
          source,
        );
      } else if (index === -4) {
        writeGeom(
          onBot ? 1002 : 1003,
          onBot ? "Paste_Top" : "Paste_Bottom",
          source,
        );
      }
    }
  } else if (pad.hasCopper) {
    const fallback = selectLayer(pad, 0);
    if (onBot) {
      writeGeom(bot, "End", fallback);
      writeGeom(LayerType.PlacementBottom, "Placement_Bottom", fallback);
      writeGeom(LayerType.PlacementAll, "Placement_All", fallback);
    } else {
      writeGeom(top, "Begin", fallback);
      writeGeom(LayerType.PlacementTop, "Placement_Top", fallback);
      writeGeom(LayerType.PlacementAll, "Placement_All", fallback);
    }
  }
  if (thru) {
    const did = ctx.edit.nextId("drill_geometry", TableId.DrillGeometry);
    ctx.edit.table("drill_geometry").add({
      id: did,
      drill_name: key,
      drill_type: "1",
      diameter_mm: String(mmToStore(pad.drillMm)),
    });
    ctx.edit.addNode(did, stackNode);
  }
  cache.set(key, stackId);
  return stackId;
}


export function writePads(ctx: WriteCtx): void {
  const copper = ctx.copper;
  const top = 0;
  const bot = copper - 1;
  const cache = new Map<string, string>();
  const byRef = new Map<string, AllegroPad[]>();
  for (const pad of ctx.src.pads) {
    const ref = pad.refdes.trim();
    if (!ref) continue;
    const list = byRef.get(ref);
    if (list) list.push(pad);
    else byRef.set(ref, [pad]);
  }
  const compByRef = new Map<string, AllegroComp>();
  for (const comp of ctx.src.comps) {
    const ref = comp.refdes.trim();
    if (ref) compByRef.set(ref, comp);
  }

  for (const comp of ctx.src.comps) {
    const ref = comp.refdes.trim();
    if (!ref) continue;
    const pads = byRef.get(ref) ?? [];
    const pkg = comp.packageName.trim() || `allegro_${ref}`;
    const symId = ctx.edit.nextId("symbol_def", TableId.SymbolDef);
    ctx.edit.table("symbol_def").add({
      id: symId,
      footprint_name: pkg,
      package_name: pkg,
      definition_key: `allegro_${ref}`,
    });
    const symNode = ctx.edit.addNode(symId);
    const pinDefIds: string[] = [];
    const placedPads: AllegroPad[] = [];
    const place = compByRef.get(ref) ?? comp;
    // 只有缺少明确的局部铜槽时才沿用原工艺层映射。
    const siblingPads = pads.filter(
      (p) => !(p.drillMm <= 0.01 && p.layerGeometries.length === 0),
    );
    for (const pad of pads) {
      // Null padstacks (Allegro regular slot below the copper floor) must not
      // become a default 0.5 mm flash. Gerber export invents that size when a
      // pin has no pad_geometry.
      if (pad.drillMm <= 0.01 && pad.layerGeometries.length === 0) continue;
      // Explicit copper slots take precedence over solder mask, paste and other pins.
      const placeBot = !!place.onBottom;
      const declared = ctx.src.segLayout16 || pad.layerGeometries[0]?.singleCopperSlot;
      const resolved = declared ? projectSingleSmd(pad, ctx.copper, placeBot) : undefined;
      const sided: AllegroPad = resolved ?? {
        ...pad,
        onBottom: pad.drillMm > 0.01 ? pad.onBottom : smdBoardBottom(pad, placeBot, siblingPads),
      };
      // 通孔保持跨层；底面器件只对调 padstack 层槽，避免 TOP/BOTTOM 盘径对调。
      const stacked =
        placeBot && sided.drillMm > 0.01 ? reverseStackLayers(sided, ctx.copper) : sided;
      placedPads.push(sided);
      const stackId = ensureStack(ctx, cache, stacked);
      const pinDefId = ctx.edit.nextId("symbol_pin_def", TableId.SymbolPinDef);
      ctx.edit.table("symbol_pin_def").add({
        id: pinDefId,
        padstack_def_id: stackId,
        pin_number: sided.number,
        pin_name: sided.number,
        loc_x_mm: String(mmToStore(sided.xMm)),
        loc_y_mm: String(mmToStore(sided.yMm)),
        rotation_deg: String(sided.angleDeg),
        // 镜像跟器件姿态；铜皮面已由 sided.onBottom / 工艺槽分开处理。
        is_mirrored: placeBot ? "1" : "0",
        is_mechanical: sided.isMechanical ? "1" : "0",
        padstack_object_type: sided.drillMm > 0 ? "2" : "1",
      });
      ctx.edit.addNode(pinDefId, symNode);
      pinDefIds.push(pinDefId);
    }
    const compId = ctx.edit.nextId("component_instance", TableId.ComponentInstance);
    ctx.edit.table("component_instance").add({
      id: compId,
      refdes: ref,
      instance_name: ref,
      package_name: comp.packageName.trim(),
      symbol_def_id: symId,
      x_mm: String(mmToStore(comp.xMm)),
      y_mm: String(mmToStore(comp.yMm)),
      angle_deg: String(comp.angleDeg),
      is_mirrored: comp.onBottom ? "1" : "0",
      layer_id: String(comp.onBottom ? bot : top),
      placed_flag: "1",
    });
    const compNode = ctx.edit.addNode(compId);
    ctx.stats.placeWritten++;
    const mirror = place.onBottom;
    for (let i = 0; i < placedPads.length; i++) {
      const pad = placedPads[i]!;
      // Quarter turns preserve integer source coordinates even when sin/cos leave a float residual.
      const onGrid = place.angleDeg % 90 === 0;
      const world = mapLocal(pad.xMm, pad.yMm, place.xMm, place.yMm, place.angleDeg, mirror);
      // 同定义的其它放置不能借用当前实例位置。
      const center=placedPinDbu(ctx.src.units,world,onGrid,
        place.key===pad.sourceInstKey ? pad.instanceCenterRaw : undefined);
      const thru = pad.drillMm > 0;
      const net = resolveNetName(ctx.nets, pad.netName);
      const pinId = ctx.edit.nextId("component_pin", TableId.ComponentPin);
      // 铜皮层：双面封装跟 sided.onBottom；单面仍跟器件镜像。
      const layer = pinLayer(pad, bot);
      ctx.edit.table("component_pin").add({
        id: pinId,
        symbol_pin_def_id: pinDefIds[i]!,
        net_id: String(net.id || 0),
        abs_x_mm: String(center.x),
        abs_y_mm: String(center.y),
        layer_from_id: String(thru ? top : layer),
        layer_to_id: String(thru ? bot : layer),
        is_mechanical: pad.isMechanical ? "1" : "0",
      });
      ctx.edit.addNode(pinId, compNode);
      ctx.stats.padWritten++;
    }
  }

  const freeSym = new Map<number, { sym: string; node: string }>();
  for (const pad of ctx.src.pads) {
    if (!pad.boardLevel) continue;
    if (pad.drillMm <= 0.01 && pad.layerGeometries.length === 0) continue;
    let bucket = freeSym.get(pad.sourceDefKey);
    if (!bucket) {
      const sourceName = pad.ownerName.trim() || `allegro_free_${pad.sourceDefKey}`;
      const symId = ctx.edit.nextId("symbol_def", TableId.SymbolDef);
      ctx.edit.table("symbol_def").add({
        id: symId,
        footprint_name: sourceName,
        package_name: sourceName,
        definition_key: `allegro_free_${pad.sourceDefKey}`,
      });
      bucket = { sym: symId, node: ctx.edit.addNode(symId) };
      freeSym.set(pad.sourceDefKey, bucket);
    }
    // 无位号放置已变换坐标及角度，铜槽和工艺槽仍需从源局部面投影一次。
    const declared = ctx.src.segLayout16 || pad.layerGeometries[0]?.singleCopperSlot;
    const projected = declared ? projectSingleSmd(pad, ctx.copper, !!pad.onBottom) : undefined;
    const stacked = projected ??
      (pad.onBottom && pad.drillMm > 0.01 ? reverseStackLayers(pad, ctx.copper) : pad);
    const stackId = ensureStack(ctx, cache, stacked);
    const pinDefId = ctx.edit.nextId("symbol_pin_def", TableId.SymbolPinDef);
    ctx.edit.table("symbol_pin_def").add({
      id: pinDefId,
      padstack_def_id: stackId,
      pin_number: pad.number,
      pin_name: pad.number,
      rotation_deg: String(pad.angleDeg),
      is_mirrored: pad.onBottom ? "1" : "0",
      is_mechanical: "1",
      padstack_object_type: pad.drillMm > 0 ? "2" : "1",
    });
    ctx.edit.addNode(pinDefId, bucket.node);
    const thru = pad.drillMm > 0;
    const pinId = ctx.edit.nextId("component_pin", TableId.ComponentPin);
    ctx.edit.table("component_pin").add({
      id: pinId,
      symbol_pin_def_id: pinDefId,
      abs_x_mm: String(positionDbu(ctx.src.units, pad.xMm)),
      abs_y_mm: String(positionDbu(ctx.src.units, pad.yMm)),
      layer_from_id: String(thru ? top : pinLayer(stacked, bot)),
      layer_to_id: String(thru ? bot : pinLayer(stacked, bot)),
      is_mechanical: "1",
    });
    ctx.edit.addNode(pinId);
    ctx.stats.padWritten++;
  }
}

/** 过孔与引脚共享局部几何、轮廓及对象树关联。 */
export function padGeometryWriter(ctx: WriteCtx, stackNode: string, top: number, bot: number) {
  return (
    layerId: number,
    scope: string,
    source: AllegroPadLayer,
    padUseType = "1",
  ) => {
    const shape = applyShape(source);
    const thermal = padUseType === "4" && source.thermalConnected ? source.thermal : undefined;
    if (thermal) {
      shape.geometryType = 5;
      shape.shapeClass = "custom";
      shape.diameter = 0;
    }
    const gid = ctx.edit.nextId("pad_geometry", TableId.PadGeometry);
    ctx.edit.table("pad_geometry").add({
      id: gid,
      layer_scope: scope,
      layer_id: String(layerId),
      pad_use_type: padUseType,
      figure_name: padUseType === "4" && source.regularRelief ? `allegro_relief_${source.figType}`
        : padUseType === "3" && source.antipadActive ? `allegro_antipad_${source.figType}`
        : source.sourceFigType && source.sourceFigType > 0
          ? `allegro_fig_${source.sourceFigType}`
          : "",
      geometry_type: String(shape.geometryType),
      shape_class: shape.shapeClass,
      ...(shape.shapeClass === "octagon" ? { polygon_side_count: "8" } : {}),
      width_mm: String(shape.width),
      height_mm: String(shape.height),
      diameter_mm: String(shape.diameter),
      corner_radius_mm: String(shape.corner),
      offset_x_mm: String(mmToStore(source.offsetXMm ?? 0)),
      offset_y_mm: String(mmToStore(source.offsetYMm ?? 0)),
      rotation_deg: "0",
    });
    ctx.edit.addNode(gid, stackNode);
    // 每个热符号子形是单独的外环。原生铜形的端点、圆心、半径只做一次 DBU 转换。
    const writeNativeRing = (ring: AllegroPt[], seq: number, type: 1 | 2 = 1) => {
      if (ring.length < 3) return;
      const first = ring[0]!, last = ring[ring.length - 1]!;
      const closed = padContourDbu(first.xMm) === padContourDbu(last.xMm) &&
        padContourDbu(first.yMm) === padContourDbu(last.yMm);
      const n = closed ? ring.length - 1 : ring.length;
      if (n < 3 && !ring[1]!.isArc && !last.isArc) return;
      const cid = ctx.edit.nextId("pad_geometry_contour", TableId.PadGeometryContour);
      ctx.edit.table("pad_geometry_contour").add({
        id: cid, pad_geometry_id: gid, contour_type: String(type), seq_no: String(seq),
      });
      // 闭合弧由显式尾点携带，只有隐式闭合时才从首点取弧属性。
      for (let i = 1; i <= n; i++) {
        const a = ring[i - 1]!, b = ring[i % ring.length]!;
        ctx.edit.table("pad_geometry_contour_segment").add({
          id: ctx.edit.nextId("pad_geometry_contour_segment", TableId.PadGeometryContourSegment),
          contour_id: cid, seq_no: String(i - 1), segment_type: b.isArc ? "2" : "1",
          x1: String(padContourDbu(a.xMm)), y1: String(padContourDbu(a.yMm)),
          x2: String(padContourDbu(b.xMm)), y2: String(padContourDbu(b.yMm)),
          cx: String(padContourDbu(b.cxMm)), cy: String(padContourDbu(b.cyMm)),
          radius: String(mmToStore(b.radiusMm)), clockwise: b.clockwise ? "1" : "0",
        });
      }
    };
    thermal?.rings.forEach((ring, i) => writeNativeRing(ring, i));
    if (shape.custom && padUseType === "1") {
      // 独立孔环必须和外环一同保存，不能采样成带径向接缝的单个轮廓。
      if (source.holeOutline || (layerId >= top && layerId <= bot)) {
        writeNativeRing(source.outline, 0);
        if (source.holeOutline) writeNativeRing(source.holeOutline, 1, 2);
        return;
      }
      // 在源精度下采样。可用 AM4 的开窗须先采样再量化，否则圆心舍入会移动宏顶点。
      const ring = tessellatePadOutline(source.outline);
      const mask = layerId === LayerType.SoldermaskTop || layerId === LayerType.SoldermaskBottom;
      // 超过光圈容量的阻焊开窗改用完整原生线弧，不能用采样所得的弦代替弧段。
      if (mask && ring.length > LEGACY_OUTLINE_MAX) {
        writeNativeRing(source.outline, 0);
        return;
      }
      if (ring.length >= 3) {
        writePadGeometryContour(
          ctx.edit,
          gid,
          ring.map((point) => ({ x: mmToStore(point.xMm), y: mmToStore(point.yMm) })),
        );
      }
    }
  };
}
