/**
 * 加载 @huaqiu/js-gerbv（npm；≥0.2 为 pure-js，无需 native prebuild）。
 */

/** 任意轮廓孔：createHole(x,y) 已含起点；add* 只给下一点 */
export interface GerbvHole {
  addPolygonLine(x: number, y: number): GerbvHole;
  addPolygonArc(
    cx: number,
    cy: number,
    x: number,
    y: number,
    clockwise?: boolean
  ): GerbvHole;
  addPolygonBezier2(
    c1x: number,
    c1y: number,
    x: number,
    y: number
  ): GerbvHole;
  addPolygonBezier3(
    c1x: number,
    c1y: number,
    c2x: number,
    c2y: number,
    x: number,
    y: number
  ): GerbvHole;
  endHole(): void;
}

/** region：createPolygon(x,y) 含起点；add* 只给下一点 */
export interface GerbvPolygon {
  addPolygonLine(x: number, y: number): GerbvPolygon;
  addPolygonArc(
    cx: number,
    cy: number,
    x: number,
    y: number,
    clockwise?: boolean
  ): GerbvPolygon;
  addPolygonBezier2(
    c1x: number,
    c1y: number,
    x: number,
    y: number
  ): GerbvPolygon;
  addPolygonBezier3(
    c1x: number,
    c1y: number,
    c2x: number,
    c2y: number,
    x: number,
    y: number
  ): GerbvPolygon;
  createHole(x: number, y: number): GerbvHole;
  addCircleHole(cx: number, cy: number, diam: number): GerbvPolygon;
  endArea(): void;
}

/** 多段线：createPolyline(x,y,w) 含起点；add* 只给下一点 */
export interface GerbvPolyline {
  addPolylineLine(x: number, y: number): GerbvPolyline;
  addPolylineArc(
    cx: number,
    cy: number,
    x: number,
    y: number,
    clockwise?: boolean
  ): GerbvPolyline;
  addPolylineBezier2(
    c1x: number,
    c1y: number,
    x: number,
    y: number
  ): GerbvPolyline;
  addPolylineBezier3(
    c1x: number,
    c1y: number,
    c2x: number,
    c2y: number,
    x: number,
    y: number
  ): GerbvPolyline;
  endPolyline(): void;
}

/** createImage 返回的方法式 image 对象 */
export interface GerbvImage {
  addLine(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    width: number,
    clear?: boolean
  ): GerbvImage;
  addArc?(
    cx: number,
    cy: number,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    width: number,
    clockwise?: boolean,
    clear?: boolean
  ): GerbvImage;
  addBezier2?(
    x1: number,
    y1: number,
    c1x: number,
    c1y: number,
    x2: number,
    y2: number,
    width: number
  ): GerbvImage;
  addBezier3?(
    x1: number,
    y1: number,
    c1x: number,
    c1y: number,
    c2x: number,
    c2y: number,
    x2: number,
    y2: number,
    width: number
  ): GerbvImage;
  addFlashCircle(x: number, y: number, diam: number, clear?: boolean): GerbvImage;
  /** 标准 P 光圈的外接圆直径、顶点数和首顶点逆时针角度。 */
  addFlashAnnulus?(x: number, y: number, outer: number, inner: number, clear?: boolean): void;
  addFlashRegularPolygon?(x: number, y: number, diameter: number, sides: number,
    rotationDeg?: number, clear?: boolean): GerbvImage;
  addFlashRect?(
    x: number,
    y: number,
    width: number,
    height: number,
    clear?: boolean
  ): GerbvImage;
  addFlashObround?(
    x: number,
    y: number,
    width: number,
    height: number,
    clear?: boolean
  ): GerbvImage;
  /** KiCad AMHorizOval or Altium OVALD. End centers are offsets from (x,y), already rotated. */
  addFlashHorizOval?(
    x: number,
    y: number,
    width: number,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    optsOrClear?: { altiumOval?: boolean } | boolean,
    clear?: boolean
  ): GerbvImage;
  addFlashRoundRect?(
    x: number,
    y: number,
    width: number,
    height: number,
    radius: number,
    opts?: { kicadMask?: boolean; axisSwap?: boolean },
    clear?: boolean
  ): GerbvImage;
  addFlashRotRect?(
    x: number,
    y: number,
    width: number,
    height: number,
    rotationDeg: number,
    clear?: boolean
  ): GerbvImage;
  /** 一个光圈内的多条独立实心外环，共用局部原点、角度和曝光极性。 */
  addFlashMultiPoly?(
    x: number,
    y: number,
    rings: { x: number; y: number }[][],
    rotationDeg?: number,
    clear?: boolean
  ): GerbvImage;
  /** 独立笔画和工具号均以孔心为原点，单位为毫米。 */
  addFlashDrillPaths?(x: number, y: number, width: number, paths: number[][][],
    label?: { text: string; x: number; y: number; size: number }): boolean;
  addFlashDrillSymbol?(x: number, y: number, diameter: number, width: number, letter: string, grid: number): boolean;
  addFlashFreePoly?(
    x: number,
    y: number,
    pts: { x: number; y: number }[],
    rotationDeg?: number,
    clear?: boolean
  ): GerbvImage;
  addRect(x: number, y: number, width: number, height: number): GerbvPolygon;
  addCircle?(cx: number, cy: number, diam: number): GerbvPolygon;
  addCircleRing?(
    cx: number,
    cy: number,
    diam: number,
    width: number
  ): GerbvImage;
  name?: string;
  zIndex?: number;
  createPolygon?(x: number, y: number, clear?: boolean): GerbvPolygon;
  createPolyline?(x: number, y: number, width: number, clear?: boolean): GerbvPolyline;
  setLayerColor?(color: string | { r: number; g: number; b: number; a?: number }): GerbvImage;
  setColor?(color: string | { r: number; g: number; b: number; a?: number }): GerbvImage;
  setObjectColor?(
    color: string | { r: number; g: number; b: number; a?: number } | null
  ): GerbvImage;
  setNetColor?(
    color: string | { r: number; g: number; b: number; a?: number } | null
  ): GerbvImage;
  /**
   * 矢量文字。默认 Hershey；`fontFile` 为 TTF/OTF 时走 opentype（可中文）。
   * 坐标/尺寸为 createImage 的 unit。
   */
  addText?(
    x: number,
    y: number,
    text: string,
    opts?: {
      height?: number;
      charWidth?: number;
      strokeWidth?: number;
      align?: "left" | "center" | "right";
      valign?: "baseline" | "bottom" | "center" | "top";
      angle?: number;
      letterSpacing?: number;
      lineGap?: number;
      /** TTF/OTF 绝对路径（非 TTC） */
      fontFile?: string;
      inverted?: boolean;
      /** 笔画按 LPC 清除（Allegro 负片图签）。 */
      clear?: boolean;
      /** 先本地 X 镜像再旋转（阴文 knockout AABB 须用此序） */
      mirrorX?: boolean;
      /** 镜像 Newstroke：字形 X 用 KiROUND（默认 trunc；B Silk +1nm） */
      roundGlyphXKi?: boolean;
      /** 描边字库：newstroke / futural / allegro（ansifont）/ default|sans|serif */
      strokeFont?: string;
      /** 等宽字盒 advance（mm/字）；Altium Stroke 用，KiCad 勿设 */
      fixedAdvance?: number;
      strokeGridMm?: number;
      /** altium=.Fnt；allegro=ansifont 且关 KiCad fudge；默认 kicad */
      layout?: "altium" | "kicad" | "allegro";
    }
  ): GerbvImage;
  /**
   * 外环 DARK + 多孔 CLEAR，直接写 RS-274X（不经 nets；铜皮快路径）。
   * cmds: {t:'L'|'A', x,y, cx?,cy?, cw?}，单位与 createImage 一致。
   */
  appendRegionLpc?(
    outerCmds: object[],
    holeCmdsList?: object[][],
    opts?: { collapseNearCircle?: boolean; clear?: boolean }
  ): GerbvImage;
  exportRs274x(): Buffer;
  exportDrill(): Buffer;
  exportPng?(opts?: GerbvPngExportOpts): Buffer;
}

