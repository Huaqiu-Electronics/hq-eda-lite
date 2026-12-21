import type { AltiumBoard, AltiumComp, AltiumPad, AltiumRule, AltiumStackCu } from "../types.js";
import { remapUnusedMidToPhysical, shapeFlagsFor, useSmdRoundRect } from "../types.js";
import {
  altiumCopperIndex,
  isAltiumPastePadLayer,
  isAltiumSilkPadLayer,
  isAltiumSignalPadLayer,
  LayerType,
  mmToStore,
} from "../layers.js";
import { TableId, WriteCtx, resolveNetName } from "./context.js";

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

/** 焊盘缓存众数外扩（Pads6 mode=1 / ASCII CSE）；供 via/Fill 在无启用板规时对齐。 */
const padCachedExpandMemo = new WeakMap<AltiumBoard, [number | undefined, number | undefined]>();
export function padCachedExpandMm(board: AltiumBoard, solder: boolean): number {
  let memo = padCachedExpandMemo.get(board);
  if (!memo) {
    memo = [undefined, undefined];
    padCachedExpandMemo.set(board, memo);
  }
  const mi = solder ? 0 : 1;
  const hit = memo[mi];
  if (hit !== undefined) return hit;
  const v = padCachedExpandMmUncached(board, solder);
  memo[mi] = v;
  return v;
}

function padCachedExpandMmUncached(board: AltiumBoard, solder: boolean): number {
  const hist = new Map<number, number>();
  for (const p of board.pads) {
    const fromRule = solder ? p.solderFromRule : p.pasteFromRule;
    const v = solder ? p.solderExpMm : p.pasteExpMm;
    if (!fromRule || !(v > -1 + 1e-9)) continue;
    const k = Math.round(v * 1e6) / 1e6;
    hist.set(k, (hist.get(k) ?? 0) + 1);
  }
  let best = 0;
  let bestN = 0;
  for (const [v, n] of hist) {
    if (n > bestN) {
      bestN = n;
      best = v;
    }
  }
  return best;
}

/** 板级阻焊外扩：SCOPE=All 规则优先，否则 Pads6/CSE 缓存众数（AD030 仅 IsVia 规则）。 */
export function boardSolderExpandMm(board: AltiumBoard): number {
  if (hasScopeAllEnabledRule(board.rules, "SOLDERMASKEXPANSION")) {
    return ruleExpandMm(board.rules, "SOLDERMASKEXPANSION", "SolderMaskExpansion");
  }
  return padCachedExpandMm(board, true);
}

/**
 * Pad-level expansion.
 * `fromRule` 跟 Rules6；无启用板规时用 Pads6/CSE 缓存（AD075 mode=1 man=4mil）。
 * 手动值原样返回，含 0 与正好 −1 mm
 * （AD002 基准点/测试点 paste −1 → 开窗尺寸≤0，无锡膏；
 * AD001 测试点 pasteExp≈−padSize 同样无锡膏）。
 */
function padExpandMm(
  fromRule: boolean,
  padValue: number,
  rules: AltiumRule[],
  kind: string,
  preferName: string,
  boardCachedMm: number,
): number {
  if (!fromRule) return padValue;
  // 仅 SCOPE=All 才覆盖；纯 IsVia 规则留给 via，焊盘用 Pads6/CSE 缓存（AD019/030）。
  if (hasScopeAllEnabledRule(rules, kind)) return ruleExpandMm(rules, kind, preferName);
  // −1 = 本盘未写入缓存 → 板级 Pads6/CSE 众数（对齐 V5 AltiumPadWrite；AD030 器件 276 全盘 −1，金标 +0.1016）；
  // ≥0（含 0）为本盘 Pads6@90 / ASCII CSE。
  return padValue > -1 + 1e-9 ? padValue : boardCachedMm;
}

/**
 * 手画阻焊 Region（Altium 37/38）盖住焊盘 → 不开 pad 阻焊 flash（AD005 B Mask 防双重）。
 * - 焊盘中心须在手画框内（AD003 大盘勿被邻接小窗 AABB 误伤）。
 * - 大手画窗（AD004 安装区 ~5×5.7）仍要焊盘闪点；仅小窗（AD005 标记盘）替代 flash。
 */
