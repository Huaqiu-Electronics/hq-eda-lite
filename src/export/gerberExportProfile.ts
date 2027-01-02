/**
 * Gerber 导出厂商参数集（KiCad / Altium / Allegro）。
 *
 * 三家在弧采样、LPC 弦化、plane 焊盘网过滤、FreePoly snap、整圆半弧拆分
 *（image.splitFullCircles）等上口径不同；混用会在 2540 DPI 比对下产生系统性面积差。
 * API 可显式指定厂商，缺省为 KiCad。
 */
import type { ProjectTables } from "../../orm";
import { projectLooksLikeKicad } from "./gerbvCommon";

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
  /**
   * 弧折线最大弦长（mm）。>0 时按弧长/弦长算段数（与 custom 焊盘 `sampleArcSME`、
   * V5 扫描 `ceil(sweep*r/0.05)` 同口径）；0 = 仍只用 `arcSteps`。
   * toGerbv 注入 geomSample 时换算为 DBU（×1e6）；可用
   * `overrides.sample.arcMaxSegLenMm` 单板覆盖。
   */
  arcMaxSegLenMm: number;
  /**
   * FreePoly 顶点 snap（mm）；0 = 不 snap。
   * 经 `createImage({ freePolySnapMm })` 注入 js-gerbv；KiCad 用 1e-6 对齐金标
   * 6 位小数（1e-5 会把 2.400229→2.400230，028 HSOF 比较器偏 ~0.18 mm²）。
   */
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
   * Altium TTF：Bezier 弦化后把顶点吸附到设备栅格（pixelAU=floor(heightAU/1400)，AD001 Arial 80 mil≈0.00145mm）。
   * 金标 Overlay 顶点落在该栅格上；不吸附则弦化中间点漂在栅格外，边缘 XOR 涨。
   */
  ttfSnapDeviceGrid: boolean;
  /**
   * 无 fpgm/prep 且 OS/2 单元格≈upm（定制字如 MiSTer）时，设备栅格改用 em square，
   * 避免 winCell=upm+1 导致字宽略缩（logo 右缘漂移）。
   */
  ttfUnhintedUseEmCell: boolean;
  /**
   * 无 fpgm 字轮廓各向同性缩放（× FT 像素后再 × deviceUnit）。1=不调。
   * 若 `ttfUnhintedOutlineScaleX/Y`>0 则对应轴覆盖本值。
   */
  ttfUnhintedOutlineScale: number;
  /** 无 fpgm X 轴缩放；0=用 `ttfUnhintedOutlineScale`。 */
  ttfUnhintedOutlineScaleX: number;
  /** 无 fpgm Y 轴缩放；0=用 `ttfUnhintedOutlineScale`。 */
  ttfUnhintedOutlineScaleY: number;
  /**
   * 有 fpgm 字轮廓各向同性缩放。1=不调。
   * 若 `ttfHintedOutlineScaleX/Y`>0 则对应轴覆盖本值。
   */
  ttfHintedOutlineScale: number;
  /** 有 fpgm X 轴缩放；0=用 `ttfHintedOutlineScale`。 */
  ttfHintedOutlineScaleX: number;
  /** 有 fpgm Y 轴缩放；0=用 `ttfHintedOutlineScale`。 */
  ttfHintedOutlineScaleY: number;
  /**
   * 无 fpgm 字专用弦长 DU；0=仍用 `ttfMaxChordDeviceUnits`。
   * AD001 MiSTer 扫参 **48**（与 scale 叠加）。
   */
  ttfUnhintedMaxChordDeviceUnits: number;
  /**
   * TTF 轮廓引擎：`auto`=useFreeTypeHinting 时走 FreeType（含无 fpgm）；
   * 可强制 `freetype` / `coretext` / `bitmap`（mono 描边）/ `opentype`。
   */
  ttfOutlineEngine: "auto" | "freetype" | "coretext" | "bitmap" | "opentype";
  /**
   * `auto`/`freetype` 时用 FreeType interpreter-40（`scripts/ft-glyph-outline`）。
   * 无探测程序时回落 opentype。轮廓坐标保留亚像素，弦化后再 `ttfSnapDeviceGrid`。
   */
  useFreeTypeHinting: boolean;
  /**
   * TTF 字腔：`lpc`=外环 dark + `%LPC*%` 挖腔（Altium 金标 Legend：AD013/100 批量 LPC）；
   * `nolpc`=cut-in/earcut（KiCad）；`evenodd`=同 G36 内外环（预留）。
   */
  ttfHoleFill: "lpc" | "nolpc" | "evenodd";
  /**
   * 描边默认字库（`graphic_label.stroke_font` 为空时）。
   * `newstroke` = KiCad Newstroke；`default` / `sans` / `serif` = Altium .Fnt；
   * `allegro` = Cadence `ansifont.dat` stick。
   */
  defaultStrokeFont: string;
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
  /** 作业明确提供的本地制片日期（YYYY/M/D 或 YYYY/MM/DD）。缺省保留 .Print_Date 原文。 */
  altiumPrintDate?: string;
  /** 全制造层作业同时输出工程已声明但没有曝光图元的铜、丝印、阻焊和锡膏层。 */
  altiumIncludeEmptyLayers?: boolean;
  sample: GerberSampleParams;
  font: GerberFontParams;
  /**
   * Allegro plane：仅 flash 与铺铜同网的焊盘；KiCad power 层为正片全 flash。
   */
  planePadNetFilter: boolean;
  /**
   * 旧版开关。KiCad 过孔按正式焊盘层出图，不从铺铜孔的跨度推断是否消盘。
   */
  skipViaInPourHole: boolean;
  /**
   * Cadence「Suppress unconnected internal pads」导出侧开关。
   * true：对本套 profile 启用未连通焊盘抑制；false：仅当 layer_stack.via_suppressed=1。
   * 不读 photoplot.log；与落库 via_suppressed 二选一或叠加。
   */
  suppressUnconnectedInternalPads: boolean;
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
    /**
     * Allegro：光圈尺寸与坐标经 inch 6 位量化再写回 mm（金标 MOIN）。
     * 否则精确 mm 在 format5/2540 DPI 下与金标错开 1px 边条。
     * KiCad/Altium 必须为 false。
     */
    inchApertureQuantize?: boolean;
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
  arcMaxSegLenMm: 0.05,
  freePolySnapMm: 1e-6,
  inchArcChords: false,
  lpcTangentChords: false,
  collapseNearCircle: true,
};

