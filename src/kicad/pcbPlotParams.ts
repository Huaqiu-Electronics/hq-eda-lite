/**
 * KiCad `setup.pcbplotparams` + 阻焊相关 setup 字段。
 * 与 Pcbnew PCB_PLOT_PARAMS / board setup 对齐；导入写入 global，导出再读回。
 */
import { atomAt, child, type KicadNode } from "./sexp";
import { numReal } from "./scanUtil";

/** Gerber 相关的板级光绘参数（缺省值对齐 KiCad 常见板文件）。 */
export interface KicadPcbPlotParams {
  /** `(useauxorigin yes)` → Gerber 原点用 aux_axis_origin */
  useAuxOrigin: boolean;
  auxOriginXMm: number;
  auxOriginYMm: number;
  /** `(subtractmaskfromsilk yes)` → 丝印按阻焊开窗 LPC */
  subtractMaskFromSilk: boolean;
  plotReference: boolean;
  plotValue: boolean;
  plotInvisibleText: boolean;
  /** ISO 虚线；缺省 12 / 3 */
  dashLengthRatio: number;
  gapLengthRatio: number;
  /**
   * Gerber 坐标小数位：仅 `pcbplotparams.gerberprecision`（勿用 svgprecision）。
   * 缺省 6，与历史 createImage({ precision: 6 }) 及多数 mm Gerber 一致。
   * `svgprecision` 只影响 SVG，接入 Gerber 会导致 023/055 等 PASS 回退。
   */
  gerberPrecision: number;
  /** 是否板文件显式写了 gerberprecision（未写则导出保持 profile 默认精度）。 */
  hasGerberPrecision: boolean;
  disableApertureMacros: boolean;
  useGerberExtensions: boolean;
  useGerberAttributes: boolean;
  useGerberAdvancedAttributes: boolean;
  createGerberJobFile: boolean;
  plotFrameRef: boolean;
  /** setup.`solder_mask_min_width`；>0 时 PlotSolderMaskLayer 合并开窗 */
  solderMaskMinWidthMm: number;
  /** setup.`pad_to_mask_clearance` / `solder_mask_margin` */
  padToMaskClearanceMm: number;
  hasPadToMaskClearance: boolean;
}

export const DEFAULT_KICAD_PCB_PLOT_PARAMS: KicadPcbPlotParams = {
  useAuxOrigin: false,
  auxOriginXMm: 0,
  auxOriginYMm: 0,
  subtractMaskFromSilk: false,
  plotReference: true,
  plotValue: true,
  plotInvisibleText: false,
  dashLengthRatio: 12,
  gapLengthRatio: 3,
  gerberPrecision: 6,
  hasGerberPrecision: false,
  disableApertureMacros: false,
  useGerberExtensions: false,
  useGerberAttributes: true,
  useGerberAdvancedAttributes: true,
  createGerberJobFile: true,
  plotFrameRef: false,
  solderMaskMinWidthMm: 0,
  padToMaskClearanceMm: 0,
  hasPadToMaskClearance: false,
};

/** global 表键前缀；导出侧只认这套，避免再扫 sibling .kicad_pcb。 */
export const KICAD_PLOT_GLOBAL_PREFIX = "kicad.plot.";

function yes(node: KicadNode | null | undefined, fallback: boolean): boolean {
  if (!node) return fallback;
  const v = atomAt(node, 1).trim().toLowerCase();
  if (v === "false" || v === "no" || v === "0") return false;
  if (v === "true" || v === "yes" || v === "1") return true;
  return fallback;
}

/**
 * 从 setup 节点解析光绘参数（含 pcbplotparams 与阻焊 min_width）。
 * @param setupNode `(setup …)`；缺省返回 DEFAULT。
 */
