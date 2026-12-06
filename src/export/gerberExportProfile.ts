/**
 * Gerber 导出厂商参数集（KiCad / Altium / Allegro）。
 *
 * 三家在弧采样、LPC 弦化、plane 焊盘网过滤、FreePoly snap、整圆半弧拆分
 *（image.splitFullCircles）等上口径不同；混用会在 2540 DPI 比对下产生系统性面积差。
 * API 可显式指定厂商，缺省为 KiCad。
 */
import type { ProjectTables } from "../../orm";

/** 内置厂商 id；`auto` 仅用于按工程启发式推断。 */
export type GerberExportVendor = "kicad" | "altium" | "allegro";

/** 解析用：含 auto / 大小写别名。 */
export type GerberExportVendorInput =
  | GerberExportVendor
  | "auto"
  | "ad"
  | "cadence"
  | string;

/** 几何采样 / 弦化相关（弧、圆、圆角、LPC）。 */
export interface GerberSampleParams {
  /** 圆弧折线采样基数（半圆约 steps 段量级）；KiCad 用真弧时仅作 fallback。 */
  arcSteps: number;
  /** 整圆 / 椭圆折线边数（无原生 G02/G03 时）。 */
  circleSegments: number;
  /** 圆角矩形每角弧段数。 */
  roundRectArcSteps: number;
  /** FreePoly 顶点 snap（mm）；0 = 不 snap。KiCad/V5 用 1e-5 抑 2540 翻像素。 */
  freePolySnapMm: number;
  /**
   * Allegro：按英寸弧长/0.05 内接弦（金标英寸 Gerber）；真弧会多挖弦高。
   */
  inchArcChords: boolean;
  /**
   * Altium：LPC 轮廓用切线交点弦（1/4 圆 8 段、半圆 12 段），勿 collapse→G03。
   */
  lpcTangentChords: boolean;
  /** appendRegionLpc：近圆孔是否收成 G03；Altium/Allegro 铜皮 clearance 为 false。 */
  collapseNearCircle: boolean;
}

/**
 * 文字 / 字体导出参数（默认字体、TTF 栅格与字腔、Stroke 缺省比例）。
 * 经 toGerbv → js-gerbv `addText`；可用 `overrides.font` 单板微调。
 */
export interface GerberFontParams {
  /**
   * 缺 `project_font` / 精确族名命中时的默认 TTF 路径。
   * 空串 = 不强制（仍可走 `HQPCB_FONT` / 系统候选；Altium 禁止误回退）。
   */
  defaultTtfPath: string;
  /** 同上，按族名解析（`resolveFontFile`）；路径优先。 */
  defaultTtfFamily: string;
  /** Altium TTF GDI 名义设备高度（AD001 验证 1400）。 */
  altiumDeviceEm: number;
  /** TTF 轮廓折线最大弦长 mm（金标 Overlay 众数约 0.02）。 */
  ttfMaxChordMm: number;
  /**
   * Altium TTF：弦长按设备栅格计（× deviceUnit）。0=只用 `ttfMaxChordMm`。
   * 大字（如 MiSTer logo H=7.5）若仍用固定 mm 弦会过密；AD001 扫参最优 32。
   */
  ttfMaxChordDeviceUnits: number;
  /**
   * GDI 风格贝塞尔弦高（× deviceUnit）。>0 时用自适应细分，忽略弦长步进。
   * 0=仍用 `ttfMaxChordDeviceUnits` / `ttfMaxChordMm`。
   */
  ttfMaxFlatnessDeviceUnits: number;
  /**
   * Altium TTF：Bezier 弦化后把顶点吸附到 GDI 设备栅格（≈H/realizedCell，AD001≈0.00145mm）。
   * 金标 Overlay 顶点落在该栅格上；不吸附则弦化中间点漂在栅格外，边缘 XOR 涨。
   */
  ttfSnapDeviceGrid: boolean;
  /**
   * 无 fpgm/prep 且 OS/2 单元格≈upm（定制字如 MiSTer）时，设备栅格改用 em square，
   * 避免 winCell=upm+1 导致字宽略缩（logo 右缘漂移）。
   */
  ttfUnhintedUseEmCell: boolean;
  /**
   * TTF 轮廓引擎：`auto`=有 fpgm→FreeType、无 fpgm→opentype；
   * 可强制 `freetype` / `coretext` / `opentype`（AD001 CoreText 未降 XOR）。
   */
  ttfOutlineEngine: "auto" | "freetype" | "coretext" | "opentype";
  /**
   * 有 TrueType fpgm/prep 时用 FreeType interpreter-40 提示轮廓。
   * 无探测程序或无 fpgm（如 MiSTer logo）时回落 opentype。
   */
  useFreeTypeHinting: boolean;
  /** TTF 字腔：`lpc`=外环 dark+%LPC*%（对齐 Altium 金标）；`nolpc`=earcut。 */
  ttfHoleFill: "lpc" | "nolpc";
  /** Altium 标签缺笔宽时 stroke ≈ 此比例 × 字高（历史 0.15）。 */
  strokeWidthOverHeight: number;
  /** Altium Stroke 且 `line_gap=0` 时的行距倍数（历史 1.68）。 */
  strokeLineGap: number;
  /** Altium TTF 且 `line_gap=0` 时的行距倍数（历史 1.0，再按 valign 分流 pitch）。 */
  ttfLineGap: number;
}