const ALTIUM_SAMPLE: GerberSampleParams = {
  arcSteps: 24,
  circleSegments: 64,
  roundRectArcSteps: 8,
  arcMaxSegLenMm: 0,
  freePolySnapMm: 0,
  inchArcChords: false,
  lpcTangentChords: true,
  collapseNearCircle: false,
};

const ALLEGRO_SAMPLE: GerberSampleParams = {
  arcSteps: 24,
  circleSegments: 48,
  roundRectArcSteps: 8,
  arcMaxSegLenMm: 0.05,
  freePolySnapMm: 0,
  // 金标 pour/VOID 为 G02/G03 真弧；英寸弦化曾为对齐比较器弦密，但多板 LPC
  // 拓扑已齐仍数百 mm² XOR（16/33）。改写真弧；优弧/劣弧仍信存盘 cw。
  inchArcChords: false,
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
  ttfUnhintedOutlineScale: 1,
  ttfUnhintedOutlineScaleX: 0,
  ttfUnhintedOutlineScaleY: 0,
  ttfHintedOutlineScale: 1,
  ttfHintedOutlineScaleX: 0,
  ttfHintedOutlineScaleY: 0,
  ttfUnhintedMaxChordDeviceUnits: 0,
  ttfOutlineEngine: "opentype",
  useFreeTypeHinting: false,
  ttfHoleFill: "nolpc",
  defaultStrokeFont: "newstroke",
  strokeWidthOverHeight: 0.12,
  strokeLineGap: 1.2,
  ttfLineGap: 1.2,
};

