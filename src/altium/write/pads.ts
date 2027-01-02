import { padRuleMatches } from "./padRuleScope.js";
import { writeInnerContour } from "../innerPad.js";
import { openingKey, planeOpenings, writeOpenings } from "../planeContact.js";
import type { AltiumBoard, AltiumPad, AltiumRegion, AltiumRule, AltiumStackCu } from "../types.js";
import { remapUnusedMidToPhysical, shapeFlagsFor } from "../types.js";
import {
  altiumCopperIndex,
  isAltiumPastePadLayer,
  isAltiumSilkPadLayer,
  isAltiumSignalPadLayer,
  LayerType,
  mmToStore,
} from "../layers.js";
import { TableId, WriteCtx, resolveNetName } from "./context.js";
import { padFlashXy, padToLocal } from "./padPlacement.js";

/**
 * 板级 / 焊盘外扩：只取 SCOPE=All 的启用规则。
 * IsVia 等同名规则（AD019 `SolderMaskExpansion` gap=0.08）不得套到焊盘/Fill；
 * Via 走 `pickViaSolderMaskRule`。Altium PRIORITY 越小越高。
 */
export function ruleExpandMm(rules: AltiumRule[], kind: string, _preferName?: string): number {
  let byAll: AltiumRule | undefined;
  let allPri = Number.POSITIVE_INFINITY;
  const want = kind.toUpperCase();
  for (const rule of rules) {
    if (rule.kind.toUpperCase() !== want || !rule.enabled || !rule.scopeAll) continue;
    if (rule.priority < allPri) {
      allPri = rule.priority;
      byAll = rule;
    }
  }
  return byAll ? byAll.gapMm : 0;
}

export function hasEnabledRule(rules: AltiumRule[], kind: string): boolean {
  const want = kind.toUpperCase();
  return rules.some((r) => r.kind.toUpperCase() === want && r.enabled);
}

/** 是否存在 SCOPE=All 的启用规则（仅 IsVia 时不算板级外扩）。 */
export function hasScopeAllEnabledRule(rules: AltiumRule[], kind: string): boolean {
  const want = kind.toUpperCase();
  return rules.some((r) => r.kind.toUpperCase() === want && r.enabled && r.scopeAll);
}

/** 图形只继承全板规则，不从其他对象推导。 */
export function boardSolderExpandMm(board: AltiumBoard): number {
  return ruleExpandMm(board.rules, "SOLDERMASKEXPANSION");
}

// 仅在焊盘上应用能完整解析且命中的工艺作用域。
function padExpansion(board: AltiumBoard, pad: AltiumPad, solder: boolean) {
  const stored = solder ? pad.solderExpMm : pad.pasteExpMm;
  const local = { mm: stored, fromHole: solder && pad.solderFromHoleEdge,
    top: !solder && pad.thPasteTop, bottom: !solder && pad.thPasteBot };
  if (!(solder ? pad.solderFromRule : pad.pasteFromRule)) return local;
  const kind = solder ? "SOLDERMASKEXPANSION" : "PASTEMASKEXPANSION";
  let selected: AltiumRule | undefined;
  for (const rule of board.rules) {
    if (!rule.enabled || rule.kind.toUpperCase() !== kind) continue;
    if (selected && rule.priority >= selected.priority) continue;
    if (!rule.scopeAll && !padRuleMatches(board, pad, rule.scope1)) continue;
    selected = rule;
  }
  // 命中的阻焊规则同时决定单边增量和基准，不能混用焊盘的手动孔边标志。
  if (!selected) return local;
  if (solder) return { ...local, mm: selected.gapMm, fromHole: !!selected.solderFromHole };
  const gap = selected.pastePercent ? pasteAreaGap(pad.sizeXMm, pad.sizeYMm, selected.pastePercent) : 0;
  return { mm: selected.gapMm + gap, fromHole: false, top: selected.thPasteTop, bottom: selected.thPasteBot };
}

/** 等距改变两轴，解 (w + 2g)(h + 2g) = wh(1 + p/100)，收缩至零时取消开窗。 */
export function pasteAreaGap(w: number, h: number, percent: number) {
  if (percent <= -100) return -Math.min(w, h) / 2;
  return (Math.sqrt((w - h) ** 2 + 4 * w * h * (1 + percent / 100)) - w - h) / 4;
}

function solderLayer(id: number) {
  if (id === 37) return LayerType.SoldermaskTop;
  if (id === 38) return LayerType.SoldermaskBottom;
  return undefined;
}

