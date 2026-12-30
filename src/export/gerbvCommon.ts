import type { ProjectTables } from "../../orm";
import { normalizeCopperLayerId } from "../board/layerSpan";
import type { GerbvImage } from "./gerbvNative";
import type { KicadPcbPlotParams } from "../kicad/pcbPlotParams";

export const MM_TO_DBU = 1e6;
export const BENCH = process.env.GERBER_BENCH === "1";
export const SILK_LAYER_TOP = 1004;
export const SILK_LAYER_BOTTOM = 1005;
export const MASK_LAYER_TOP = 1000;
export const MASK_LAYER_BOTTOM = 1001;
export const PASTE_LAYER_TOP = 1002;
export const PASTE_LAYER_BOTTOM = 1003;

/**
 * KiCad 光绘参数：优先 HQPCBX global（导入写入的 pcbplotparams），
 * 否则 sibling .kicad_pcb。见 kicadGerberParams.ts。
 */
export function solderMaskMinWidthMm(plot: KicadPcbPlotParams): number {
  return plot.solderMaskMinWidthMm > 0 ? plot.solderMaskMinWidthMm : 0;
}

/** KiCad pcbplotparams.subtractmaskfromsilk → 丝印按阻焊开窗 %LPC*% 挖空 */
export function subtractMaskFromSilk(plot: KicadPcbPlotParams): boolean {
  return !!plot.subtractMaskFromSilk;
}

/** KiCad fp_line / 丝印 graphic_path 缺省线宽 0.12mm；其它层仍 0.15 */
export function defaultGraphicStrokeMm(layerId: number, rawW: number): number {
  if (rawW > 1e-9) return rawW;
  return layerId === SILK_LAYER_TOP || layerId === SILK_LAYER_BOTTOM
    ? 0.12
    : 0.15;
}

export function benchMark(label: string, t0: bigint): bigint {
  if (!BENCH) return t0;
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.error(`[gerber-bench] ${label} ${ms.toFixed(0)}ms`);
  return process.hrtime.bigint();
}

export function mm(v: number): number {
  return v / MM_TO_DBU;
}

export function dbuMm(v: number): number {
  return mm(v);
}

export interface GerberLayerFile {
  name: string;
  data: Buffer;
}

export interface GerberFromProject {
  files: GerberLayerFile[];
}

export type LayerKind = "copper" | "silk" | "outline" | "mask" | "other";

/** 工程 → gerbv 图层（供 Gerber / PNG 共用） */
export interface GerbvBuiltLayer {
  layerId: number;
  /** 系统名：logical_layer_name / cad_layer_name */
  name: string;
  /**
   * 用户可见 alias：优先 layer_stack.layer_name（如 Top/L2），
   * 否则回退 name。
   */
  alias: string;
  kind: LayerKind;
  image: GerbvImage;
}

export interface GerbvDrillLayer {
  name: string;
  fromLayer: number;
  toLayer: number;
  through: boolean;
  plated: boolean;
  image: GerbvImage;
}

export interface GerbvFromProject {
  layers: GerbvBuiltLayer[];
  drill: GerbvImage | null;
  drills: GerbvDrillLayer[];
}

export function classifyLayer(
  lid: number,
  meta: Map<number, { conductor: boolean; group: string; name: string }>
): LayerKind {
  if (lid === 3000) return "outline";
  const m = meta.get(lid);
  if (m?.conductor) return "copper";
  const g = (m?.group || "").toLowerCase();
  if (g.includes("silk")) return "silk";
  if (g.includes("mask") || g.includes("solder")) return "mask";
  if (lid === 1004 || lid === 1005) return "silk";
  return "other";
}

/**
 * 铜层 Gerber 文件名：Top/Bottom 固定；内电平面与信号内层分别编号
 *（金标 InP→CopperPlaneN.GPN；Signal_k→CopperConductor{k+1}.Gk）。
 */