function padCoveredByManualMask(src: AltiumBoard, pad: AltiumPad, bottom: boolean): boolean {
  const maskLayer = bottom ? 38 : 37;
  for (const r of src.regions) {
    if (r.altiumLayer !== maskLayer || r.pts.length < 3) continue;
    const xs = r.pts.map((p) => p.xMm);
    const ys = r.pts.map((p) => p.yMm);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    const regArea = (maxX - minX) * (maxY - minY);
    if (regArea > 8) continue;
    if (pad.xMm >= minX && pad.xMm <= maxX && pad.yMm >= minY && pad.yMm <= maxY) {
      return true;
    }
  }
  return false;
}

/** 1mil 装饰伴生盘：金标无 C0.0254 阻焊闪点（AD005 MP companion）。 */
function isTinyCompanionPad(pad: AltiumPad): boolean {
  return (
    Math.max(pad.sizeXMm, pad.sizeYMm) <= 0.0254 + 1e-6 &&
    pad.drillMm <= 1e-9
  );
}

function stackKey(
  pad: AltiumPad,
  skipTopMask: boolean,
  skipBotMask: boolean,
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
  // _ru0 = 导出勿按走线启发丢 mid（无 APAD6，或已有 _um 逐层标志）。
  // _ru1 = 启用 Remove Unused 但无 APAD6/um，导出按走线启发。
  // _um = 内层「已移除」位：仍写入 mid 几何供铺铜开窗；toGerbv 按位跳过暗闪
  //（AD024 安装孔：删 mid 几何会丢开窗 → In* file2_only≈5.1mm）。
  // APAD6 位全 0 仍走 _ru0（AD024：_ru1 会误删内层盘抬 XOR）。
  // `_um` 位序 = 物理铜序（remap AltiumLayer−1 → stack.copper；AD046 Mid 重排）。
  const umBits = remapUnusedMidToPhysical(pad.unusedMidRemoved, stackCu);
  const um =
    umBits && umBits.some(Boolean)
      ? `_um${umBits.map((v) => (v ? 1 : 0)).join("")}`
      : "";
  const ru = pad.removeUnusedPadShapes && !pad.unusedMidRemoved ? 1 : 0;
  const mb = pad.solderBotFromCuse
    ? `b${pad.solderExpBotMm.toFixed(4)}`
    : "";
  const tn = `${pad.tentSolder ? 1 : 0}${pad.tentSolderBot ? "b" : ""}`;
  const fh = pad.solderFromHoleEdge ? 1 : 0;
  const pl = pad.plated === false ? 0 : 1;
  const off =
    Math.abs(pad.holeOffsetXMm) > 1e-12 || Math.abs(pad.holeOffsetYMm) > 1e-12
      ? `_o${pad.holeOffsetXMm.toFixed(4)},${pad.holeOffsetYMm.toFixed(4)}`
      : "";
  const slotA =
    Math.abs(pad.slotAngleDeg) > 1e-9 ? `_slot${pad.slotAngleDeg}` : "";
  const sq = pad.slotRect ? "_sq1" : "";
  const midL = pad.sizeMidXByLayer
    ? `_ml${pad.sizeMidXByLayer.map((v, i) => (i ? (v ?? "").toString() : "")).join(",")}`
    : "";
  return `ad_${shapeTag}_${pad.sizeXMm.toFixed(4)}x${pad.sizeYMm.toFixed(4)}_t${pad.sizeTopXMm.toFixed(3)}x${pad.sizeTopYMm.toFixed(3)}_i${pad.sizeMidXMm.toFixed(3)}x${pad.sizeMidYMm.toFixed(3)}_b${pad.sizeBotXMm.toFixed(3)}x${pad.sizeBotYMm.toFixed(3)}_st${pad.shapeTop}sm${pad.shapeMid}sb${pad.shapeBot}_r${pad.cornerRMm.toFixed(4)}_d${pad.drillMm.toFixed(4)}_s${pad.slotLenMm.toFixed(4)}_m${pad.solderExpMm.toFixed(4)}${pad.solderFromRule ? "r" : "m"}${mb}_p${pad.pasteExpMm.toFixed(4)}${pad.pasteFromRule ? "r" : "m"}_${side}${pad.thruHole ? 1 : 0}_h${pad.holeOnlyPad ? 1 : 0}_pl${pl}_tn${tn}_fh${fh}_ru${ru}${um}${off}${slotA}${sq}${midL}_mt${skipTopMask ? 0 : 1}_mb${skipBotMask ? 0 : 1}`;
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
  return { x: x > 1e-9 ? x : y, y: y > 1e-9 ? y : x };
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
  const flags = shapeFlagsFor(shape, sx, sy, {
    // 显式 cornerPct（APAD6 alt=9 / CRPCT）通孔等边也 RR（AD058）。
    smdRoundRect: useSmdRoundRect(pad),
    cornerPct: pad.cornerPct,
  });
  // 按层 shape：Top/Bot 常为矩形方焊盘(R)，Mid 常为 ROUND→圆(C)（AD001 金标）。
  // 显式 CRPCT → roundrect；SHAPE=ROUND 无 cornerPct → oval/圆。
  const sized: AltiumPad = {
    ...pad,
    sizeXMm: sx,
    sizeYMm: sy,
    isCircle: flags.isCircle,
    isOval: flags.isOval,
    cornerRMm: flags.cornerRMm > 1e-9 ? flags.cornerRMm : pad.cornerRMm,
  };
  const octagon = shape === 3;
  const { gtype, shapeClass, cornerR } = octagon
    ? { gtype: 1, shapeClass: "octagon", cornerR: 0 }
    : padGeomTypes(sized);
  const w = mmToStore(Math.max(0, sx + 2 * expandMm));
  const h = mmToStore(Math.max(0, sy + 2 * expandMm));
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

function ensureStack(
  ctx: WriteCtx,
  cache: Map<string, string>,
  pad: AltiumPad,
): string {
  const tiny = isTinyCompanionPad(pad);
  const skipTopMask = tiny || padCoveredByManualMask(ctx.src, pad, false);
  const skipBotMask = tiny || padCoveredByManualMask(ctx.src, pad, true);
  const key = stackKey(pad, skipTopMask, skipBotMask, ctx.src.stack.copper);
  const hit = cache.get(key);
  if (hit) return hit;
  const copper = ctx.copper;
  const topCu = LayerType.Conductor1;
  const botCu = topCu + copper - 1;
  const onPasteLayer = isAltiumPastePadLayer(pad.altiumLayer);
  const onSilkLayer = isAltiumSilkPadLayer(pad.altiumLayer);
  const onBottomPaste = pad.altiumLayer === 36;
  const onBottomSilk = pad.altiumLayer === 34;
  const onBottom = pad.altiumLayer === 32;
  const smdCuIdx = !pad.thruHole && !onPasteLayer && !onSilkLayer
    ? altiumCopperIndex(pad.altiumLayer, copper, ctx.src.stack.copper)
    : -1;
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
      onPasteLayer ? pasteLayerId : onSilkLayer ? silkLayerId : pad.thruHole ? topCu : smdCu,
    ),
    layer_to_id: String(
      onPasteLayer ? pasteLayerId : onSilkLayer ? silkLayerId : pad.thruHole ? botCu : smdCu,
    ),
    number: pad.name,
    hole_rotation_deg: String(pad.slotAngleDeg || 0),
  });
  const stackNode = ctx.edit.addNode(stackId);

  // Altium LAYER=Top/Bottom Paste：正式锡膏焊盘，只写 Pastemask，不写铜/阻焊。
  if (onPasteLayer) {
    const pasteExp = padExpandMm(
      pad.pasteFromRule,
      pad.pasteExpMm,
      ctx.src.rules,
      "PASTEMASKEXPANSION",
      "PasteMaskExpansion",
      padCachedExpandMm(ctx.src, false),
    );
    const pasteSize = {
      x: pad.sizeXMm > 1e-9 ? pad.sizeXMm : pad.sizeTopXMm,
      y: pad.sizeYMm > 1e-9 ? pad.sizeYMm : pad.sizeTopYMm || pad.sizeXMm,
    };
    if (Math.min(pasteSize.x, pasteSize.y) + 2 * pasteExp > 1e-6) {
      appendPadGeom(
        ctx,
        stackNode,
        pad,
        pasteLayerId,
        onBottomPaste ? "Paste_Bottom" : "Paste_Top",
        pasteExp,
        pasteSize,
      );
    }
    cache.set(key, stackId);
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
    cache.set(key, stackId);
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
      if (midSz || pad.sizeMidXByLayer) {
        for (let i = 1; i < copper - 1; i++) {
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
      const midSz =
        copperSizeForScope(pad, "mid") ??
        copperSizeForScope(pad, "top") ?? {
          x: pad.sizeXMm,
          y: pad.sizeYMm,
        };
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
  const maskExpTop = padExpandMm(
    pad.solderFromRule,
    pad.solderExpMm,
    ctx.src.rules,
    "SOLDERMASKEXPANSION",
    "SolderMaskExpansion",
    padCachedExpandMm(ctx.src, true),
  );
  // CUSE+CSB：底阻焊可独立（含负扩张，AD008）；否则与顶面相同。
  const maskExpBot = pad.solderBotFromCuse ? pad.solderExpBotMm : maskExpTop;
  // AD001 器件孔（P6/J5）已是手动 exp=0.1016，无需再抬地板。
  // 跟规则的 holeOnly（含器件，AD006）金标开窗=2×规则 exp（≈0.1），勿强行 ≥4mil。
  const pasteExp = padExpandMm(
    pad.pasteFromRule,
    pad.pasteExpMm,
    ctx.src.rules,
    "PASTEMASKEXPANSION",
    "PasteMaskExpansion",
    padCachedExpandMm(ctx.src, false),
  );
  // 顶阻焊跟 Top 铜；top=0（如 X2）→ 开窗直径=2×exp（金标 Top 0.13）。
  // 底阻焊跟 Bot 铜（无则 Mid）；bot=mid=0 勿继承 top（AD063 安装孔底金标 C0.1=2×0.05，
  // 继承 top7.4 → C7.5 ×4 ≈177 mm²）。X2 bot=1.524 → 1.654=1.524+2×0.065。
  // holeOnly：铜尺寸为 0。手动外扩（AD001 角孔 3.2+2×0.075、器件孔 +4mil）跟 sizeX/Y；
  // 跟规则（自由 NPTH AD004、器件孔 AD006）基径 0 → 开窗=2×规则 exp≈0.1016。
  const holeOnlyZeroBase = pad.holeOnlyPad && pad.solderFromRule;
  let topMask = pad.holeOnlyPad
    ? !holeOnlyZeroBase
      ? { x: pad.sizeXMm, y: pad.sizeYMm }
      : { x: 0, y: 0 }
    : axisPair(pad.sizeTopXMm, pad.sizeTopYMm) ?? { x: 0, y: 0 };
  let botMask = pad.holeOnlyPad
    ? !holeOnlyZeroBase
      ? { x: pad.sizeXMm, y: pad.sizeYMm }
      : { x: 0, y: 0 }
    : axisPair(pad.sizeBotXMm, pad.sizeBotYMm) ??
      axisPair(pad.sizeMidXMm, pad.sizeMidYMm) ?? { x: 0, y: 0 };
  // FROMHOLEEDGE：基径=孔径（槽孔=槽长×孔径），再加外扩（AD014 3.45 铜→3.0 开窗）。
  if (pad.solderFromHoleEdge && pad.drillMm > 1e-9) {
    const hx = pad.slotLenMm > 1e-9 ? pad.slotLenMm : pad.drillMm;
    const hy = pad.drillMm;
    topMask = { x: hx, y: hy };
    botMask = { x: hx, y: hy };
  }
  // 底面 SMD 锡膏跟 Bot 铜（AD046 等清掉镜像 top 后勿再用 topMask→0 → 开窗缩成 2×exp）。
  const pasteSize = onBottom ? botMask : topMask;
  const pasteAlive =
    Math.min(pasteSize.x, pasteSize.y) + 2 * pasteExp > 1e-6;
  // Altium paste Gerber is SMD-only (AD001 Top Paste flashes ≈ SMD count).
  // Thru-hole pads get mask but not paste — matches KiCad wantsPaste(layers).
  // pasteExp 很负（如 −padSize）→ 无锡膏开窗（测试点 PP*）。
  // 手画阻焊 Region / 1mil companion：勿再出 pad flash（AD005 B Mask）。
  const tentBot = pad.tentSolder || pad.tentSolderBot;
  // 内层 SMD 无阻焊/锡膏 Gerber（AD046 Mid1 NetTie）。
  if (!onMidOnly) {
    if (onBottom) {
      if (!tentBot && !skipBotMask) {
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
      if (!pad.tentSolder && !skipTopMask) {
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
      if (pad.thruHole && !tentBot && !skipBotMask) {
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
  cache.set(key, stackId);
  return stackId;
}

/**
 * Pads6 hole_offset 在焊盘局部坐标。
 * SMD 无钻：偏移并入闪点（AD001 U5/SW3）。
 * PTH：孔心留在 LOCATION，铜/阻焊偏移写在 pad_geometry.offset_*（AD058）。
 */
function padFlashXy(pad: AltiumPad): { x: number; y: number } {
  let x = pad.xMm;
  let y = pad.yMm;
  if (pad.thruHole && pad.drillMm > 1e-9) return { x, y };
  const ox = pad.holeOffsetXMm || 0;
  const oy = pad.holeOffsetYMm || 0;
  if (Math.abs(ox) < 1e-12 && Math.abs(oy) < 1e-12) return { x, y };
  const rad = (pad.angleDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return { x: x + ox * c - oy * s, y: y + ox * s + oy * c };
}

function padToLocal(
  pad: AltiumPad,
  host: AltiumComp | null,
): { x: number; y: number; rot: number } {
  const flash = padFlashXy(pad);
  if (!host) {
    return { x: flash.x, y: flash.y, rot: pad.angleDeg };
  }
  const dx = flash.x - host.xMm;
  const dy = flash.y - host.yMm;
  const rad = (-host.angleDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const delta = pad.angleDeg - host.angleDeg;
  return {
    x: dx * c - dy * s,
    y: dx * s + dy * c,
    // 与 V5 pinAngle 一致：底面器件局部角取反，worldPinAngle 再按 is_mirrored 还原板角。
    rot: host.onBottom ? -delta : delta,
  };
}

export function writePads(ctx: WriteCtx, src: AltiumBoard): void {
  const stackCache = new Map<string, string>();
  const byComp = new Map<number, number[]>();
  let skippedNonSignal = 0;
  for (let i = 0; i < src.pads.length; i++) {
    const pad = src.pads[i]!;
    // Mechanical/Mask：不参与铜阻焊锡膏（AD008 Mech14 → 假 B.Paste/B.Mask）。
    // Paste(35/36) / Overlay(33/34) 正式例外（AD053 锡膏窗；AD100 丝印闪光条）。
    if (
      !isAltiumSignalPadLayer(pad.altiumLayer, src.copperCount, src.stack.copper) &&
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
      const stackId = ensureStack(ctx, stackCache, pad);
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
        raw_pin_obj: JSON.stringify({
          padstackName: stackId,
          widthMm: pad.sizeXMm,
          heightMm: pad.sizeYMm,
        }),
      });
      ctx.board.addNode(pinDefId, symNode);

      const net = resolveNetName(ctx.nets, pad.netName);
      // 铜层只看 pad.altiumLayer（1=Top / MidN / 32=Bottom）。勿用 host.onBottom：
      // 骑跨/straddle（如 AD024 PCIe）器件在 Bottom，但仍有 Top 金手指。
      const onBottom = pad.altiumLayer === 32;
      let from: number = topCu;
      let to: number = topCu;
      if (isAltiumPastePadLayer(pad.altiumLayer)) {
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
      `跳过非信号层焊盘 ${skippedNonSignal}（Mechanical/Mask 等，不写铜/阻焊/锡膏/丝印）`,
    );
  }
}