function stackKey(
  pad: AltiumPad,
  stackCu: readonly AltiumStackCu[],
): string {
  const shapeTag = pad.isCircle
    ? "circ"
    : pad.isOval
      ? "oval"
      : pad.cornerRMm > 1e-9
        ? "rrect"
        : "rect";
  const side =
    pad.altiumLayer === 36
      ? "pb"
      : pad.altiumLayer === 35
        ? "pt"
        : pad.altiumLayer === 34
          ? "sb"
          : pad.altiumLayer === 33
            ? "st"
            : pad.altiumLayer === 32
              ? "b"
              : "t";
  // 将源层号映射为物理顺序。仅显式 REMOVEDPADS 位禁止闪盘，缺省时保留。
  const umBits = remapUnusedMidToPhysical(pad.unusedMidRemoved, stackCu);
  const um =
    umBits && umBits.some(Boolean)
      ? `_um${umBits.map((v) => (v ? 1 : 0)).join("")}`
      : "";
  const mb = pad.solderBotFromCuse
    ? `b${pad.solderExpBotMm.toFixed(6)}`
    : "";
  const tn = `${pad.tentSolderTop ? 1 : 0}${pad.tentSolderBot ? "b" : ""}`;
  const fh = pad.solderFromHoleEdge ? 1 : 0;
  const pl = pad.plated === false ? 0 : 1;
  const off =
    Math.abs(pad.holeOffsetXMm) > 1e-12 || Math.abs(pad.holeOffsetYMm) > 1e-12
      ? `_o${pad.holeOffsetXMm.toFixed(6)},${pad.holeOffsetYMm.toFixed(6)}`
      : "";
  const slotA =
    Math.abs(pad.slotAngleDeg) > 1e-9 ? `_slot${pad.slotAngleDeg}` : "";
  const sq = pad.slotRect ? "_sq1" : "";
  const midL = pad.sizeMidXByLayer
    ? `_ml${pad.sizeMidXByLayer.map((v, i) => (i ? (v ?? "").toString() : "")).join(",")}`
    : "";
  // 分层尺寸按 DBU 精度入键，不能把相差一个制造网格的两个轴合并。
  return `ad_${shapeTag}_${pad.sizeXMm.toFixed(6)}x${pad.sizeYMm.toFixed(6)}_t${pad.sizeTopXMm.toFixed(6)}x${pad.sizeTopYMm.toFixed(6)}_i${pad.sizeMidXMm.toFixed(6)}x${pad.sizeMidYMm.toFixed(6)}_b${pad.sizeBotXMm.toFixed(6)}x${pad.sizeBotYMm.toFixed(6)}_st${pad.shapeTop}sm${pad.shapeMid}sb${pad.shapeBot}_r${pad.cornerRMm.toFixed(6)}_d${pad.drillMm.toFixed(6)}_s${pad.slotLenMm.toFixed(6)}_m${pad.solderExpMm.toFixed(6)}${pad.solderFromRule ? "r" : "m"}${mb}_p${pad.pasteExpMm.toFixed(6)}${pad.pasteFromRule ? "r" : "m"}_${side}${pad.thruHole ? 1 : 0}_h${pad.holeOnlyPad ? 1 : 0}_pl${pl}_tn${tn}_fh${fh}${um}${off}${slotA}${sq}${midL}`;
}

function padGeomTypes(pad: AltiumPad): {
  gtype: number;
  shapeClass: string;
  cornerR: number;
} {
  if (pad.isCircle) {
    return { gtype: 2, shapeClass: "circle", cornerR: 0 };
  }
  // Pads6 top_shape：1=ROUND（等边→圆；不等边→oval/胶囊，对齐金标 O）
  // 2=矩形（含宽高不等也必须 rect，禁止按尺寸差猜 oval）
  // 3=八边形：由 appendPadGeom 按层 shape 写 shape_class=octagon。
  if (pad.isOval) {
    return { gtype: 4, shapeClass: "oval", cornerR: 0 };
  }
  if (pad.cornerRMm > 1e-9) {
    return {
      gtype: 3,
      shapeClass: "roundrect",
      cornerR: pad.cornerRMm,
    };
  }
  return { gtype: 1, shapeClass: "rect", cornerR: 0 };
}

function axisPair(x: number, y: number): { x: number; y: number } | null {
  if (x <= 1e-9 && y <= 1e-9) return null;
  // 已解析的零轴不是缺省轴。外扩后两轴都为正才有实际制造面。
  return { x, y };
}

/**
 * 分层铜尺寸：0 = 该层无铜（金标不闪），勿回退到 top。
 * AD063 安装孔 Top=7.4 / Mid=Bot=0 → 底铜多 C7.4（~137 mm²）即此回退所致。
 * 无分层时解析侧已把 XSIZE 写入 top/mid/bot，此处不必再继承。
 */
function copperSizeForScope(
  pad: AltiumPad,
  scope: "top" | "mid" | "bot",
): { x: number; y: number } | null {
  if (scope === "top") return axisPair(pad.sizeTopXMm, pad.sizeTopYMm);
  if (scope === "mid") return axisPair(pad.sizeMidXMm, pad.sizeMidYMm);
  return axisPair(pad.sizeBotXMm, pad.sizeBotYMm);
}