/** 单套完整导出参数（采样 + 字体 + 行为开关 + 图像精度）。 */
export interface GerberExportProfile {
  vendor: GerberExportVendor;
  sample: GerberSampleParams;
  font: GerberFontParams;
  /**
   * Allegro plane：仅 flash 与铺铜同网的焊盘；KiCad power 层为正片全 flash。
   */
  planePadNetFilter: boolean;
  /**
   * 内层 via 落在 pour VOID 内时跳过再 flash（KiCad/Allegro）；Altium 内层仍留 ViaPad。
   */
  skipViaInPourHole: boolean;
  /** KiCad `solder_mask_min_width>0` 时合并阻焊开窗。 */
  mergeMaskMinWidth: boolean;
  /**
   * 满圆角 roundrect（r≥min/2）收成 Gerber O；KiCad Paste/Cu 仍写 AMRoundRect。
   */
  collapseFullRoundRectToOval: boolean;
  /**
   * Allegro 信号层圆形 antipad → Clear D03（金标 SIG 用闪铜，非 LPC 弦孔）。
   * KiCad/Altium 信号层仍走 LPC。
   */
  signalClearAntipad: boolean;
  /**
   * 图像/坐标写出：单位、小数位、整圆弧是否拆半。
   * `splitFullCircles` 对齐 KiCad（两段 180°）；Altium 金标要单段 360° G03。
   */
  image: {
    unit: "mm";
    precision: number;
    /** |Δθ|=360 时拆两段 180°（比较器对单段整圆常丢墨）。 */
    splitFullCircles: boolean;
  };
}

/** API / CLI 传入项。 */
export interface GerberExportOptions {
  /**
   * 厂商参数集。缺省 `kicad`；`auto` 按工程启发式选套。
   * 别名：`ad`→altium，`cadence`→allegro。
   */
  vendor?: GerberExportVendorInput;
  /** 浅覆盖 profile / sample / font 个别字段（在选定厂商底稿上改）。 */
  overrides?: Partial<Omit<GerberExportProfile, "sample" | "font" | "image" | "vendor">> & {
    sample?: Partial<GerberSampleParams>;
    font?: Partial<GerberFontParams>;
    image?: Partial<GerberExportProfile["image"]>;
  };
}

/** 默认厂商：与 KiCad100 双路径金标对齐。 */
export const DEFAULT_GERBER_EXPORT_VENDOR: GerberExportVendor = "kicad";

const KICAD_SAMPLE: GerberSampleParams = {
  arcSteps: 24,
  circleSegments: 64,
  roundRectArcSteps: 8,
  freePolySnapMm: 1e-5,
  inchArcChords: false,
  lpcTangentChords: false,
  collapseNearCircle: true,
};

const ALTIUM_SAMPLE: GerberSampleParams = {
  arcSteps: 24,
  circleSegments: 64,
  roundRectArcSteps: 8,
  freePolySnapMm: 0,
  inchArcChords: false,
  lpcTangentChords: true,
  collapseNearCircle: false,
};