const ALTIUM_FONT: GerberFontParams = {
  defaultTtfPath: "",
  defaultTtfFamily: "",
  altiumDeviceEm: 1400,
  // AD001 Overlay：FT 亚像素+弦后吸附；不去共线点。有 fpgm 弦长 DU=41，无 fpgm DU=48。
  // 同一设备字号用于轮廓和进给。默认不按轴缩放，不对字族或样例进行校正。
  ttfMaxChordMm: 0.025,
  ttfMaxChordDeviceUnits: 41,
  ttfMaxFlatnessDeviceUnits: 0,
  ttfSnapDeviceGrid: true,
  // AD001 实测 true 反而涨到 ~2.3；保留参数默认关。
  ttfUnhintedUseEmCell: false,
  ttfUnhintedOutlineScale: 1,
  ttfUnhintedOutlineScaleX: 0,
  ttfUnhintedOutlineScaleY: 0,
  ttfHintedOutlineScale: 1,
  ttfHintedOutlineScaleX: 0,
  ttfHintedOutlineScaleY: 0,
  ttfUnhintedMaxChordDeviceUnits: 48,
  // auto：有 FT probe 即用（含无 fpgm 字）；bitmap/coretext 已 A/B 更差。
  ttfOutlineEngine: "auto",
  useFreeTypeHinting: true,
  // 金标 Legend：外环 dark + `%LPC*%` 字腔（AD013 Bot holes=464 / AD100 Top=736；
  // 非 nolpc keyhole——keyhole 桥接会大面积 XOR）。阴文 invert 仍强制 LPC。
  ttfHoleFill: "lpc",
  defaultStrokeFont: "default",
  strokeWidthOverHeight: 0.15,
  strokeLineGap: 1.68,
  ttfLineGap: 1.0,
};

const ALLEGRO_FONT: GerberFontParams = {
  ...KICAD_FONT,
  defaultStrokeFont: "allegro",
  strokeWidthOverHeight: 0.15,
};