// 单层内焊盘的实体和负片定义共用同一局部尺寸。
function innerLandSize(pad: AltiumPad) {
  return copperSizeForScope(pad, "mid") ?? copperSizeForScope(pad, "top") ??
    { x: pad.sizeXMm, y: pad.sizeYMm };
}

/** 物理内层 → Altium Mid 序号尺寸；无逐层表则回退 MIDXSIZE。 */
function copperSizeForInnerPhys(
  pad: AltiumPad,
  physIdx: number,
  stackCu: readonly { altiumIndex: number }[],
): { x: number; y: number } | null {
  const alt = stackCu[physIdx]?.altiumIndex;
  if (alt != null && alt >= 2 && alt <= 31 && pad.sizeMidXByLayer) {
    const midN = alt - 1;
    const x = pad.sizeMidXByLayer[midN];
    const y = pad.sizeMidYByLayer?.[midN];
    if (x != null || y != null) {
      return axisPair(
        x ?? pad.sizeMidXMm,
        y ?? (x != null && x > 1e-9 ? x : pad.sizeMidYMm),
      );
    }
  }
  return copperSizeForScope(pad, "mid");
}

function appendPadGeom(
  ctx: WriteCtx,
  stackNode: string,
  pad: AltiumPad,
  layerId: number,
  scope: string,
  expandMm: number,
  sizeOverride?: { x: number; y: number },
  shapeOverride?: number,
): void {
  const sx = sizeOverride?.x ?? pad.sizeXMm;
  const sy = sizeOverride?.y ?? pad.sizeYMm;
  const shape = shapeOverride ?? pad.shapeTop;
  // 铜盘与同侧开窗从同一个层定义取圆角，先按本层短边求半径，再外扩。
  let cornerPct = pad.cornerPct;
  if (pad.layerCorners) {
    if (scope.startsWith("Inner_")) cornerPct = pad.layerCorners.mid;
    else if (scope === "End" || scope === "Solder_Bottom" || scope === "Paste_Bottom")
      cornerPct = pad.layerCorners.bottom;
  }
  const flags = shapeFlagsFor(shape, sx, sy, { smdRoundRect: cornerPct != null, cornerPct });
  const sized: AltiumPad = {
    ...pad,
    sizeXMm: sx,
    sizeYMm: sy,
    isCircle: flags.isCircle,
    isOval: flags.isOval,
    cornerRMm: flags.cornerRMm,
  };
  const octagon = shape === 3;
  const { gtype, shapeClass, cornerR } = octagon
    ? { gtype: 1, shapeClass: "octagon", cornerR: 0 }
    : padGeomTypes(sized);
  const w = mmToStore(Math.max(0, sx + 2 * expandMm));
  const h = mmToStore(Math.max(0, sy + 2 * expandMm));
  if (w <= 0 || h <= 0) return;
  const gid = ctx.edit.nextId("pad_geometry", TableId.PadGeometry);
  // PTH：孔在 LOCATION，铜/阻焊按局部 hole_offset 闪（pinGeometry 再旋到板坐标）。
  const pthOff =
    pad.thruHole && pad.drillMm > 1e-9
      ? { x: pad.holeOffsetXMm || 0, y: pad.holeOffsetYMm || 0 }
      : { x: 0, y: 0 };
  ctx.edit.table("pad_geometry").add({
    id: gid,
    layer_scope: scope,
    layer_id: String(layerId),
    // pinGeometry 只消费 pad_use_type=1；阻焊/锡膏外扩后仍须为 1，否则 Gerber 无开窗。
    pad_use_type: "1",
    geometry_type: String(gtype),
    shape_class: shapeClass,
    width_mm: String(w),
    height_mm: String(h),
    diameter_mm: gtype === 2 ? String(w) : "0",
    corner_radius_mm:
      gtype === 3 ? String(mmToStore(Math.max(0, cornerR + expandMm))) : "0",
    offset_x_mm: String(mmToStore(pthOff.x)),
    offset_y_mm: String(mmToStore(pthOff.y)),
    rotation_deg: "0",
  });
  ctx.edit.addNode(gid, stackNode);
}

/** 区域制造层的显式声明优先，缺声明才从同面所属 Pad 取值。 */
export function ownedRegionModes(region: AltiumRegion, owner?: AltiumPad) {
  const same = owner?.altiumLayer === region.altiumLayer;
  const bottom = region.altiumLayer === 32;
  const mask = region.solderMaskExpMode == null && same && !(owner.solderFromHoleEdge && owner.thruHole) &&
    !(bottom ? owner.tentSolderBot : owner.tentSolderTop)
    ? (bottom && owner.solderBotFromCuse ? owner.solderExpBotMm : owner.solderExpMm) : undefined;
  const paste = region.pasteMaskExpMode == null && same ? owner.pasteExpMm : undefined;
  return { mask, paste };
}

type RegionLayers = { top: boolean; bottom: boolean; paste: boolean };