const ALLEGRO_SAMPLE: GerberSampleParams = {
  arcSteps: 24,
  circleSegments: 48,
  roundRectArcSteps: 8,
  freePolySnapMm: 0,
  inchArcChords: true,
  lpcTangentChords: false,
  collapseNearCircle: false,
};

const KICAD_FONT: GerberFontParams = {
  defaultTtfPath: "",
  defaultTtfFamily: "",
  altiumDeviceEm: 1400,
  ttfMaxChordMm: 0.02,
  ttfMaxChordDeviceUnits: 0,
  ttfMaxFlatnessDeviceUnits: 0,
  ttfSnapDeviceGrid: false,
  ttfUnhintedUseEmCell: false,
  ttfOutlineEngine: "opentype",
  useFreeTypeHinting: false,
  ttfHoleFill: "nolpc",
  strokeWidthOverHeight: 0.12,
  strokeLineGap: 1.2,
  ttfLineGap: 1.2,
};

const ALTIUM_FONT: GerberFontParams = {
  defaultTtfPath: "",
  defaultTtfFamily: "",
  altiumDeviceEm: 1400,
  // AD001 Overlay：设备弦长扫参最优 32（1.1934）；flatness 可 A/B。
  ttfMaxChordMm: 0.025,
  ttfMaxChordDeviceUnits: 32,
  ttfMaxFlatnessDeviceUnits: 0,
  ttfSnapDeviceGrid: true,
  // AD001 实测 true 反而涨到 ~2.3；保留参数默认关。
  ttfUnhintedUseEmCell: false,
  ttfOutlineEngine: "auto",
  useFreeTypeHinting: true,
  ttfHoleFill: "lpc",
  strokeWidthOverHeight: 0.15,
  strokeLineGap: 1.68,
  ttfLineGap: 1.0,
};

const ALLEGRO_FONT: GerberFontParams = {
  ...KICAD_FONT,
  strokeWidthOverHeight: 0.15,
};

/** 内置三套；勿在调用处散落魔法数。 */
export const GERBER_EXPORT_PROFILES: Record<GerberExportVendor, GerberExportProfile> = {
  kicad: {
    vendor: "kicad",
    sample: { ...KICAD_SAMPLE },
    font: { ...KICAD_FONT },
    planePadNetFilter: false,
    skipViaInPourHole: true,
    mergeMaskMinWidth: true,
    collapseFullRoundRectToOval: false,
    signalClearAntipad: false,
    // KiCad 整圆拆半弧，避免单段 360° 在比较器丢墨。
    image: { unit: "mm", precision: 6, splitFullCircles: true },
  },
  altium: {
    vendor: "altium",
    sample: { ...ALTIUM_SAMPLE },
    font: { ...ALTIUM_FONT },
    planePadNetFilter: false,
    skipViaInPourHole: false,
    mergeMaskMinWidth: false,
    collapseFullRoundRectToOval: false,
    signalClearAntipad: false,
    // Altium Overlay 金标：单段 G03 整圆，勿拆。
    image: { unit: "mm", precision: 6, splitFullCircles: false },
  },
  allegro: {
    vendor: "allegro",
    sample: { ...ALLEGRO_SAMPLE },
    font: { ...ALLEGRO_FONT },
    planePadNetFilter: true,
    skipViaInPourHole: true,
    mergeMaskMinWidth: false,
    // Allegro 满圆角常与 O 对齐；与历史 toGerbv 折叠行为一致。
    collapseFullRoundRectToOval: true,
    // 金标 SIG Clear D03 antipad；LPC 弦孔在 2540 DPI 多挖弦高。
    signalClearAntipad: true,
    image: { unit: "mm", precision: 6, splitFullCircles: false },
  },
};

/** 规范化厂商 id；无法识别时回落默认 KiCad。 */
export function normalizeGerberExportVendor(
  raw?: GerberExportVendorInput | null,
): GerberExportVendor | "auto" {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (!s) return DEFAULT_GERBER_EXPORT_VENDOR;
  if (s === "auto") return "auto";
  if (s === "kicad" || s === "ki" || s === "pcbnew") return "kicad";
  if (s === "altium" || s === "ad" || s === "protel") return "altium";
  if (s === "allegro" || s === "cadence" || s === "orcad") return "allegro";
  return DEFAULT_GERBER_EXPORT_VENDOR;
}