export function parseKicadPcbPlotParams(
  setupNode: KicadNode | null | undefined,
): KicadPcbPlotParams {
  const out: KicadPcbPlotParams = { ...DEFAULT_KICAD_PCB_PLOT_PARAMS };
  if (!setupNode) return out;

  const smm =
    child(setupNode, "pad_to_mask_clearance") ||
    child(setupNode, "solder_mask_margin");
  if (smm) {
    out.hasPadToMaskClearance = true;
    out.padToMaskClearanceMm = numReal(atomAt(smm, 1));
  }
  const minW = child(setupNode, "solder_mask_min_width");
  if (minW) out.solderMaskMinWidthMm = numReal(atomAt(minW, 1));

  // aux 在 setup 根上，不在 pcbplotparams 内。
  const aux = child(setupNode, "aux_axis_origin");
  if (aux) {
    out.auxOriginXMm = numReal(atomAt(aux, 1));
    out.auxOriginYMm = numReal(atomAt(aux, 2));
  }

  const plot = child(setupNode, "pcbplotparams");
  if (!plot) return out;

  out.useAuxOrigin = yes(child(plot, "useauxorigin"), out.useAuxOrigin);
  out.subtractMaskFromSilk = yes(
    child(plot, "subtractmaskfromsilk"),
    out.subtractMaskFromSilk,
  );
  out.plotReference = yes(child(plot, "plotreference"), out.plotReference);
  out.plotValue = yes(child(plot, "plotvalue"), out.plotValue);
  out.plotInvisibleText = yes(
    child(plot, "plotinvisibletext"),
    out.plotInvisibleText,
  );
  out.plotFrameRef = yes(child(plot, "plotframeref"), out.plotFrameRef);
  out.disableApertureMacros = yes(
    child(plot, "disableapertmacros"),
    out.disableApertureMacros,
  );
  out.useGerberExtensions = yes(
    child(plot, "usegerberextensions"),
    out.useGerberExtensions,
  );
  out.useGerberAttributes = yes(
    child(plot, "usegerberattributes"),
    out.useGerberAttributes,
  );
  out.useGerberAdvancedAttributes = yes(
    child(plot, "usegerberadvancedattributes"),
    out.useGerberAdvancedAttributes,
  );
  out.createGerberJobFile = yes(
    child(plot, "creategerberjobfile"),
    out.createGerberJobFile,
  );

  const dr = child(plot, "dashed_line_dash_ratio");
  if (dr) out.dashLengthRatio = numReal(atomAt(dr, 1), out.dashLengthRatio);
  const gr = child(plot, "dashed_line_gap_ratio");
  if (gr) out.gapLengthRatio = numReal(atomAt(gr, 1), out.gapLengthRatio);

  // 仅 gerberprecision；svgprecision 属于 SVG，不得映射到 RS-274X。
  const gp = child(plot, "gerberprecision");
  if (gp) {
    const n = Math.round(numReal(atomAt(gp, 1), out.gerberPrecision));
    if (n >= 3 && n <= 7) {
      out.gerberPrecision = n;
      out.hasGerberPrecision = true;
    }
  }
  return out;
}

/** 扁平写入 global：`kicad.plot.<field>` + 兼容旧键 `kicad.solder_mask_min_width`。 */
export function kicadPlotParamsToGlobalEntries(
  p: KicadPcbPlotParams,
): Array<{ key: string; value: string }> {
  const b = (v: boolean) => (v ? "1" : "0");
  const pref = KICAD_PLOT_GLOBAL_PREFIX;
  return [
    { key: `${pref}useauxorigin`, value: b(p.useAuxOrigin) },
    { key: `${pref}aux_origin_x_mm`, value: String(p.auxOriginXMm) },
    { key: `${pref}aux_origin_y_mm`, value: String(p.auxOriginYMm) },
    { key: `${pref}subtractmaskfromsilk`, value: b(p.subtractMaskFromSilk) },
    { key: `${pref}plotreference`, value: b(p.plotReference) },
    { key: `${pref}plotvalue`, value: b(p.plotValue) },
    { key: `${pref}plotinvisibletext`, value: b(p.plotInvisibleText) },
    { key: `${pref}dashed_line_dash_ratio`, value: String(p.dashLengthRatio) },
    { key: `${pref}dashed_line_gap_ratio`, value: String(p.gapLengthRatio) },
    {
      key: `${pref}gerberprecision`,
      value: p.hasGerberPrecision ? String(p.gerberPrecision) : "",
    },
    { key: `${pref}disableapertmacros`, value: b(p.disableApertureMacros) },
    { key: `${pref}usegerberextensions`, value: b(p.useGerberExtensions) },
    { key: `${pref}usegerberattributes`, value: b(p.useGerberAttributes) },
    {
      key: `${pref}usegerberadvancedattributes`,
      value: b(p.useGerberAdvancedAttributes),
    },
    { key: `${pref}creategerberjobfile`, value: b(p.createGerberJobFile) },
    { key: `${pref}plotframeref`, value: b(p.plotFrameRef) },
    { key: `${pref}solder_mask_min_width`, value: String(p.solderMaskMinWidthMm) },
    {
      key: `${pref}pad_to_mask_clearance`,
      value: p.hasPadToMaskClearance ? String(p.padToMaskClearanceMm) : "",
    },
    // 兼容 toGerbv 旧读取路径
    { key: "kicad.solder_mask_min_width", value: String(p.solderMaskMinWidthMm) },
    {
      key: "plot.subtractmaskfromsilk",
      value: b(p.subtractMaskFromSilk),
    },
  ];
}