export type GerbvColor =
  | string
  | { r: number; g: number; b: number; a?: number };

export interface GerbvPngRegionMinMax {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface GerbvPngRegionXY {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface GerbvPngExportOpts {
  width?: number;
  height?: number;
  padding?: number;
  dpi?: number;
  region?: GerbvPngRegionMinMax | GerbvPngRegionXY;
  background?: GerbvColor;
  foreground?: GerbvColor;
}

export interface GerbvPngLayerRef {
  image: GerbvImage;
  zIndex?: number;
}

export type GerbvUnit = "inch" | "in" | "mm";

export interface GerbvCreateImageOptions {
  unit?: GerbvUnit;
  precision?: number;
  /** 绘图原点：导出坐标 = 输入 − origin（KiCad 金标绝对系时 origin 为 0） */
  originX?: number;
  originY?: number;
  /**
   * 来自 GerberExportProfile.image.splitFullCircles：
   * |Δθ|=360 拆两段 180°（KiCad）；false 时保持单段整圆（Altium）。
   */
  splitFullCircles?: boolean;
  /**
   * 来自 GerberExportProfile.image.inchApertureQuantize（仅 Allegro 套）：
   * ADD 光圈线性尺寸经 inch 6 位量化再写 mm；KiCad/Altium 保持 false。
   */
  inchApertureQuantize?: boolean;
  /** Allegro 出片 FORMAT 声明的英寸坐标小数位。 */
  inchCoordDigits?: number;
}

export interface GerbvDocument {
  createLayer(opts?: {
    name?: string;
    color?: GerbvColor;
    zIndex?: number;
  }): GerbvImage;
  layers: GerbvImage[];
  exportPng(opts?: GerbvPngExportOpts & { layers?: GerbvImage[] }): Buffer;
}

export interface GerbvNative {
  createImage(opts?: GerbvCreateImageOptions): GerbvImage;
  createDocument?(opts?: GerbvCreateImageOptions): GerbvDocument;
  exportPngLayers?(
    layers: Array<GerbvImage | GerbvPngLayerRef>,
    opts?: GerbvPngExportOpts
  ): Buffer;
  backend: string;
}

const PKG = "@huaqiu/js-gerbv";

let cached: GerbvNative | null = null;

function loadGerbvNative(): GerbvNative {
  if (cached) return cached;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    cached = require(PKG) as GerbvNative;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      PKG +
        " not available (" +
        msg +
        "). Run: npm install  (https://www.npmjs.com/package/@huaqiu/js-gerbv)"
    );
  }
  return cached!;
}

function resolveAddonPath(): string {
  const mod = loadGerbvNative() as GerbvNative & { __addonPath?: string };
  return mod.__addonPath || require.resolve(PKG);
}

export { loadGerbvNative, resolveAddonPath };