/** 自定义区域取代同一焊盘同一工艺层的基础闪光，其他面和钻孔保持不变。 */
function regionLayers(src: AltiumBoard) {
  const result = new Map<number, RegionLayers>();
  for (const r of src.regions) {
    if (r.padIndex == null || r.keepout || r.boardCutout || r.kind !== 0 || r.polyIndex >= 0 ||
        r.pts.length < 3 || (r.altiumLayer !== 1 && r.altiumLayer !== 32)) continue;
    const pad = src.pads[r.padIndex];
    if (!pad || (pad.altiumLayer !== r.altiumLayer && pad.altiumLayer !== 74)) continue;
    const { mask, paste } = ownedRegionModes(r, pad);
    const layers = result.get(r.padIndex) ?? { top: false, bottom: false, paste: false };
    if (r.solderMaskExpMode || mask != null) layers[r.altiumLayer === 1 ? "top" : "bottom"] = true;
    if (r.pasteMaskExpMode || paste != null) layers.paste = true;
    result.set(r.padIndex, layers);
  }
  return result;
}

function ensureStack(
  ctx: WriteCtx,
  cache: Map<string, string>,
  pad: AltiumPad,
  regions?: RegionLayers,
): string {
  const copper = ctx.copper;
  const topCu = LayerType.Conductor1;
  const botCu = topCu + copper - 1;
  const smdCuIdx = !pad.thruHole && !isAltiumPastePadLayer(pad.altiumLayer) && !isAltiumSilkPadLayer(pad.altiumLayer)
    ? altiumCopperIndex(pad.altiumLayer, copper, ctx.src.stack.copper)
    : -1;
  const openings = solderLayer(pad.altiumLayer) == null && pad.thruHole
    ? planeOpenings(ctx.src, pad.planeContact, pad.netName, pad.drillMm, topCu, botCu, pad.slotLenMm, pad.slotRect) : [];
  // 直接放在物理内电层的无孔焊盘定义负片开窗本身，不参与钻孔避空规则。
  if (smdCuIdx > 0 && smdCuIdx < copper - 1 && ctx.src.stack.copper[smdCuIdx]?.isPlane &&
      pad.drillMm === 0 && pad.slotLenMm === 0) {
    const size = innerLandSize(pad);
    const shape = pad.shapeMid || pad.shapeTop;
    const w = mmToStore(size.x), h = mmToStore(size.y);
    // 只发布可精确编码的圆、长圆和直角矩形，旋转留给引脚实例。
    if (w > 0 && h > 0 && (shape === 1 || (shape === 2 && !pad.cornerRMm))) {
      openings.push({ layer: topCu + smdCuIdx, diameter: Math.min(w, h),
        inner: 0, gap: 0, span: w - h, rect: shape === 2 });
    }
  }
  const maskLayer = solderLayer(pad.altiumLayer);
  // 工艺层自身就是开窗尺寸。其它焊盘先求值再复用，避免相同铜盘共享不同开窗。
  const { mm: maskExpTop, fromHole } = maskLayer == null
    ? padExpansion(ctx.src, pad, true) : { mm: 0, fromHole: false };
  const onPasteLayer = isAltiumPastePadLayer(pad.altiumLayer);
  const paste = maskLayer == null && !onPasteLayer ? padExpansion(ctx.src, pad, false) : undefined;
  const pasteExp = paste?.mm ?? 0;
  // 栈缓存要区分由区域负责的工艺层，防止同尺寸普通焊盘丢失开窗。
  // 独立工艺层必须参与分栈，避免相同尺寸的普通焊盘复用自定义盘栈。
  const maskLayers = pad.customMaskLayers;
  const owned = maskLayers ? "_spm" + [...maskLayers].sort().join("_") : "";
  const variant = owned + (regions?.top ? "_rt" : "") + (regions?.bottom ? "_rb" : "") +
    (regions?.paste ? "_rp" : "") +
    (pad.thruHole && paste?.top ? "_pt" : "") + (pad.thruHole && paste?.bottom ? "_pb" : "") +
    (pad.innerContours ? "_contour" + Array.from(pad.innerContours.values(), r => r.source).join("_") : "");
  const base = stackKey({ ...pad, solderExpMm: maskExpTop, solderFromHoleEdge: fromHole, pasteExpMm: pasteExp },
    ctx.src.stack.copper) + (maskLayer == null ? "" : "_solder" + maskLayer) + variant;
  // 层圆角仅参与本次导入的栈去重，导出直接读取 pad_geometry。
  const corners = pad.layerCorners
    ? [pad.cornerPct, pad.layerCorners.mid, pad.layerCorners.bottom].map(v => v ?? -1).join(",")
    : "";
  const cacheKey = base + openingKey(openings) + (corners ? "_cr" + corners : "");
  const hit = cache.get(cacheKey);
  if (hit) return hit;
  const key = openings.length || corners ? base + "_p" + cache.size : base;
  const onSilkLayer = isAltiumSilkPadLayer(pad.altiumLayer);
  const onBottomPaste = pad.altiumLayer === 36;
  const onBottomSilk = pad.altiumLayer === 34;
  const onBottom = pad.altiumLayer === 32;
  const onMidOnly = smdCuIdx > 0 && smdCuIdx < copper - 1;
  const smdCu = onMidOnly
    ? topCu + smdCuIdx
    : onBottom
      ? botCu
      : topCu;
  const pasteLayerId = onBottomPaste
    ? LayerType.PastemaskBottom
    : LayerType.PastemaskTop;
  const silkLayerId = onBottomSilk ? LayerType.SilkBottom : LayerType.SilkTop;
  const stackId = ctx.edit.nextId("padstack_def", TableId.PadstackDef);
  ctx.edit.table("padstack_def").add({
    id: stackId,
    padstack_name: key,
    definition_key: key,
    unit_name: "mm",
    object_type: pad.thruHole ? "2" : "1",
    // drill_type=2：NonPlated（与 pinGeometry holePlated / PadIsPlated 同源）。
    drill_type:
      pad.thruHole && pad.drillMm > 0
        ? pad.plated === false
          ? "2"
          : "1"
        : "0",
    // Paste/Overlay 层 Pad：只挂锡膏/丝印（AD053 / AD100）。
    layer_from_id: String(
      maskLayer ?? (onPasteLayer ? pasteLayerId : onSilkLayer ? silkLayerId : pad.thruHole ? topCu : smdCu),
    ),
    layer_to_id: String(
      maskLayer ?? (onPasteLayer ? pasteLayerId : onSilkLayer ? silkLayerId : pad.thruHole ? botCu : smdCu),
    ),
    number: pad.name,
    hole_rotation_deg: String(pad.slotAngleDeg || 0),
  });
  const stackNode = ctx.edit.addNode(stackId);
  writeOpenings(ctx, stackNode, topCu, openings);

  // 阻焊层的独立焊盘只生成指定面的正式几何，禁止重复应用铜盘外扩。
  if (maskLayer != null) {
    appendPadGeom(ctx, stackNode, pad, maskLayer,
      pad.altiumLayer === 38 ? "Solder_Bottom" : "Solder_Top", 0,
      { x: pad.sizeXMm, y: pad.sizeYMm });
    cache.set(cacheKey, stackId);
    return stackId;
  }
  if (onPasteLayer) {
    const pasteSize = {
      x: pad.sizeXMm > 1e-9 ? pad.sizeXMm : pad.sizeTopXMm,
      y: pad.sizeYMm > 1e-9 ? pad.sizeYMm : pad.sizeTopYMm || pad.sizeXMm,
    };
    // 钢网层独立焊盘是成品开窗，不再套用铜盘的固定或百分比外扩。
    if (Math.min(pasteSize.x, pasteSize.y) > 0) {
      appendPadGeom(ctx, stackNode, pad, pasteLayerId, onBottomPaste ? "Paste_Bottom" : "Paste_Top", 0, pasteSize);
    }
    cache.set(cacheKey, stackId);
    return stackId;
  }

  // Altium LAYER=Top/Bottom Overlay：丝印闪光盘，只写 Silk，不写铜/阻焊/锡膏。
  if (onSilkLayer) {
    const silkSize = {
      x: pad.sizeXMm > 1e-9 ? pad.sizeXMm : pad.sizeTopXMm,
      y: pad.sizeYMm > 1e-9 ? pad.sizeYMm : pad.sizeTopYMm || pad.sizeXMm,
    };
    if (Math.min(silkSize.x, silkSize.y) > 1e-6) {
      appendPadGeom(
        ctx,
        stackNode,
        pad,
        silkLayerId,
        onBottomSilk ? "Silk_Bottom" : "Silk_Top",
        0,
        silkSize,
      );
    }
    cache.set(cacheKey, stackId);
    return stackId;
  }

  // holeOnlyPad：各层铜尺寸均为 0 → 只出阻焊+钻孔。
  // 否则按 Top/Mid/Bot 分层尺寸+shape；内层按 unused-pad 掩码跳过无连线层。
  if (!pad.holeOnlyPad) {
    if (pad.thruHole) {
      const topSz = copperSizeForScope(pad, "top");
      const midSz = copperSizeForScope(pad, "mid");
      const botSz = copperSizeForScope(pad, "bot");
      if (topSz) appendPadGeom(ctx, stackNode, pad, topCu, "Begin", 0, topSz, pad.shapeTop);
      // mid 几何始终写入：铺铜把 pad 当障碍开窗；unusedMidRemoved 只影响导出暗闪（_um）。
      if (midSz || pad.sizeMidXByLayer || pad.innerContours) {
        for (let i = 1; i < copper - 1; i++) {
          const inner = pad.innerContours?.get(i);
          if (inner) {
            writeInnerContour(ctx, stackNode, topCu+i, i, inner.points);
            continue;
          }
          const layerMid = copperSizeForInnerPhys(pad, i, ctx.src.stack.copper);
          if (!layerMid) continue;
          appendPadGeom(
            ctx,
            stackNode,
            pad,
            topCu + i,
            `Inner_${i}`,
            0,
            layerMid,
            pad.shapeMid,
          );
        }
      }
      if (botCu !== topCu && botSz) {
        appendPadGeom(ctx, stackNode, pad, botCu, "End", 0, botSz, pad.shapeBot);
      }
    } else if (onMidOnly) {
      // SMD LAYER=MIDn：只写该物理内层（AD046 NetTie Mid1；无 Top/Mask/Paste）。
      const midSz = innerLandSize(pad);
      appendPadGeom(
        ctx,
        stackNode,
        pad,
        smdCu,
        `Inner_${smdCuIdx}`,
        0,
        midSz,
        pad.shapeMid || pad.shapeTop,
      );
    } else if (onBottom) {
      const botSz = copperSizeForScope(pad, "bot") ?? copperSizeForScope(pad, "top");
      if (botSz) {
        appendPadGeom(
          ctx,
          stackNode,
          pad,
          botCu,
          "End",
          0,
          botSz,
          pad.shapeBot || pad.shapeTop,
        );
      }
    } else {
      const topSz = copperSizeForScope(pad, "top");
      if (topSz) appendPadGeom(ctx, stackNode, pad, topCu, "Begin", 0, topSz, pad.shapeTop);
    }
  }

  const maskScopeTop = "Solder_Top";
  const maskScopeBot = "Solder_Bottom";
  // CUSE+CSB：底阻焊可独立（含负扩张，AD008）；否则与顶面相同。
  const maskExpBot = pad.solderBotFromCuse ? pad.solderExpBotMm : maskExpTop;
  // 顶阻焊跟 Top 铜；top=0（如 X2）→ 开窗直径=2×exp（金标 Top 0.13）。
  // 通孔焊盘的底面双轴为零表示该面没有铜盘。按零基径外扩，内层尺寸不参与开窗。
  // 贴片焊盘的缺省尺寸与原有锡膏规则保持一致，按孔边外扩的设置仍优先。
  // 纯孔的钻孔尺寸不属于铜盘。手动和规则外扩都只有 FROMHOLEEDGE 才使用孔径。
  // 负尺寸和零尺寸的外扩结果不同。先保留每轴的有符号基准，再判断开窗是否有面积。
  const holeBase = (x: number, y: number) => ({ x: Math.min(0, x), y: Math.min(0, y) });
  let topMask = pad.holeOnlyPad
    ? holeBase(pad.sizeTopXMm, pad.sizeTopYMm)
    : axisPair(pad.sizeTopXMm, pad.sizeTopYMm) ?? { x: 0, y: 0 };
  const emptyBottom = pad.thruHole && pad.sizeBotXMm === 0 && pad.sizeBotYMm === 0;
  let botMask = pad.holeOnlyPad || emptyBottom
    ? holeBase(pad.sizeBotXMm, pad.sizeBotYMm)
    : axisPair(pad.sizeBotXMm, pad.sizeBotYMm) ??
      axisPair(pad.sizeMidXMm, pad.sizeMidYMm) ?? { x: 0, y: 0 };
  // 锡膏按各面铜盘计算，必须在阻焊改用孔径之前取尺寸。
  const pasteSize = onBottom ? botMask : topMask;
  if (pad.thruHole && !pad.holeOnlyPad && !regions?.paste && !onMidOnly) {
    if (!maskLayers?.has(35) && paste?.top && mmToStore(Math.min(topMask.x, topMask.y) + 2 * pasteExp) > 0) {
      appendPadGeom(ctx, stackNode, pad, LayerType.PastemaskTop, "Paste_Top", pasteExp, topMask, pad.shapeTop);
    }
    if (!maskLayers?.has(36) && paste?.bottom && mmToStore(Math.min(botMask.x, botMask.y) + 2 * pasteExp) > 0) {
      appendPadGeom(ctx, stackNode, pad, LayerType.PastemaskBottom, "Paste_Bottom", pasteExp, botMask,
        pad.shapeBot || pad.shapeTop);
    }
  }
  // FROMHOLEEDGE 仅改变阻焊基径（槽孔用槽长和孔径）。
  // 多层焊盘可以没有钻孔。按孔边外扩时零孔径是有效基准；无孔贴片仍按自身轮廓。
  if (fromHole && pad.thruHole) {
    const hx = pad.slotLenMm > 1e-9 ? pad.slotLenMm : pad.drillMm;
    const hy = pad.drillMm;
    topMask = { x: hx, y: hy };
    botMask = { x: hx, y: hy };
  }
  const pasteAlive = !regions?.paste && !maskLayers?.has(onBottom ? 36 : 35) &&
    Math.min(pasteSize.x, pasteSize.y) + 2 * pasteExp > 1e-6;
  // pasteExp 很负（如 −padSize）→ 无锡膏开窗（测试点 PP*）。
  // 独立阻焊区域和盘开窗各自贡献正片。仅按盘的盖油标志与外扩后的实际尺寸决定开窗。
  const topOpen = !maskLayers?.has(37) && !regions?.top && !pad.tentSolderTop && mmToStore(Math.min(topMask.x, topMask.y) + 2 * maskExpTop) > 0;
  const botOpen = !maskLayers?.has(38) && !regions?.bottom && !pad.tentSolderBot &&
    mmToStore(Math.min(botMask.x, botMask.y) + 2 * maskExpBot) > 0;
  // 内层 SMD 无阻焊/锡膏 Gerber（AD046 Mid1 NetTie）。
  if (!onMidOnly) {
    if (onBottom) {
      if (botOpen) {
        appendPadGeom(
          ctx,
          stackNode,
          pad,
          LayerType.SoldermaskBottom,
          maskScopeBot,
          maskExpBot,
          botMask,
          pad.shapeBot || pad.shapeTop,
        );
      }
      if (!pad.thruHole && !pad.holeOnlyPad && pasteAlive) {
        appendPadGeom(
          ctx,
          stackNode,
          pad,
          LayerType.PastemaskBottom,
          "Paste_Bottom",
          pasteExp,
          pasteSize,
          pad.shapeBot || pad.shapeTop,
        );
      }
    } else {
      if (topOpen) {
        appendPadGeom(
          ctx,
          stackNode,
          pad,
          LayerType.SoldermaskTop,
          maskScopeTop,
          maskExpTop,
          topMask,
          pad.shapeTop,
        );
      }
      if (!pad.thruHole && !pad.holeOnlyPad && pasteAlive) {
        appendPadGeom(
          ctx,
          stackNode,
          pad,
          LayerType.PastemaskTop,
          "Paste_Top",
          pasteExp,
          pasteSize,
          pad.shapeTop,
        );
      }
      if (pad.thruHole && botOpen) {
        appendPadGeom(
          ctx,
          stackNode,
          pad,
          LayerType.SoldermaskBottom,
          maskScopeBot,
          maskExpBot,
          botMask,
          pad.shapeBot || pad.shapeTop,
        );
      }
    }
  }

  if (pad.thruHole && pad.drillMm > 0) {
    const did = ctx.edit.nextId("drill_geometry", TableId.DrillGeometry);
    // 圆孔：drill_type 1=PTH、2=NPTH（pinGeometry holePlated / PadIsPlated）。
    // 槽孔：仍写 2 表示外形槽；pinGeometry 对有 slot_* 的强制 plated（KiCad 槽语义）。
    const roundDrillType = pad.plated === false ? "2" : "1";
    if (pad.slotLenMm > 1e-9) {
      ctx.edit.table("drill_geometry").add({
        id: did,
        drill_name: key,
        drill_type: "2",
        diameter_mm: String(mmToStore(pad.drillMm)),
        slot_width_mm: String(mmToStore(pad.slotLenMm)),
        slot_height_mm: String(mmToStore(pad.drillMm)),
        shape_name: pad.slotRect ? "rect" : "oval",
      });
    } else {
      ctx.edit.table("drill_geometry").add({
        id: did,
        drill_name: key,
        drill_type: roundDrillType,
        diameter_mm: String(mmToStore(pad.drillMm)),
      });
    }
    ctx.edit.addNode(did, stackNode);
  }
  cache.set(cacheKey, stackId);
  return stackId;
}
export function writePads(ctx: WriteCtx, src: AltiumBoard): void {
  const stackCache = new Map<string, string>();
  const custom = regionLayers(src);
  const byComp = new Map<number, number[]>();
  let skippedNonSignal = 0;
  for (let i = 0; i < src.pads.length; i++) {
    const pad = src.pads[i]!;
    // 机械层焊盘不生成铜、阻焊或锡膏图形。
    // Paste(35/36) / Overlay(33/34) 正式例外（AD053 锡膏窗；AD100 丝印闪光条）。
    if (
      !isAltiumSignalPadLayer(pad.altiumLayer, src.copperCount, src.stack.copper) &&
      solderLayer(pad.altiumLayer) == null &&
      !isAltiumPastePadLayer(pad.altiumLayer) &&
      !isAltiumSilkPadLayer(pad.altiumLayer)
    ) {
      skippedNonSignal++;
      continue;
    }
    let ci = pad.compIndex;
    if (ci < 0 || ci >= src.comps.length) ci = -1;
    if (!byComp.has(ci)) byComp.set(ci, []);
    byComp.get(ci)!.push(i);
  }

  let freeCompId = "";
  let freeCompNode = "";
  if (byComp.has(-1)) {
    freeCompId = ctx.board.nextId("component_instance", TableId.ComponentInstance);
    ctx.board.table("component_instance").add({
      id: freeCompId,
      refdes: "*AD_PADS*",
      instance_name: "*AD_PADS*",
      package_name: "AD_FREE_PADS",
      symbol_def_id: "0",
      com_def_id: "0",
      x_mm: "0",
      y_mm: "0",
      angle_deg: "0",
      is_mirrored: "0",
      layer_id: String(LayerType.Conductor1),
      placed_flag: "1",
    });
    freeCompNode = ctx.board.addNode(freeCompId);
    ctx.stats.placeWritten++;
  }

  const topCu: number = LayerType.Conductor1;
  const botCu: number = topCu + ctx.copper - 1;

  // Logos and mechanical components can have a footprint but no electrical pads.
  // Append them so existing definitions and pad IDs keep their allocation order.
  for (const ci of ctx.compIdByIndex.keys()) {
    if (!byComp.has(ci)) byComp.set(ci, []);
  }
  for (const [ci, padIdxs] of byComp) {
    let compId = ci < 0 ? freeCompId : ctx.compIdByIndex.get(ci);
    let parentNode = ci < 0 ? freeCompNode : ctx.compNodeByIndex.get(ci);
    if (!compId || !parentNode) continue;

    const host = ci >= 0 && ci < src.comps.length ? src.comps[ci]! : null;
    const symName =
      ci < 0 ? "AD_FREE_PADS" : `AD_${host?.refdes || ci}`;
    const packageName =
      ci < 0 ? symName : host?.pattern?.trim() || symName;

    const symId = ctx.board.nextId("symbol_def", TableId.SymbolDef);
    ctx.board.table("symbol_def").add({
      id: symId,
      footprint_name: packageName,
      package_name: packageName,
      definition_key: symName,
    });
    const symNode = ctx.board.addNode(symId);
    if (ci >= 0) {
      const row = ctx.board
        .rows("component_instance")
        .find((r) => r.id === compId);
      if (row) row.symbol_def_id = symId;
    } else {
      const row = ctx.board
        .rows("component_instance")
        .find((r) => r.id === freeCompId);
      if (row) row.symbol_def_id = symId;
    }

    for (const pi of padIdxs) {
      const pad = src.pads[pi]!;
      const stackId = ensureStack(ctx, stackCache, pad, custom.get(pi));
      // 引脚只引用正式焊盘栈。各层外形和尺寸由 pad_geometry 保存。
      const local = padToLocal(pad, host);
      const pinDefId = ctx.board.nextId("symbol_pin_def", TableId.SymbolPinDef);
      ctx.board.table("symbol_pin_def").add({
        id: pinDefId,
        padstack_def_id: stackId,
        pin_number: pad.name,
        pin_name: pad.name,
        loc_x_mm: String(mmToStore(local.x)),
        loc_y_mm: String(mmToStore(local.y)),
        rotation_deg: String(local.rot),
        padstack_object_type: pad.thruHole ? "2" : "1",
      });
      ctx.board.addNode(pinDefId, symNode);

      const net = resolveNetName(ctx.nets, pad.netName);
      // 铜层只看 pad.altiumLayer（1=Top / MidN / 32=Bottom）。勿用 host.onBottom：
      // 骑跨/straddle（如 AD024 PCIe）器件在 Bottom，但仍有 Top 金手指。
      const onBottom = pad.altiumLayer === 32;
      let from: number = topCu;
      let to: number = topCu;
      const maskLayer = solderLayer(pad.altiumLayer);
      if (maskLayer != null) {
        from = to = maskLayer;
      } else if (isAltiumPastePadLayer(pad.altiumLayer)) {
        from =
          pad.altiumLayer === 36
            ? LayerType.PastemaskBottom
            : LayerType.PastemaskTop;
        to = from;
      } else if (isAltiumSilkPadLayer(pad.altiumLayer)) {
        from =
          pad.altiumLayer === 34 ? LayerType.SilkBottom : LayerType.SilkTop;
        to = from;
      } else if (pad.thruHole) {
        from = topCu;
        to = botCu;
      } else {
        const cuIdx = altiumCopperIndex(
          pad.altiumLayer,
          ctx.copper,
          src.stack.copper,
        );
        if (cuIdx >= 0) {
          from = topCu + cuIdx;
          to = from;
        } else if (onBottom) {
          from = botCu;
          to = botCu;
        }
      }
      const flash = padFlashXy(pad);
      const pinId = ctx.board.nextId("component_pin", TableId.ComponentPin);
      ctx.board.table("component_pin").add({
        id: pinId,
        symbol_pin_def_id: pinDefId,
        net_id: String(net.id || 0),
        abs_x_mm: String(mmToStore(flash.x)),
        abs_y_mm: String(mmToStore(flash.y)),
        layer_from_id: String(from),
        layer_to_id: String(to),
      });
      ctx.board.addNode(pinId, parentNode);
      ctx.stats.padWritten++;
    }
  }
  if (skippedNonSignal > 0) {
    ctx.stats.notes.push(
      `跳过非信号层焊盘 ${skippedNonSignal}（Mechanical 等，不写铜/阻焊/锡膏/丝印）`,
    );
  }
}