function truthy(v: string): boolean {
  const s = v.trim().toLowerCase();
  return s === "1" || s === "yes" || s === "true";
}

/** 从 HQPCBX global 行还原；缺键保留 DEFAULT。 */
export function kicadPlotParamsFromGlobalRows(
  rows: Iterable<{ key?: unknown; value?: unknown }>,
): KicadPcbPlotParams {
  const map = new Map<string, string>();
  for (const row of rows) {
    const k = String(row.key || "").trim();
    if (!k) continue;
    map.set(k, String(row.value ?? ""));
  }
  const g = (key: string) => map.get(key) ?? map.get(KICAD_PLOT_GLOBAL_PREFIX + key);
  const out: KicadPcbPlotParams = { ...DEFAULT_KICAD_PCB_PLOT_PARAMS };
  const pref = KICAD_PLOT_GLOBAL_PREFIX;

  const use = g(`${pref}useauxorigin`);
  if (use != null && use !== "") out.useAuxOrigin = truthy(use);
  const ax = g(`${pref}aux_origin_x_mm`);
  if (ax) out.auxOriginXMm = Number(ax) || 0;
  const ay = g(`${pref}aux_origin_y_mm`);
  if (ay) out.auxOriginYMm = Number(ay) || 0;

  const sub =
    g(`${pref}subtractmaskfromsilk`) ?? g("plot.subtractmaskfromsilk");
  if (sub != null && sub !== "") out.subtractMaskFromSilk = truthy(sub);

  const pr = g(`${pref}plotreference`);
  if (pr != null && pr !== "") out.plotReference = truthy(pr);
  const pv = g(`${pref}plotvalue`);
  if (pv != null && pv !== "") out.plotValue = truthy(pv);
  const pi = g(`${pref}plotinvisibletext`);
  if (pi != null && pi !== "") out.plotInvisibleText = truthy(pi);

  const dr = g(`${pref}dashed_line_dash_ratio`);
  if (dr) out.dashLengthRatio = Number(dr) || out.dashLengthRatio;
  const gr = g(`${pref}dashed_line_gap_ratio`);
  if (gr) out.gapLengthRatio = Number(gr) || out.gapLengthRatio;

  const prec = g(`${pref}gerberprecision`);
  if (prec != null && prec !== "") {
    const n = Math.round(Number(prec));
    if (n >= 3 && n <= 7) {
      out.gerberPrecision = n;
      out.hasGerberPrecision = true;
    }
  }

  const dam = g(`${pref}disableapertmacros`);
  if (dam != null && dam !== "") out.disableApertureMacros = truthy(dam);

  const minW =
    g(`${pref}solder_mask_min_width`) ?? g("kicad.solder_mask_min_width");
  if (minW != null && minW !== "") {
    const v = Number(minW);
    if (Number.isFinite(v) && v >= 0) out.solderMaskMinWidthMm = v;
  }
  const pad = g(`${pref}pad_to_mask_clearance`);
  if (pad != null && pad !== "") {
    out.hasPadToMaskClearance = true;
    out.padToMaskClearanceMm = Number(pad) || 0;
  }
  return out;
}