export function layerFileName(
  kind: LayerKind,
  lid: number,
  name: string,
  copperOrder: string[] = [],
  copperFileByLid?: Map<number, string>,
): string {
  const safe = String(name || "L" + lid).replace(/[^\w.-]+/g, "_");
  if (kind === "outline") return "BoardOutline.GKO";
  if (kind === "silk") return lid === 1005 ? "SilkBottom.GBO" : "SilkTop.GTO";
  if (lid === 1000) return "Soldermask_Top.GBR";
  if (lid === 1001) return "Soldermask_Bottom.GBR";
  if (lid === 1002) return "Pastemask_Top.GBR";
  if (lid === 1003) return "Pastemask_Bottom.GBR";
  if (lid === 2002) return "Assembly_Top.GBR";
  if (lid === 2003) return "Assembly_Bottom.GBR";
  if (lid === 2004) return "Placement_Top.GBR";
  if (lid === 2005) return "Placement_Bottom.GBR";
  if (lid === 2006) return "Placement_All.GBR";
  if (lid === 6000) return "Dimension_Top.GBR";
  if (lid === 9100 || /^solderpad/i.test(safe)) return "SolderPad_Top.GBR";
  if (kind === "copper") {
    const mapped = copperFileByLid?.get(lid);
    if (mapped) return mapped;
    const key = normalizeCopperLayerId(lid);
    const idx = copperOrder.indexOf(key);
    if (copperOrder.length >= 1 && idx === 0) return "CopperTop.GTL";
    if (copperOrder.length >= 2 && idx === copperOrder.length - 1) {
      return "CopperBottom.GBL";
    }
    return `Copper${safe}.G${lid}`;
  }
  return `${safe}.GBR`;
}

/**
 * 按 layer_stack 的 signal/plane 为各导体 lid 生成与金标比对表一致的文件名。
 * KiCad：全部 .Cu 为正片物理序，一律 CopperConductor（power 的 function=Plane 不改文件名）。
 * Altium：InP→CopperPlaneN.GPN，信号内层按信号序 CopperConductor。
 */
export function buildCopperFileNameMap(
  proj: ProjectTables,
  copperOrder: string[],
  vendor?: string,
): Map<number, string> {
  const out = new Map<number, string>();
  if (copperOrder.length < 2) return out;
  // KiCad 比对表与 lite 一致：内层按物理序 CopperConductor{i+1}.Gi，不拆 Plane 名。
  const splitPlaneNames = vendor === "altium";
  const planeFlags: boolean[] = [];
  const functions: string[] = [];
  for (const row of proj.rows("layer_stack")) {
    const typ = String(row.layer_type || "").toLowerCase();
    const func = String(row.function_name || "").toLowerCase();
    const isCopperRow =
      typ === "signal" ||
      typ === "plane" ||
      typ === "conductor" ||
      func === "signal" ||
      func === "plane";
    if (!isCopperRow) continue;
    functions.push(func);
    planeFlags.push(typ === "plane" || func === "plane");
  }
  // 物理链两端和逻辑制片面可不同。通过正式功能选择 GTL/GBL，内信号层仍按物理序连续编号。
  let top = 0, bottom = copperOrder.length - 1;
  if (splitPlaneNames && (functions.includes("top signal") || functions.includes("bottom signal"))) {
    top = functions.indexOf("top signal");
    bottom = functions.indexOf("bottom signal");
    if (functions.length !== copperOrder.length || top < 0 || bottom < 0 ||
        functions.lastIndexOf("top signal") !== top || functions.lastIndexOf("bottom signal") !== bottom)
      throw Error("Ambiguous signal layer functions");
  }
  let signalMid = 0;
  let planeMid = 0;
  for (let i = 0; i < copperOrder.length; i++) {
    const lid = Number(normalizeCopperLayerId(copperOrder[i]!));
    if (!Number.isFinite(lid)) continue;
    if (i === top) {
      out.set(lid, "CopperTop.GTL");
      continue;
    }
    if (i === bottom) {
      out.set(lid, "CopperBottom.GBL");
      continue;
    }
    const isPlane = splitPlaneNames && planeFlags[i] === true;
    if (isPlane) {
      planeMid++;
      out.set(lid, `CopperPlane${planeMid}.GP${planeMid}`);
    } else {
      signalMid++;
      out.set(lid, `CopperConductor${signalMid + 1}.G${signalMid}`);
    }
  }
  return out;
}


export function isHoleContour(contourType: number): boolean {
  // 1=外环；2=孔；其它非 0/1 也按孔处理
  return contourType === 2 || contourType > 2;
}

/** 两路导入均写出板级绘图设置。仅识别正式来源，不检查标签、图元或焊盘名称。 */
export function projectLooksLikeKicad(proj: ProjectTables): boolean {
  return proj.rows("global").some(row => row.key === "kicad.plot.useauxorigin")
    || proj.rows("layer_stack_template").some(row => row.template_key === "kicad_import")
    || proj.rows("copper_pour_geometry").some(row =>
      row.origin === "kicad" || row.origin === "kicad_filled_polygon");
}
