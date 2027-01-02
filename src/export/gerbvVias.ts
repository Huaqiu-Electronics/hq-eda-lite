import { cellNum } from "../../orm";
import { outsidePhotoplotFrame } from "./gerbvPhotoplot";
import { thermalRegions } from "./gerbvThermal";
import { copperSpan, normalizeCopperLayerId } from "../board/layerSpan";
import { viaPadDiametersByLayer } from "../board/objectViews";
import { selectPlaneClearance, selectPlaneConnect, type PlaneObjCtx } from "./altiumPlaneScope";
import {
  MM_TO_DBU,
  benchMark,
  mm,
  MASK_LAYER_TOP,
  MASK_LAYER_BOTTOM,
  PASTE_LAYER_TOP,
  PASTE_LAYER_BOTTOM,
} from "./gerbvCommon";
import type { GerbvSession } from "./gerbvSession";
import type { GerbvCopperState } from "./gerbvCopperPours";
import type { GerbvPadState } from "./gerbvPadState";

/** 绘制过孔的铜、工艺层及钻孔。 */
export function renderGerbvVias(context: GerbvSession & GerbvCopperState & GerbvPadState) {
  const {
    proj,
    ensure,
    pins,
    copperOrder,
    altiumNegPlaneIds,
    netIdPresent,
    layerHasTraceAt,
    netNameById,
    planeNetClasses,
    altiumPlaneRules,
    planeConnectMode,
    planeClrForVia,
    altiumPlaneReliefViaAirgapMm,
    altiumPlaneReliefViaConductorMm,
    altiumPlaneReliefViaEntries,
    altiumPlaneReliefViaExpansionMm,
    emitPlaneThermal,
    planeLayerIds,
    planeAllowsDarkNet,
    planeNegLayerIds,
    plotNegClearMm,
    skipViaInPourHole,
    viaSuppressLayerIds,
    pourIslandsByLayer,
    outerCopper,
    viaSuppressConnected,
    fromAltiumVendor,
    viaUnusedMidSkip,
    drillForSpan,
    fromKicad,
    kicadPlot,
    maskAsPoly,
    pushMaskViaCircle,
  } = context;
  let { tBench } = context;
  // —— vias ——
  const viaLayerPads = viaPadDiametersByLayer(proj);
  // 全正片从正式制造框选择曝光。负片可另用扩边或绘图范围，不能据此剔除正片盘。
  const outside = context.exportProfile.vendor==="allegro" && !planeNegLayerIds.size
    ? outsidePhotoplotFrame(proj) : undefined;
  const renderPlane = altiumNegPlaneIds.size ? thermalRegions(proj) : undefined;
  // 直径索引只保留每层最大值。Allegro 工艺片需要原始双轴形状以及同层的多次曝光。
  const openings = new Map<string, ReturnType<typeof proj.rows>>();
  // 包络径仍用于层跨和连通检查。仅在实际曝光时取回本层正式常规盘。
  const regulars = new Map<string, Map<number, ReturnType<typeof proj.rows>>>();
  if (context.exportProfile.vendor==="allegro") {
    const nodes = proj.rows("object_node");
    const ids = new Map(nodes.map(n=>[n.id,n.object_id]));
    const parent = new Map(nodes.map(n=>[n.object_id,ids.get(n.parent_node_id)]));
    const viaStacks = new Set(proj.rows("via").map(v=>v.padstackdef_id));
    for (const g of proj.rows("pad_geometry")) {
      if (![1,2].includes(Number(g.pad_use_type))) continue;
      const id = parent.get(g.id);
      if (!id || !viaStacks.has(id)) continue;
      const lid = Number(g.layer_id || 0);
      if (![MASK_LAYER_TOP,MASK_LAYER_BOTTOM,PASTE_LAYER_TOP,PASTE_LAYER_BOTTOM].includes(lid)) {
        if (Number(g.pad_use_type) === 1) {
          if (!regulars.has(id)) regulars.set(id, new Map());
          const byLayer = regulars.get(id)!;
          if (!byLayer.has(lid)) byLayer.set(lid, []);
          byLayer.get(lid)!.push(g);
        }
        continue;
      }
      if (!openings.has(id)) openings.set(id,[]);
      openings.get(id)!.push(g);
    }
  }
  /** 输入坐标和直径为毫米，工程中的局部偏移已经随导入翻面。 */
  const flashRegular = (id: string, lid: number, x: number, y: number, diameter: number) => {
    const img = ensure(lid);
    const group = regulars.get(id)?.get(lid);
    if (!group) return img.addFlashCircle(x, y, diameter);
    // 同层普通盘是已按顺序保存的曝光，不按中心、直径或圆形包络去重。
    for (const pad of group) {
      const w = mm(Number(pad.width_mm) || Number(pad.diameter_mm));
      const h = mm(Number(pad.height_mm) || Number(pad.diameter_mm));
      const cx = x + mm(Number(pad.offset_x_mm) || 0);
      const cy = y + mm(Number(pad.offset_y_mm) || 0);
      if (pad.shape_class === "rect" || pad.shape_class === "oblong") {
        if (!(w > 0 && h > 0)) throw new Error("非圆过孔盘缺少双轴尺寸");
        if (pad.shape_class === "rect" && img.addFlashRect) img.addFlashRect(cx, cy, w, h);
        else if (pad.shape_class === "oblong" && img.addFlashObround) img.addFlashObround(cx, cy, w, h);
        else throw new Error("写出器不支持指定的非圆过孔光圈");
      } else if (w > 0 && h > 0) img.addFlashCircle(cx, cy, Math.max(w,h));
    }
  };
  /** Allegro via padstack tech openings → Soldermask/Pastemask films. */
  const flashViaTechOpenings = (
    stackId: string,
    stackPads: Map<string, number> | undefined,
    xMm: number,
    yMm: number,
  ): void => {
    const detail = openings.get(stackId);
    if (detail) {
      for (const g of detail) {
        const w = mm(Number(g.width_mm) || Number(g.diameter_mm));
        const h = mm(Number(g.height_mm) || Number(g.diameter_mm));
        if (!(w>0 && h>0)) continue;
        // 原始过孔栈的局部偏移已随翻面转换，不能重复镜像。
        const img = ensure(Number(g.layer_id));
        const x = xMm+mm(Number(g.offset_x_mm)||0), y = yMm+mm(Number(g.offset_y_mm)||0);
        if (g.shape_class==="oblong" && img.addFlashObround) img.addFlashObround(x,y,w,h);
        else if (g.shape_class==="rect" && img.addFlashRect) img.addFlashRect(x,y,w,h);
        else img.addFlashCircle(x,y,Math.max(w,h));
      }
      return;
    }
    if (!stackPads) return;
    for (const techLid of [
      MASK_LAYER_TOP,
      MASK_LAYER_BOTTOM,
      PASTE_LAYER_TOP,
      PASTE_LAYER_BOTTOM,
    ]) {
      const dbu = stackPads.get(String(techLid));
      if (!(dbu != null && dbu > 0)) continue;
      ensure(techLid).addFlashCircle(xMm, yMm, mm(dbu));
    }
  };
  // KiCad 的条件铜环已在导入时按孔径和实际走线几何写入分层焊盘栈。
  const renderSlot = context.exportProfile.vendor === "allegro" && planeNegLayerIds.size
    ? thermalRegions(proj, true) : undefined;
  for (const row of proj.rows("via")) {
    // 已选定的负片开窗独立于 Regular 是否存在，先逐层消费，防止重复闪圆。
    const drawn = new Set<number>();
    if (renderSlot) {
      for (const lid of planeNegLayerIds) {
        if (renderSlot(ensure(lid), row.padstackdef_id, lid,
          cellNum(row,"x_mm"), cellNum(row,"y_mm"), 0, false)) drawn.add(lid);
      }
    }
    const x = mm(cellNum(row, "x_mm"));
    const y = mm(cellNum(row, "y_mm"));
    const viaNet = String(row.net_id ?? "");
    const minX = cellNum(row, "bbox_min_x");
    const minY = cellNum(row, "bbox_min_y");
    const maxX = cellNum(row, "bbox_max_x");
    const maxY = cellNum(row, "bbox_max_y");
    const dx = Math.abs(maxX - minX);
    const dy = Math.abs(maxY - minY);
    const outer = Math.max(
      0.2,
      mm(dx > 0 && dy > 0 ? Math.max(dx, dy) : 400000),
    );
    const hole =
      mm(pins.holes.get(row.padstackdef_id) || 0) ||
      Math.max(0.1, outer * 0.45);
    const viaPlated = pins.holePlated.get(row.padstackdef_id) ?? true;
    // 空 layer_from_id / layer_to_id = F.Cu（hqpcbx 省略整数 0）。
    // 单层跨度 from==to 保持本层，勿扩成通孔（08 SMD_TP_TOP 只在 TOP）。
    let fromStr = normalizeCopperLayerId(row.layer_from_id);
    let toStr = normalizeCopperLayerId(row.layer_to_id);
    if (copperOrder.length >= 2) {
      const fromOk = copperOrder.includes(fromStr);
      const toOk = copperOrder.includes(toStr);
      if (!fromOk || !toOk) {
        fromStr = copperOrder[0];
        toStr = copperOrder[copperOrder.length - 1];
      }
    }
    if (copperOrder.length >= 2) {
      const span = copperSpan(copperOrder, fromStr, toStr);
      const stackPads = viaLayerPads.get(row.padstackdef_id);
      // padstack 无该层铜环（KiCad remove_unused_layers）→ 不 flash，勿回退 bbox。
      // Altium Internal Plane 负片：即使 padstack 该层铜环为 0（REMOVEDPADS /
      // mid=0），仍须开窗/热焊盘（金标 InP 对过孔发 THD/C；AD009/074）。
      const flashLayers =
        (stackPads && stackPads.size > 0) || (fromAltiumVendor && row.padstackdef_id)
          ? span.filter((layer) => {
              if (altiumNegPlaneIds.has(Number(layer))) return true;
              const d = stackPads?.get(layer);
              if (d != null && d > 0) return true;
              // 空层表示已移除。不能再用外径和弧弦推测连接，补回被移除的铜环。
              if (fromKicad || fromAltiumVendor) return false;
              // Allegro 静态抑制的普通内层槽由导入器逐实例写入。空槽不能再由走线外径补盘。
              const lid = Number(layer);
              // 静态 YES 在按实例保存 VIA 后只留下 PIN 开关，空槽仍是正式的无盘层。
              if (context.exportProfile.vendor === "allegro" &&
                  (viaSuppressLayerIds.has(lid) || context.pinSuppressLayerIds.has(lid)) &&
                  !context.dynamicSuppressLayerIds.has(lid) && !planeNegLayerIds.has(lid) &&
                  layer !== fromStr && layer !== toStr) return false;
              return netIdPresent(viaNet)
                ? layerHasTraceAt(layer, x, y, outer * 0.5, viaNet)
                : layerHasTraceAt(layer, x, y, outer * 0.5);
            })
          : span;
      // 走线补层用既有铜环直径（任一 padstack 层），否则 outer。
      let stackPadFallback = 0;
      if (stackPads) {
        for (const d of stackPads.values()) {
          if (d > stackPadFallback) stackPadFallback = d;
        }
      }
      for (const layer of flashLayers) {
        if (drawn.has(Number(layer))) continue;
        const lid = Number(layer);
        const layerPadDbu = stackPads?.get(layer);
        const layerOuter =
          layerPadDbu && layerPadDbu > 0
            ? mm(layerPadDbu)
            : stackPadFallback > 0
              ? mm(stackPadFallback)
              : outer;
        // Altium Internal Plane：开窗 = hole + 2×Via PlaneClearance；Direct 同网免开窗；
        // Relief 同网发 4-spoke 热焊盘；异网/NoConnect 整圆清铜。scoped 规则按对象求值。
        if (altiumNegPlaneIds.has(lid)) {
          if (renderPlane?.(ensure(lid), row.padstackdef_id, lid, x * 1e6, y * 1e6, 0, false, true)) continue;
          const viaCtx: PlaneObjCtx = {
            kind: "via",
            netName: netNameById.get(String(viaNet || "")) || "",
            netClassNames: planeNetClasses(viaNet),
            holeMm: hole,
            padMm: layerOuter,
            // PadXSize_* 用真实分层盘径（Top/Mid1/Bottom），勿用平面层盘径近似
            //（AD013 PlaneClearance_Via 16mil 要求三面同径才命中）。
            padTopMm: stackPads?.get(copperOrder[0])
              ? mm(stackPads.get(copperOrder[0]))
              : undefined,
            padMid1Mm: stackPads?.get(copperOrder[1])
              ? mm(stackPads.get(copperOrder[1]))
              : undefined,
            padBotMm: stackPads?.get(copperOrder[copperOrder.length - 1])
              ? mm(stackPads.get(copperOrder[copperOrder.length - 1]))
              : undefined,
            plated: true,
            refdes: "",
            packageName: "",
          };
          const connSel = selectPlaneConnect(altiumPlaneRules, viaCtx);
          const vMode = planeConnectMode(
            lid,
            viaNet,
            "via",
            connSel?.style,
            x,
            y,
          );
          const clr = selectPlaneClearance(altiumPlaneRules, viaCtx) ?? planeClrForVia;
          if (vMode !== "skip" && clr > 1e-9 && hole > 0) {
            const reliefAir =
              connSel?.airgapMm && connSel.airgapMm > 1e-9
                ? connSel.airgapMm
                : altiumPlaneReliefViaAirgapMm;
            const reliefCond =
              connSel?.conductorMm && connSel.conductorMm > 1e-9
                ? connSel.conductorMm
                : altiumPlaneReliefViaConductorMm;
            const reliefEntries =
              connSel?.entries && connSel.entries >= 1
                ? Math.round(connSel.entries)
                : altiumPlaneReliefViaEntries;
            if (vMode === "thermal" && reliefCond > 1e-9 && reliefAir > 1e-9) {
              const reliefExp =
                connSel?.expansionMm && connSel.expansionMm > 1e-9
                  ? connSel.expansionMm
                  : altiumPlaneReliefViaExpansionMm;
              const outerDiam = hole + 2 * (reliefExp + reliefAir);
              emitPlaneThermal(
                ensure(lid),
                x,
                y,
                outerDiam,
                reliefAir,
                reliefCond,
                reliefEntries,
              );
            } else {
              ensure(lid).addFlashCircle(x, y, hole + 2 * clr);
            }
          }
          continue;
        }
        // Cadence "Suppress unconnected *internal* pads"：只抑 span 内层；
        // 起止层仍暗闪 Regular（30 L2 盲孔 0→1 / 1→2 异网 C0.457×433）。
        const viaEndpoint =
          normalizeCopperLayerId(layer) === fromStr ||
          normalizeCopperLayerId(layer) === toStr;
        // Plane: 同网 dark；异网正片内层跳过；起止层仍 Regular；负片暗闪开窗。
        if (planeLayerIds.has(lid)) {
          if (!planeAllowsDarkNet(lid, viaNet)) {
            if (planeNegLayerIds.has(lid)) {
              // PlotNeg：板级暗闪开窗（勿 pour 足迹门控；19 L6 goldOnly×121）。
              const clearDia = plotNegClearMm(
                String(row.padstackdef_id),
                layer,
                lid,
                viaNet,
                x,
                y,
                layerOuter,
              );
              if (clearDia > 0) ensure(lid).addFlashCircle(x, y, clearDia, false);
              continue;
            }
            // 正片异网：勿在此直接 continue。Cadence Suppress = 抑「未连通」盘；
            // 连通含同网走线（30 L6 V5_0D 有 ETCH 无 pour）。交下方 suppressConnected。
            // 起止层仍走 Regular（viaEndpoint 跳过 suppressConnected）。
          }
          // 正片 plane dark：VOID 开窗后仍 flash 盘（热焊盘盘心常落在 compact VOID 内）。
        } else if (skipViaInPourHole(lid, viaNet, x, y)) {
          // Antipad VOID 已挖空则不 dark 回填。
          continue;
        }
        // Suppress：Cadence「Suppress unconnected internal pads」只作用于内层。
        // 外层起止 via 金标仍闪（15 TOP 无网 VIA012_TENTED）。内层有 pour 才连通抑制。
        if (viaSuppressLayerIds.has(lid) &&
            (!context.dynamicSuppressLayerIds.has(lid) || pourIslandsByLayer.has(lid))) {
          if (!outerCopper.has(lid) && !viaEndpoint) {
            const connected = viaSuppressConnected(
              lid,
              layer,
              x,
              y,
              viaNet,
              layerOuter * 0.5,
            );
            if (!connected) continue;
          }
        }
        if (
          fromAltiumVendor &&
          !planeLayerIds.has(lid) &&
          viaUnusedMidSkip(String(row.padstackdef_id), layer)
        ) {
          continue;
        }
        // 只限制本层普通盘的正片曝光，过孔对象、孔跨、工艺槽和钻孔独立。
        if (outside?.(cellNum(row,"x_mm"),cellNum(row,"y_mm"),layerPadDbu ?? Math.round(layerOuter*MM_TO_DBU))) continue;
        flashRegular(row.padstackdef_id, lid, x, y, layerOuter);
      }
      // Allegro via soldermask/paste tech slots (padstack −1…−4 → 1000…1003).
      flashViaTechOpenings(row.padstackdef_id, stackPads, x, y);
      drillForSpan(viaPlated, span).addFlashCircle(x, y, hole);
    } else {
      const stackPads = viaLayerPads.get(row.padstackdef_id);
      for (const layer of copperSpan(copperOrder, fromStr, toStr)) {
        if (drawn.has(Number(layer))) continue;
        const lid = Number(layer);
        const layerPadDbu = stackPads?.get(layer);
        // 负片平面：无铜环也开窗（同 flashLayers 口径）。
        if (
          !altiumNegPlaneIds.has(lid) &&
          ((stackPads && stackPads.size > 0) || (fromAltiumVendor && row.padstackdef_id)) &&
          !(layerPadDbu && layerPadDbu > 0)
        ) {
          continue;
        }
        const layerOuter =
          layerPadDbu && layerPadDbu > 0 ? mm(layerPadDbu) : outer;
        if (altiumNegPlaneIds.has(lid)) {
          if (renderPlane?.(ensure(lid), row.padstackdef_id, lid, x * 1e6, y * 1e6, 0, false, true)) continue;
          const viaCtx: PlaneObjCtx = {
            kind: "via",
            netName: netNameById.get(String(viaNet || "")) || "",
            netClassNames: planeNetClasses(viaNet),
            holeMm: hole,
            padMm: layerOuter,
            // PadXSize_* 用真实分层盘径（Top/Mid1/Bottom）。
            padTopMm: stackPads?.get(copperOrder[0])
              ? mm(stackPads.get(copperOrder[0]))
              : undefined,
            padMid1Mm: stackPads?.get(copperOrder[1])
              ? mm(stackPads.get(copperOrder[1]))
              : undefined,
            padBotMm: stackPads?.get(copperOrder[copperOrder.length - 1])
              ? mm(stackPads.get(copperOrder[copperOrder.length - 1]))
              : undefined,
            plated: true,
            refdes: "",
            packageName: "",
          };
          const connSel = selectPlaneConnect(altiumPlaneRules, viaCtx);
          const vMode = planeConnectMode(
            lid,
            viaNet,
            "via",
            connSel?.style,
            x,
            y,
          );
          const clr = selectPlaneClearance(altiumPlaneRules, viaCtx) ?? planeClrForVia;
          if (vMode !== "skip" && clr > 1e-9 && hole > 0) {
            const reliefAir =
              connSel?.airgapMm && connSel.airgapMm > 1e-9
                ? connSel.airgapMm
                : altiumPlaneReliefViaAirgapMm;
            const reliefCond =
              connSel?.conductorMm && connSel.conductorMm > 1e-9
                ? connSel.conductorMm
                : altiumPlaneReliefViaConductorMm;
            const reliefEntries =
              connSel?.entries && connSel.entries >= 1
                ? Math.round(connSel.entries)
                : altiumPlaneReliefViaEntries;
            if (vMode === "thermal" && reliefCond > 1e-9 && reliefAir > 1e-9) {
              const reliefExp =
                connSel?.expansionMm && connSel.expansionMm > 1e-9
                  ? connSel.expansionMm
                  : altiumPlaneReliefViaExpansionMm;
              const outerDiam = hole + 2 * (reliefExp + reliefAir);
              emitPlaneThermal(
                ensure(lid),
                x,
                y,
                outerDiam,
                reliefAir,
                reliefCond,
                reliefEntries,
              );
            } else {
              ensure(lid).addFlashCircle(x, y, hole + 2 * clr);
            }
          }
          continue;
        }
        const viaEndpoint =
          normalizeCopperLayerId(layer) === fromStr ||
          normalizeCopperLayerId(layer) === toStr;
        if (planeLayerIds.has(lid)) {
          if (!planeAllowsDarkNet(lid, viaNet)) {
            if (planeNegLayerIds.has(lid)) {
              // PlotNeg：板级暗闪开窗（勿 pour 足迹门控）。
              const clearDia = plotNegClearMm(
                String(row.padstackdef_id),
                layer,
                lid,
                viaNet,
                x,
                y,
                layerOuter,
              );
              if (clearDia > 0) ensure(lid).addFlashCircle(x, y, clearDia, false);
              continue;
            }
            // 正片异网：交 suppressConnected（走线/岛铜/AntiPad 热孔）；勿盲 continue。
          }
          // 正片 plane dark：勿因 compact VOID 跳过 flash。
        } else if (skipViaInPourHole(lid, viaNet, x, y)) {
          continue;
        }
        if (viaSuppressLayerIds.has(lid) &&
            (!context.dynamicSuppressLayerIds.has(lid) || pourIslandsByLayer.has(lid))) {
          if (!outerCopper.has(lid) && !viaEndpoint) {
            const connected = viaSuppressConnected(
              lid,
              layer,
              x,
              y,
              viaNet,
              layerOuter * 0.5,
            );
            if (!connected) continue;
          }
        }
        if (
          fromAltiumVendor &&
          !planeLayerIds.has(lid) &&
          viaUnusedMidSkip(String(row.padstackdef_id), layer)
        ) {
          continue;
        }
        // 只限制本层普通盘的正片曝光，过孔对象、孔跨、工艺槽和钻孔独立。
        if (outside?.(cellNum(row,"x_mm"),cellNum(row,"y_mm"),layerPadDbu ?? Math.round(layerOuter*MM_TO_DBU))) continue;
        flashRegular(row.padstackdef_id, lid, x, y, layerOuter);
      }
      flashViaTechOpenings(row.padstackdef_id, stackPads, x, y);
      drillForSpan(viaPlated).addFlashCircle(x, y, hole);
    }
    // KiCad 过孔阻焊开窗：导入写入 is_tented_*（板级 tenting / viasonmask + 单孔覆盖）。
    // 未盖油侧以 C=盘径+2×pad_to_mask_clearance 闪 F/B Mask（0601/0487）。
    if (fromKicad) {
      const rawTop = row.is_tented_top;
      const rawBot = row.is_tented_bottom;
      const explicitTent = (v: unknown): boolean | null => {
        if (v === undefined || v === null || String(v).trim() === "") return null;
        const n = Number(v);
        if (n === 0) return false;
        if (n === 1) return true;
        return null; // -1 等未指定 → 回落 viasOnMask
      };
      const et = explicitTent(rawTop);
      const eb = explicitTent(rawBot);
      const tentTop = et != null ? et : !kicadPlot.viasOnMask;
      const tentBot = eb != null ? eb : !kicadPlot.viasOnMask;
      if (!tentTop || !tentBot) {
        const clr = kicadPlot.hasPadToMaskClearance
          ? 2 * kicadPlot.padToMaskClearanceMm
          : 0;
        const viaStackPads = viaLayerPads.get(row.padstackdef_id);
        const topL = copperOrder[0];
        const botL = copperOrder[copperOrder.length - 1];
        if (!tentTop && fromStr === topL) {
          const d = viaStackPads?.get(topL);
          const diam = (d != null && d > 0 ? mm(d) : outer) + clr;
          if (maskAsPoly) {
            pushMaskViaCircle(MASK_LAYER_TOP, x, y, diam);
          } else {
            ensure(MASK_LAYER_TOP).addFlashCircle(x, y, diam);
          }
        }
        if (!tentBot && botL !== topL && toStr === botL) {
          const d = viaStackPads?.get(botL);
          const diam = (d != null && d > 0 ? mm(d) : outer) + clr;
          if (maskAsPoly) {
            pushMaskViaCircle(MASK_LAYER_BOTTOM, x, y, diam);
          } else {
            ensure(MASK_LAYER_BOTTOM).addFlashCircle(x, y, diam);
          }
        }
      }
    }
  }

  tBench = benchMark("vias", tBench);

  return tBench;
}