/**
 * 按工程表启发式推断厂商（仅 `vendor:"auto"` 使用）。
 * padstack `ad_*` → Altium；pour origin / `allegro_*` padstack → Allegro；否则 KiCad。
 */
export function detectGerberExportVendor(proj: ProjectTables): GerberExportVendor {
  const isAltium = proj
    .rows("padstack_def")
    .some((r) => String(r.padstack_name || "").toLowerCase().startsWith("ad_"));
  if (isAltium) return "altium";
  const isAllegroPour = proj
    .rows("copper_pour_geometry")
    .some((r) => String(r.origin || "").toLowerCase() === "allegro");
  if (isAllegroPour) return "allegro";
  // 无铺铜 origin 的 Allegro 板（如样板 01）仍有 allegro_via_* padstack。
  const isAllegroPad = proj
    .rows("padstack_def")
    .some((r) => String(r.padstack_name || "").toLowerCase().startsWith("allegro_"));
  if (isAllegroPad) return "allegro";
  for (const row of proj.rows("layer_stack_template")) {
    if (String(row.template_key || "").toLowerCase().includes("kicad")) return "kicad";
  }
  return DEFAULT_GERBER_EXPORT_VENDOR;
}

function applyOverrides(
  base: GerberExportProfile,
  overrides?: GerberExportOptions["overrides"],
): GerberExportProfile {
  if (!overrides) return base;
  const sample = { ...base.sample, ...(overrides.sample || {}) };
  const font = { ...base.font, ...(overrides.font || {}) };
  // image 浅合并，避免只改 precision / splitFullCircles 时冲掉另一字段。
  const image = { ...base.image, ...(overrides.image || {}) };
  return {
    ...base,
    ...overrides,
    vendor: base.vendor,
    sample,
    font,
    image,
  };
}

/**
 * 解析最终导出参数：
 * - 显式 `vendor` → 对应内置套（`auto` 则启发式）
 * - 未传 vendor 但有工程 → `auto`（Altium/Allegro/KiCad 按表推断）
 * - 无工程 → 默认 KiCad
 */
export function resolveGerberExportProfile(
  opts?: GerberExportOptions | null,
  proj?: ProjectTables | null,
): GerberExportProfile {
  const rawVendor =
    opts?.vendor != null && String(opts.vendor).trim() !== ""
      ? opts.vendor
      : proj
        ? "auto"
        : DEFAULT_GERBER_EXPORT_VENDOR;
  const norm = normalizeGerberExportVendor(rawVendor);
  const vendor: GerberExportVendor =
    norm === "auto"
      ? proj
        ? detectGerberExportVendor(proj)
        : DEFAULT_GERBER_EXPORT_VENDOR
      : norm;
  const base = GERBER_EXPORT_PROFILES[vendor];
  return applyOverrides(base, opts?.overrides);
}

/** LPC / appendRegionLpc 选项（由 profile.sample 投影）。 */
export interface GerberLpcOpts {
  collapseNearCircle: boolean;
  altiumProfile?: boolean;
  inchArcChords?: boolean;
}

/**
 * 铺铜 LPC：Allegro 英寸弦、Altium 仅禁 collapse；切线弦留给外形挖槽。
 * KiCad 返回等价于「真弧」的选项（collapse 开、无弦化）。
 */
export function pourLpcOptsFromProfile(profile: GerberExportProfile): GerberLpcOpts {
  return {
    collapseNearCircle: profile.sample.collapseNearCircle,
    inchArcChords: profile.sample.inchArcChords || undefined,
  };
}

/**
 * 图元/挖槽 LPC：Altium Profile 切线弦（`enableTangent` 由调用方按层决定）。
 */
export function figureLpcOptsFromProfile(
  profile: GerberExportProfile,
  enableTangent: boolean,
): GerberLpcOpts {
  return {
    collapseNearCircle: profile.sample.collapseNearCircle,
    altiumProfile: enableTangent && profile.sample.lpcTangentChords,
    inchArcChords: profile.sample.inchArcChords || undefined,
  };
}

/** @deprecated 用 pourLpcOptsFromProfile / figureLpcOptsFromProfile */
export function lpcOptsFromProfile(profile: GerberExportProfile): GerberLpcOpts {
  return pourLpcOptsFromProfile(profile);
}