/** 内置三套；勿在调用处散落魔法数。 */
export const GERBER_EXPORT_PROFILES: Record<GerberExportVendor, GerberExportProfile> = {
  kicad: {
    vendor: "kicad",
    sample: { ...KICAD_SAMPLE },
    font: { ...KICAD_FONT },
    planePadNetFilter: false,
    skipViaInPourHole: false,
    suppressUnconnectedInternalPads: false,
    mergeMaskMinWidth: true,
    collapseFullRoundRectToOval: false,
    signalClearAntipad: false,
    // KiCad 整圆拆半弧，避免单段 360° 在比较器丢墨。勿开 inch 光圈量化。
    image: {
      unit: "mm",
      precision: 6,
      splitFullCircles: true,
      inchApertureQuantize: false,
    },
  },
  altium: {
    vendor: "altium",
    sample: { ...ALTIUM_SAMPLE },
    font: { ...ALTIUM_FONT },
    planePadNetFilter: false,
    // Altium 金标对紧凑开窗内过孔仍 Dark（AD024 In* PASS 依赖 pad 径 flash）。
    // 一律 skip / 异网改 drill 均误伤 AD024/AD071；AD028 异网 ViaPad=drill 另案。
    skipViaInPourHole: false,
    suppressUnconnectedInternalPads: false,
    mergeMaskMinWidth: false,
    collapseFullRoundRectToOval: false,
    signalClearAntipad: false,
    // Altium Overlay 金标：单段 G03 整圆，勿拆。勿开 inch 光圈量化。
    image: {
      unit: "mm",
      precision: 6,
      splitFullCircles: false,
      inchApertureQuantize: false,
    },
  },
  allegro: {
    vendor: "allegro",
    sample: { ...ALLEGRO_SAMPLE },
    font: { ...ALLEGRO_FONT },
    planePadNetFilter: true,
    // 金标正片 SIG/内层对紧凑 ACTUAL VOID 内过孔仍 Dark D03（07 SIG2：2738 vs 曾 skip→2304）。
    // VOID 只开窗；pad/via dark 须回填。与 Altium 一致；禁连通模式启发。
    skipViaInPourHole: false,
    // 默认关：按层走 layer_stack.via_suppressed；需要整板开关时用 overrides。
    suppressUnconnectedInternalPads: false,
    mergeMaskMinWidth: false,
    // Allegro 满圆角常与 O 对齐；与历史 toGerbv 折叠行为一致。
    collapseFullRoundRectToOval: true,
    // 金标 SIG Clear D03 antipad；LPC 弦孔在 2540 DPI 多挖弦高。
    signalClearAntipad: true,
    // 金标 MOIN 6 位光圈；mm 精确保留会在 2540DPI 多 1px 边。
    // FAB NCDRILL 已改 MACRO11 图元展开（非 G03），无需 splitFullCircles；
    // 开启会使丝印/装配整圆多墨（SST/AST 略升）。
    image: {
      unit: "mm",
      precision: 6,
      splitFullCircles: false,
      inchApertureQuantize: true,
    },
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
  // 匹配导入器明确记录的来源优先于其他格式的旧式命名约定。
  if (projectLooksLikeKicad(proj)) return "kicad";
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
  // V5 铺铜 origin 写成 import: normalized DTO，但板框/丝印仍带 allegro_ / ALLEGRO_ 标记。
  const isAllegroFigure = proj
    .rows("area_figure")
    .some((r) => String(r.figure_name || "").toLowerCase().startsWith("allegro_"));
  if (isAllegroFigure) return "allegro";
  const isAllegroUsage = proj
    .rows("graphic_path")
    .some((r) => String(r.usage_raw || "").toUpperCase().startsWith("ALLEGRO_"));
  if (isAllegroUsage) return "allegro";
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
  /** Altium 厂商：非 Profile 弧按弧长取弦（锡膏/丝印 Region）。 */
  altiumProfile?: boolean;
  /**
   * Altium 非 Profile 弧弦长（mm）；默认 0.05（锡膏/丝印）。
   * 阻焊键孔金标约 5°/弦（r=2.2 → ~0.19）；过密会在 2540DPI 留边（AD005 F Mask ~1.7）。
   */
  altiumArcChordMm?: number;
  /** Altium Profile 挖槽：90°/180° 切线弦。 */
  lpcTangentChords?: boolean;
  inchArcChords?: boolean;
  /**
   * 劣弧纠正（外环+孔）：ShapeBased 自由铜区曾一律 CW，优弧填大孔（AD008 F.Cu ~18）。
   * 恰半圆仍信存盘 cw（AD005 键孔）。
   */
  minorArcFix?: boolean;
  /**
   * 仅孔轮廓一律劣弧（Altium）。Allegro 勿用：盒内合法优弧被扭后 06/16/07 升。
   */
  holeMinorArcFix?: boolean;
  /**
   * 孔弧：仅当优弧中点落在该孔顶点 AABB 外且翻向后入盒时改 cw（几何自洽，非连通启发）。
   */
  holeArcAabbClamp?: boolean;
}

/**
 * 铺铜 LPC：Allegro 真弧（inchArcChords 关）；Altium 外环/孔劣弧；切线弦留给外形挖槽。
 * KiCad 返回等价于「真弧」的选项（collapse 开、无弦化）。
 */
export function pourLpcOptsFromProfile(profile: GerberExportProfile): GerberLpcOpts {
  return {
    collapseNearCircle: profile.sample.collapseNearCircle,
    inchArcChords: profile.sample.inchArcChords || undefined,
    // 外环/孔信导入存盘 cw（Altium SA/EA·a1/a2 可 >180°，AD070 300° 内凹）。
    // 劣弧纠正会把优弧扭成短弧（AD070 lite F.Cu ~50）。Allegro 开纠正也会扭外环。
    minorArcFix: false,
    holeMinorArcFix: false,
    holeArcAabbClamp: false,
  };
}

/**
 * 图元/挖槽 LPC：Altium 弧弦化；Profile 切线弦由 `enableTangent` 打开。
 */
export function figureLpcOptsFromProfile(
  profile: GerberExportProfile,
  enableTangent: boolean,
): GerberLpcOpts {
  return {
    collapseNearCircle: profile.sample.collapseNearCircle,
    altiumProfile: profile.vendor === "altium",
    lpcTangentChords:
      enableTangent && profile.sample.lpcTangentChords || undefined,
    inchArcChords: profile.sample.inchArcChords || undefined,
  };
}

/** @deprecated 用 pourLpcOptsFromProfile / figureLpcOptsFromProfile */
export function lpcOptsFromProfile(profile: GerberExportProfile): GerberLpcOpts {
  return pourLpcOptsFromProfile(profile);
}
