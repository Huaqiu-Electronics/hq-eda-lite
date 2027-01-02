import { emitAnnularPad, emitLargePadRegion } from "./gerbvPadRegion";
import { thermalRegions } from "./gerbvThermal";
import { cellNum } from "../../orm";
import { copperSpan, normalizeCopperLayerId } from "../board/layerSpan";
import { footprintViaId } from "../board/footprintVias";
import { selectPlaneClearance, selectPlaneConnect, type PlaneObjCtx } from "./altiumPlaneScope";
import {
  benchMark,
  dbuMm,
  mm,
  MASK_LAYER_TOP,
  MASK_LAYER_BOTTOM,
} from "./gerbvCommon";
import type { GerbvSession } from "./gerbvSession";
import type { GerbvCopperState } from "./gerbvCopperPours";
import type { GerbvPadState } from "./gerbvPadState";

export type GerbvPinRenderOpts = {
  skipLayers?: ReadonlySet<number>;
  onlyLayers?: ReadonlySet<number>;
  skipDrills?: boolean;
};

/** 按导入的 padstack 绘制元件引脚及通孔钻孔。 */
export function renderGerbvPins(
  context: GerbvSession & GerbvCopperState & GerbvPadState,
  opts?: GerbvPinRenderOpts,
) {
  const skipLayers = opts?.skipLayers;
  const onlyLayers = opts?.onlyLayers;
  const skipDrills = !!opts?.skipDrills;
  const allowPadLayer = (lid: number) =>
    (!onlyLayers || onlyLayers.has(lid)) && !skipLayers?.has(lid);
  const {
    proj,
    pins,
    copperOrder,
    altiumPadstacks,
    altiumNegPlaneIds,
    netNameById,
    planeNetClasses,
    altiumPlaneRules,
    planeConnectMode,
    planeClrForPad,
    altiumPlaneReliefPadAirgapMm,
    altiumPlaneReliefPadConductorMm,
    altiumPlaneReliefPadEntries,
    ensure,
    altiumPlaneReliefPadExpansionMm,
    emitPlaneThermal,
    emitPlaneThermalOval,
    emitPlaneClearFlash,
    planeLayerIds,
    planeAllowsDarkNet,
    planeNegLayerIds,
    plotNegClearMm,
    unusedMidByStack,
    outerCopperKeys,
    fromKicad,
    viaSuppressLayerIds,
    pourIslandsByLayer,
    dynamicSuppressLayerIds,
    allegroKeepUnusedInternal,
    suppressConnected,
    flashPadOntoImage,
    maskAsPoly,
    drillForSpan,
  } = context;
  // Allegro 的 PIN 与 VIA 由各自的正式开关控制。导入已决定过孔层槽时仍需执行 PIN 的 YES。
  const suppressedPins = context.exportProfile.vendor === "allegro" ? context.pinSuppressLayerIds : viaSuppressLayerIds;
  // 组合焊盘可由无孔铜盘和同心的独立金属化孔组成。按工程 DBU、网络和
  // 过孔实际起止层查找孔壁。只为无孔盘查一次索引，过孔不与自身形成连接。
  let barrels: Map<string, number> | undefined;
  function onBarrel(layer: string, net: string, x: number, y: number, diameter: number) {
    if (!(Number(net) > 0 && diameter > 0)) return false;
    if (!barrels) {
      barrels = new Map();
      for (const via of proj.rows("via")) {
        const drill = pins.holes.get(via.padstackdef_id);
        if (!drill || drill <= 0 || !pins.holePlated.get(via.padstackdef_id)) continue;
        const from = normalizeCopperLayerId(via.layer_from_id), to = normalizeCopperLayerId(via.layer_to_id);
        if (!copperOrder.includes(from) || !copperOrder.includes(to)) continue;
        const key = [via.net_id, cellNum(via, "x_mm"), cellNum(via, "y_mm")].join("/");
        for (const lid of copperSpan(copperOrder, from, to)) {
          const slot = lid + "/" + key;
          barrels.set(slot, Math.min(drill, barrels.get(slot) ?? Infinity));
        }
      }
    }
    // 圆形孔壁完全位于同心铜盘内时才有连续的接触环。
    return (barrels.get([layer, net, x, y].join("/")) ?? Infinity) < diameter;
  }
  const renderThermal = thermalRegions(proj);
  // 信号层负片只消费导入时已逐实例确定的开窗槽。
  const renderResolved = context.exportProfile.vendor === "allegro" && planeNegLayerIds.size
    ? thermalRegions(proj, false, true) : undefined;
  // 负片层普通盘为空时，金标仍按本层避让槽暗闪。pinGeometry 只收集普通盘，这里补上缺席层。
  const antipadOnlyByStack = new Map<string, Array<{ lid: number; w: number; h: number }>>();
  if (context.exportProfile.vendor === "allegro" && planeNegLayerIds.size) {
    const nodes = proj.rows("object_node");
    const objects = new Map(nodes.map((n) => [n.id, n.object_id]));
    const parent = new Map(nodes.map((n) => [n.object_id, objects.get(n.parent_node_id)]));
    const regular = new Set<string>();
    const antis: Array<{ stack: string; lid: number; w: number; h: number }> = [];
    for (const g of proj.rows("pad_geometry")) {
      const use = Number(g.pad_use_type);
      if (use !== 1 && use !== 3) continue;
      const stack = parent.get(g.id);
      if (!stack) continue;
      const lid = Number(normalizeCopperLayerId(g.layer_id));
      if (!planeNegLayerIds.has(lid)) continue;
      const w = Number(g.width_mm) || 0;
      const h = Number(g.height_mm) || 0;
      if (!(w > 0) || !(h > 0)) continue;
      if (use === 1) regular.add(`${stack}/${lid}`);
      else antis.push({ stack, lid, w, h });
    }
    for (const anti of antis) {
      if (regular.has(`${anti.stack}/${anti.lid}`)) continue;
      const list = antipadOnlyByStack.get(anti.stack) ?? [];
      list.push({ lid: anti.lid, w: anti.w, h: anti.h });
      antipadOnlyByStack.set(anti.stack, list);
    }
  }
  let { tBench } = context;
  for (const row of proj.rows("component_pin")) {
    const {
      pads,
      hole,
      holeX,
      holeY,
      plated,
      def,
      owner,
      slot,
      slotW,
      slotH,
      slotRect,
      isKicad,
      drillAngle,
    } = pins.projectPin(row);
    if (owner && Number(owner.placed_flag) === 0) continue;
    // 同源 padstack 铜圆角：mask roundrect 半径应为 copper_r+margin。
    const copperRoundRect = pads.find(
      (c) =>
        (c.shape === "roundrect" || c.shape === "rounded_rectangle") &&
        copperOrder.includes(normalizeCopperLayerId(c.layer)) &&
        Number(c.radius) >= 0,
    );
    const fromAltium = altiumPadstacks.has(String(def?.padstack_def_id || ""));
    const copperPad = pads.find((c) =>
      copperOrder.includes(normalizeCopperLayerId(c.layer)),
    );
    const pinXmm = mm(
      typeof holeX === "number" ? holeX : cellNum(row, "abs_x_mm"),
    );
    const pinYmm = mm(
      typeof holeY === "number" ? holeY : cellNum(row, "abs_y_mm"),
    );
    const pinNet = String(row.net_id ?? "");
    // 钻孔盘栈的两个端盘取自实际铜面。零尺寸端面没有几何，孔跨越的板层
    // 与铜盘跨越的板层可以不同。按物理层序求首尾，不能使用投影数组顺序。
    let firstLand = copperOrder.length, lastLand = -1;
    if (fromAltium && context.midCopper && hole > 0) {
      for (const q of pads) {
        if (!(q.w > 0 && q.h > 0)) continue;
        const index = copperOrder.indexOf(normalizeCopperLayerId(q.layer));
        if (index < 0) continue;
        firstLand = Math.min(firstLand, index);
        lastLand = Math.max(lastLand, index);
      }
    }
    for (const p of pads) {
      // Zero-size / null Allegro pads (no conductor slot) must not plot.
      if (!(Number(p.w) > 0) || !(Number(p.h) > 0)) continue;
      // Plane layers: pour (+ clear antipad) runs first; dark pad flash after
      // restores the copper island only when pad net ∈ layer pour nets.
      // 焊盘外径≤钻孔：仅 NPTH/非镀通环形铜可跳过；PTH（如 084 RJ1 size=drill）
      // KiCad 仍 flash 铜盘。阻焊/锡膏开窗仍保留。
      const layerKey = normalizeCopperLayerId(p.layer);
      const padLid = Number(p.layer);
      if (!allowPadLayer(padLid)) continue;
      // PIN 负片的正式几何仅由独立暗底工序清除一次。
      if (padLid === 9100 && context.exportProfile.vendor === "allegro") continue;
      // Altium Internal Plane 负片开窗：hole+2×PlaneClearance（圆）或 pad+2×clr（异形）。
      // PlaneConnect 连通模式：Direct 同网免开窗；Relief 同网发 4-spoke 热焊盘；
      // 异网 / NoConnect 整圆（异形）清铜。
      if (altiumNegPlaneIds.has(padLid) && fromAltium) {
        // 开窗已按实际物理层建栈，板级规则不能覆盖局部连接结论。
        // 无孔开窗随该层焊盘实例定位、旋转，钻孔开窗仍以孔中心和槽轴为准。
        const land = hole <= 0;
        if (renderThermal(ensure(padLid), String(def?.padstack_def_id), padLid,
          land ? Number(p.x) : pinXmm * 1e6, land ? Number(p.y) : pinYmm * 1e6,
          land ? Number(p.angle) || 0 : slot ? drillAngle : 0, false, true)) continue;
        // AD098/100 原生负片平面不为无孔跨层 Pad 出开窗。
        // component_pin 的层范围可为空；用正式 padstack 分层盘定义判断跨层。
        if (hole <= 0 && new Set(
          pads.filter((c) => copperOrder.includes(normalizeCopperLayerId(c.layer)))
            .map((c) => normalizeCopperLayerId(c.layer)),
        ).size > 1) continue;
        const holeMm = hole > 0 ? dbuMm(hole) : 0;
        const pw = mm(Number(p.w));
        const ph = mm(Number(p.h));
        // 金标负片开窗在孔心（AD058 孔 −83.2,50.2 / 铜 −83.0,50.0）；SMD 仍用盘心。
        const flashX =
          hole > 0
            ? pinXmm
            : Number.isFinite(Number(p.x))
              ? mm(Number(p.x))
              : pinXmm;
        const flashY =
          hole > 0
            ? pinYmm
            : Number.isFinite(Number(p.y))
              ? mm(Number(p.y))
              : pinYmm;
        const planeAng = hole > 0 ? drillAngle : Number(p.angle) || 0;
        // Scoped 平面规则：按对象求值 SCOPE1EXPRESSION（首条命中即生效；无命中回退板级）。
        // PadXSize_* 用真实分层盘径（Top/Mid1/Bottom），勿用平面层盘径近似（会误命中
        // 「顶/中/底三面同径」类规则，如 AD013 PlaneClearance_Via 16mil 9mil）。
        const layerSizeOf = (key: string | undefined): number | undefined => {
          if (!key) return undefined;
          const pd = pads.find((c) => normalizeCopperLayerId(c.layer) === key);
          return pd ? mm(Math.max(Number(pd.w), Number(pd.h))) : undefined;
        };
        const padCtx: PlaneObjCtx = {
          kind: "pad",
          netName: netNameById.get(String(pinNet || "")) || "",
          netClassNames: planeNetClasses(pinNet),
          holeMm,
          padMm: Math.max(pw, ph),
          padTopMm: layerSizeOf(copperOrder[0]),
          padMid1Mm: layerSizeOf(copperOrder[1]),
          padBotMm: layerSizeOf(copperOrder[copperOrder.length - 1]),
          plated: !!plated,
          refdes: String((owner as { refdes?: string } | undefined)?.refdes ?? ""),
          packageName: String(
            (owner as { package_name?: string } | undefined)?.package_name ?? "",
          ),
        };
        const connSel = selectPlaneConnect(altiumPlaneRules, padCtx);
        const mode = planeConnectMode(
          padLid,
          pinNet,
          "pad",
          connSel?.style,
          flashX,
          flashY,
        );
        if (mode === "skip") continue;
        const clr = selectPlaneClearance(altiumPlaneRules, padCtx) ?? planeClrForPad;
        if (!(clr > 1e-9)) continue;
        const reliefAir =
          connSel?.airgapMm && connSel.airgapMm > 1e-9
            ? connSel.airgapMm
            : altiumPlaneReliefPadAirgapMm;
        const reliefCond =
          connSel?.conductorMm && connSel.conductorMm > 1e-9
            ? connSel.conductorMm
            : altiumPlaneReliefPadConductorMm;
        const reliefEntries =
          connSel?.entries && connSel.entries >= 1
            ? Math.round(connSel.entries)
            : altiumPlaneReliefPadEntries;
        const img = ensure(padLid);
        // 槽孔正式尺寸（drill_geometry.slot_*）；平面开窗按槽而非铜盘（AD009 金标 O）。
        const slotWm =
          typeof slotW === "number" && slotW > 0 ? mm(slotW) : 0;
        const slotHm =
          typeof slotH === "number" && slotH > 0 ? mm(slotH) : 0;
        const hasSlot = slotWm > 1e-9 && slotHm > 1e-9;
        const ovalPad = Math.abs(pw - ph) > 0.05;
        if (
          mode === "thermal" &&
          reliefCond > 1e-9 &&
          reliefAir > 1e-9 &&
          !hasSlot &&
          holeMm > 1e-9
        ) {
          // 圆孔 Relief（含椭圆铜盘+圆孔，金标走 THD 非 THOVALD；AD074 4.8×4.5）。
          // OD=hole+2×(RELIEFEXPANSION+RELIEFAIRGAP)。无孔 SMD 不走 THD（走下方盘+2×clr R/C）。
          const reliefExp =
            connSel?.expansionMm && connSel.expansionMm > 1e-9
              ? connSel.expansionMm
              : altiumPlaneReliefPadExpansionMm;
          const outerDiam = holeMm + 2 * (reliefExp + reliefAir);
          if (!(outerDiam > 1e-9)) continue;
          emitPlaneThermal(
            img,
            flashX,
            flashY,
            outerDiam,
            reliefAir,
            reliefCond,
            reliefEntries,
          );
        } else if (
          mode === "thermal" &&
          reliefCond > 1e-9 &&
          reliefAir > 1e-9 &&
          hasSlot &&
          !slotRect
        ) {
          // 仅长圆槽 THOVALD：So=slot短+2×(RELIEFEXPANSION+RELIEFAIRGAP)
          // （AD013/019/022/074；非 PlaneClearance / 非铜盘 hub）。
          // 方/矩形孔金标平面为 R，不走 THOVALD。
          const reliefExp =
            connSel?.expansionMm && connSel.expansionMm > 1e-9
              ? connSel.expansionMm
              : altiumPlaneReliefPadExpansionMm;
          const len = Math.abs(slotWm - slotHm);
          const stroke =
            Math.min(slotWm, slotHm) + 2 * (reliefExp + reliefAir);
          const hubW = stroke;
          const hubH = stroke + len;
          if (!(hubW > 1e-9 && hubH > 1e-9)) continue;
          // THOVALD 宏 rot=0 时长轴沿 +X。slotH>slotW 表示存储槽已竖放
          //（AD013 HOLESIZE>HOLEWIDTH），须再转 90° 对齐金标竖槽。
          const slotThermalAng =
            planeAng + (slotHm > slotWm + 1e-9 ? 90 : 0);
          emitPlaneThermalOval(
            img,
            flashX,
            flashY,
            hubW,
            hubH,
            reliefAir,
            reliefCond,
            slotThermalAng,
          );
        } else if (holeMm > 1e-9 && !hasSlot) {
          img.addFlashCircle(flashX, flashY, holeMm + 2 * clr);
        } else if (hasSlot || (pw > 0 && ph > 0)) {
          // 异网/NoConnect：槽孔→slot+2×clr；否则铜盘+2×clr（SMD 矩形→金标 R）。
          const cw = (hasSlot ? slotWm : pw) + 2 * clr;
          const ch = (hasSlot ? slotHm : ph) + 2 * clr;
          const shape = String(p.shape || "").toLowerCase();
          const asOval =
            (hasSlot && !slotRect) || shape === "oval" || shape === "obround";
          emitPlaneClearFlash(img, flashX, flashY, cw, ch, planeAng, asOval);
        }
        continue;
      }
      if (renderResolved && !planeLayerIds.has(padLid) && planeNegLayerIds.has(padLid) &&
          renderResolved(ensure(padLid), String(def?.padstack_def_id || ""), padLid, Number(holeX), Number(holeY),
            drillAngle, p.mirrored)) continue;
      if (planeLayerIds.has(padLid) && !planeAllowsDarkNet(padLid, pinNet)) {
        // 负片：开窗用 %LPD*% 暗闪（金标 pgp/GND D03 全暗）。不读 fill_options。
        // 正片异网：勿盲跳过——交下方 suppressConnected（走线/岛铜/AntiPad 热孔）；
        // 30 L6 异网 via/pin 可有 ETCH 无 pour。
        if (planeNegLayerIds.has(padLid)) {
          const stackId = String(def?.padstack_def_id || "");
          // 导入已按引脚和板层确定符号。不能再用外接圆盖住扇区之间的连接。
          if (renderThermal(ensure(padLid), stackId, padLid, Number(holeX), Number(holeY),
                            drillAngle, p.mirrored)) continue;
          const clearMm = plotNegClearMm(
            stackId,
            String(padLid),
            padLid,
            pinNet,
            pinXmm,
            pinYmm,
            mm(Math.max(Number(p.w), Number(p.h))),
          );
          if (clearMm > 0) {
            ensure(padLid).addFlashCircle(pinXmm, pinYmm, clearMm, false);
          }
          continue;
        }
      }
      // Allegro 无网络通孔（安装孔 / NPTH）：金标按 padstack Regular 闪盘（42/33/41
      // 内层 Ø2.6–3.0 等），不得因「有铺铜内层」跳过暗闪。开窗仍由 pour VOID /
      // AntiPad CLEAR 负责；有 Regular 几何就闪，无则本就不会进入 pads。
      // （旧逻辑跳过导致 42/33/41 内层同面积 goldOnly≈126/210/161；03 铜残差与此无关。）
      // Altium `_um`：内层已标移除 → 跳过暗闪（留几何给铺铜开窗；AD024 安装孔）。
      {
        const umBits = unusedMidByStack.get(String(def?.padstack_def_id || ""));
        if (
          umBits &&
          copperOrder.includes(layerKey) &&
          !outerCopperKeys.has(layerKey)
        ) {
          const cidx = copperOrder.indexOf(layerKey);
          if (cidx >= 0 && umBits[cidx]) continue;
        }
      }
      // AD 只采用源对象明确移除的层。走线距离和其它层铺铜不能决定本层是否保留。
      // The slot length is not a circular hole diameter. In particular, a
      // rectangular KiCad pad matching an oval slot still has copper corners.
      const rectOverSlot = isKicad && slot && (p.shape === "rect" || p.shape === "square");
      // KiCad PAD::FlashLayer：NPTH 铜层仅圆/长圆、零偏置、钻孔盖住焊盘时不闪。
      // 不用 hole+1000：0597 垫圈 7.540752>7.54 仍有铜环。矩形 NPTH 不走这条。
      if (
        fromKicad &&
        !plated &&
        hole > 0 &&
        copperOrder.includes(layerKey)
      ) {
        const shape = String(p.shape || "").toLowerCase();
        const noOff =
          Number(p.x) === Number(holeX) && Number(p.y) === Number(holeY);
        const circle = shape === "circle" || shape === "round";
        const oval =
          shape === "oval" || shape === "obround" || shape === "oblong";
        // PAD::IsOnCopperLayer：CIRCLE 看 size.x≤drill.x；OVAL 看 x、y 都≤drill（圆孔 drill=(d,d)）。
        if (
          noOff &&
          (circle || oval) &&
          !slot &&
          hole >= p.w &&
          hole >= (p.h || p.w)
        ) {
          continue;
        }
        // 圆焊盘配长圆钻孔（0348：1.8 圆 + 1.8×2.8 长圆孔）金标无铜：钻孔两向都盖住焊盘即不闪。
        if (
          noOff &&
          (oval || circle) &&
          slot &&
          Number(slotW) >= p.w &&
          Number(slotH) >= (p.h || p.w)
        ) {
          continue;
        }
      }
      // 钢网开窗已由导入器按面写入盘栈。钻孔与钢网可并存，缺少该面几何时不产生闪孔。
      const lid = Number(p.layer);
      if (!allowPadLayer(lid)) continue;
      // 焊盘 layers 含 F/B.SilkS 时，同目录金标仍闪光该盘（42 块板 D03 数与
      // 声明丝印的焊盘数一致，含 subtractmaskfromsilk=true）。不要因为同侧
      // 还有 Mask 就丢掉这颗闪光。完整丝印∩阻焊裁剪不是「整盘不画」。
      // AD005 安装孔伴生 1mil 盘（width=height=0.0254）：金标铜层无 D03；
      // 误 flash 成 C0.0254 抬 In*.Cu 约 0.5mm²（8 孔×边条）。
      if (
        fromAltium &&
        copperOrder.includes(layerKey) &&
        mm(Math.max(Number(p.w), Number(p.h))) <= 0.0254 + 1e-6
      ) {
        continue;
      }
      // Plane dark：ACTUAL VOID 只负责开窗；焊盘/via 仍须 dark。
      // 勿因 compact VOID 含盘心而跳过 flash（热焊盘环孔会误杀盘铜；07 Suppress NO 正片）。
      // Cadence Suppress YES|DYNAMIC：仅当该层有 pour 岛时按连通抑制。
      // 无 pour 的内层（44 GND02/SIG03 金标仍闪满盘/via）不抑制——否则 183→12。
      // 有 pour 时必须抑制（24 L3），禁止整层放开。
      // 外层 pad 仍不走此门：外层无 pour 时连通判定过严会误杀金标仍闪的 SMD/通孔盘。
      // 注意：不可对全部通孔（hole>0）豁免抑制——14/24/48 会 liteOnly 过闪数百 mm²。
      // 正片内层只检查跨层盘。无孔并不等于有连接，独立孔壁也能连接分层铜盘。
      if (context.midCopper) {
        // 只抑制两个端盘之间的未连接盘。上游的显式移除位优先，无孔分层盘仍检查孔壁。
        const endLand = firstLand <= lastLand &&
          (layerKey === copperOrder[firstLand] || layerKey === copperOrder[lastLand]);
        if (context.pinSuppressLayerIds.has(padLid) && !outerCopperKeys.has(layerKey) && !endLand &&
            pads.some(q => q.layer !== p.layer && copperOrder.includes(normalizeCopperLayerId(q.layer))) &&
            !context.midCopper.connected(padLid,pinNet,p,owner?.id) &&
            !(hole === 0 && onBarrel(layerKey, pinNet, p.x, p.y, Math.min(p.w, p.h)))) continue;
      } else if (
        suppressedPins.has(padLid) &&
        !dynamicSuppressLayerIds.has(padLid) &&
        copperOrder.includes(layerKey) &&
        !outerCopperKeys.has(layerKey)
      ) {
        const padR = mm(Math.max(Number(p.w), Number(p.h)) / 2);
        const stackId = String(def?.padstack_def_id || "");
        // padstack 关闭抑制：未连通内层盘仍按 Regular 闪（14 PAD062 / 30 70RD50）。
        // DYNAMIC：无脚号机械孔金标内层仍闪 Regular（24 80C52D / 43 NPTH / 23 C100H65），
        // 含盘心落在 pour 外环内的 Dark+Clear。有脚号的板级安装孔（24 MTG125）金标只开窗。
        // YES 胶片同条件金标不闪 Regular（14 LYR2），故只在 pin_suppressed=2 放开。
        const dynamicMechKeep =
          dynamicSuppressLayerIds.has(padLid) &&
          Number(row.is_mechanical) === 1 &&
          !String(def?.pin_number || "").trim();
        if (!allegroKeepUnusedInternal.has(stackId) && !dynamicMechKeep) {
          const connected = suppressConnected(
            padLid,
            layerKey,
            pinXmm,
            pinYmm,
            pinNet,
            stackId,
            padR * 0.5,
          );
          if (!connected) continue;
        }
      }
      // 阻焊外扩已写在 pad_geometry（规则或手动，含手动 0）。
      // 导出不再加 0.065：AD002 手动 0 的开窗与铜同尺寸，金标也不外扩。
      // 盘心含正式孔偏移。不能按焊盘长宽再次改变铜层、阻焊或锡膏坐标。
      const flash = p;
      // 仅消费明确的原生圆环及其正式孔环。历史单环工程继续走原有路径。
      if (context.exportProfile.vendor === "allegro" && flash.sourceFig === 25 && flash.customHoleSegments) {
        emitAnnularPad(ensure(lid), flash);
        continue;
      }
      // 阻焊直出与铜层受同一 AM4 限制。需要合并的开窗仍交给阻焊合并流程。
      const directMask = !maskAsPoly && (lid === MASK_LAYER_TOP || lid === MASK_LAYER_BOTTOM);
      // 内层 FreePoly 应保留原生圆弧，不能用 AM 折线代替板上的真实边界。
      if (fromAltium && copperOrder.includes(layerKey) && flash.customSegments?.length &&
          emitLargePadRegion(ensure(lid), flash, true)) continue;
      if (context.exportProfile.vendor === "allegro" && (copperOrder.includes(layerKey) || directMask) &&
          emitLargePadRegion(ensure(lid), flash)) continue;
      flashPadOntoImage(
        ensure(lid),
        flash,
        false,
        copperRoundRect,
        maskAsPoly,
      );
    }
    // Altium 负片平面：padstack mid=0 / 未写平面层 pad_geometry 时，与 via
    // flashLayers（平面层恒 true）同口径，仍按 hole+2×PlaneClearance / Relief
    // 开窗。否则 NPTH 安装孔等（仅 Top 铜、mid/bot=0）整层漏闪（AD063 C,4.9×4）。
    if (fromAltium && hole > 0 && altiumNegPlaneIds.size > 0 && !onlyLayers) {
      const holeMm = dbuMm(hole);
      if (holeMm > 1e-9) {
        const planeCovered = new Set<number>();
        for (const p of pads) {
          const lid = Number(p.layer);
          if (
            altiumNegPlaneIds.has(lid) &&
            Number(p.w) > 0 &&
            Number(p.h) > 0
          ) {
            planeCovered.add(lid);
          }
        }
        const slotWm =
          typeof slotW === "number" && slotW > 0 ? mm(slotW) : 0;
        const slotHm =
          typeof slotH === "number" && slotH > 0 ? mm(slotH) : 0;
        const hasSlot = slotWm > 1e-9 && slotHm > 1e-9;
        const layerSizeOf = (key: string | undefined): number | undefined => {
          if (!key) return undefined;
          const pd = pads.find((c) => normalizeCopperLayerId(c.layer) === key);
          return pd ? mm(Math.max(Number(pd.w), Number(pd.h))) : undefined;
        };
        const padTopMm = layerSizeOf(copperOrder[0]);
        const padCtxBase: PlaneObjCtx = {
          kind: "pad",
          netName: netNameById.get(String(pinNet || "")) || "",
          netClassNames: planeNetClasses(pinNet),
          holeMm,
          padMm: padTopMm ?? holeMm,
          padTopMm,
          padMid1Mm: layerSizeOf(copperOrder[1]),
          padBotMm: layerSizeOf(copperOrder[copperOrder.length - 1]),
          plated: !!plated,
          refdes: String(
            (owner as { refdes?: string } | undefined)?.refdes ?? "",
          ),
          packageName: String(
            (owner as { package_name?: string } | undefined)?.package_name ??
              "",
          ),
        };
        for (const planeLid of altiumNegPlaneIds) {
          if (planeCovered.has(planeLid)) continue;
          if (renderThermal(ensure(planeLid), String(def?.padstack_def_id), planeLid,
            pinXmm * 1e6, pinYmm * 1e6, slot ? drillAngle : 0, false, true)) continue;
          const connSel = selectPlaneConnect(altiumPlaneRules, padCtxBase);
          const mode = planeConnectMode(
            planeLid,
            pinNet,
            "pad",
            connSel?.style,
            pinXmm,
            pinYmm,
          );
          if (mode === "skip") continue;
          const clr =
            selectPlaneClearance(altiumPlaneRules, padCtxBase) ??
            planeClrForPad;
          if (!(clr > 1e-9)) continue;
          const reliefAir =
            connSel?.airgapMm && connSel.airgapMm > 1e-9
              ? connSel.airgapMm
              : altiumPlaneReliefPadAirgapMm;
          const reliefCond =
            connSel?.conductorMm && connSel.conductorMm > 1e-9
              ? connSel.conductorMm
              : altiumPlaneReliefPadConductorMm;
          const reliefEntries =
            connSel?.entries && connSel.entries >= 1
              ? Math.round(connSel.entries)
              : altiumPlaneReliefPadEntries;
          const img = ensure(planeLid);
          if (
            mode === "thermal" &&
            reliefCond > 1e-9 &&
            reliefAir > 1e-9 &&
            !hasSlot
          ) {
            const reliefExp =
              connSel?.expansionMm && connSel.expansionMm > 1e-9
                ? connSel.expansionMm
                : altiumPlaneReliefPadExpansionMm;
            const outerDiam = holeMm + 2 * (reliefExp + reliefAir);
            if (!(outerDiam > 1e-9)) continue;
            emitPlaneThermal(
              img,
              pinXmm,
              pinYmm,
              outerDiam,
              reliefAir,
              reliefCond,
              reliefEntries,
            );
          } else if (
            mode === "thermal" &&
            reliefCond > 1e-9 &&
            reliefAir > 1e-9 &&
            hasSlot &&
            !slotRect
          ) {
            const reliefExp =
              connSel?.expansionMm && connSel.expansionMm > 1e-9
                ? connSel.expansionMm
                : altiumPlaneReliefPadExpansionMm;
            const len = Math.abs(slotWm - slotHm);
            const stroke =
              Math.min(slotWm, slotHm) + 2 * (reliefExp + reliefAir);
            const hubW = stroke;
            const hubH = stroke + len;
            if (!(hubW > 1e-9 && hubH > 1e-9)) continue;
            const slotThermalAng =
              drillAngle + (slotHm > slotWm + 1e-9 ? 90 : 0);
            emitPlaneThermalOval(
              img,
              pinXmm,
              pinYmm,
              hubW,
              hubH,
              reliefAir,
              reliefCond,
              slotThermalAng,
            );
          } else if (hasSlot) {
            const cw = slotWm + 2 * clr;
            const ch = slotHm + 2 * clr;
            emitPlaneClearFlash(
              img,
              pinXmm,
              pinYmm,
              cw,
              ch,
              drillAngle,
              !slotRect,
            );
          } else {
            img.addFlashCircle(pinXmm, pinYmm, holeMm + 2 * clr);
          }
        }
      }
    }
    if (antipadOnlyByStack.size && def) {
      const span = new Set(
        copperSpan(copperOrder, row.layer_from_id, row.layer_to_id).map((layer) => Number(layer)),
      );
      for (const anti of antipadOnlyByStack.get(String(def.padstack_def_id)) ?? []) {
        if (!span.has(anti.lid) || !allowPadLayer(anti.lid)) continue;
        const img = ensure(anti.lid);
        if (Math.abs(anti.w - anti.h) < 1) {
          img.addFlashCircle(pinXmm, pinYmm, mm(Math.max(anti.w, anti.h)), false);
        } else {
          emitPlaneClearFlash(img, pinXmm, pinYmm, mm(anti.w), mm(anti.h), 0, false);
        }
      }
    }
    if (hole > 0 && !skipDrills) {
      const span =
        // KiCad 封装孔贯穿板厚，盲埋孔来自独立 via 表，不读取编辑器的引脚快照。
        !fromKicad && def && footprintViaId(def)
          ? copperSpan(copperOrder, row.layer_from_id, row.layer_to_id)
          : copperOrder;
      const drillImg = drillForSpan(plated, span);
      const dcx = dbuMm(
        typeof holeX === "number" ? holeX : cellNum(row, "abs_x_mm"),
      );
      const dcy = dbuMm(
        typeof holeY === "number" ? holeY : cellNum(row, "abs_y_mm"),
      );
      // 槽孔：刀径=短边，沿长轴走 G85 槽（js-gerbv exportDrill 的 ON 线段）。
      // 此前一律按 max(slot) 圆孔钻，KiCad oval 2×1 被放大成 Ø2（钻孔-铜间距违规）。
      const dSlotW = typeof slotW === "number" && slotW > 0 ? mm(slotW) : 0;
      const dSlotH = typeof slotH === "number" && slotH > 0 ? mm(slotH) : 0;
      if (
        dSlotW > 1e-9 &&
        dSlotH > 1e-9 &&
        Math.abs(dSlotW - dSlotH) > 1e-6 &&
        !slotRect
      ) {
        const alongY = dSlotH > dSlotW;
        const tool = Math.min(dSlotW, dSlotH);
        const half = Math.abs(dSlotH - dSlotW) / 2;
        const majorRad =
          (((drillAngle || 0) + (alongY ? 90 : 0)) * Math.PI) / 180;
        const ex = half * Math.cos(majorRad);
        const ey = half * Math.sin(majorRad);
        drillImg.addLine(dcx - ex, dcy - ey, dcx + ex, dcy + ey, tool);
      } else {
        drillImg.addFlashCircle(dcx, dcy, dbuMm(hole));
      }
    }
  }

  // min_width 合并推迟到 area_figure 之后：F.Mask 上的 fp_rect/fp_poly
  //（如 SolderJumper 桥）须与焊盘开窗同一批 inflate/union/deflate（002）。

  tBench = benchMark("traces+pads", tBench);

  return tBench;
}
