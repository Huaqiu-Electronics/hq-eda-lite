import type { kicadGlyphRegions, kicadKnockoutRegions } from "./kicadGlyphRegions";

/** 同一字面、字号和排版锚点下共用的墨迹度量。 */
export type InkGroup = Array<{
  text: string; width: number; height: number; bottom: boolean;
  knockout?: { size: number; descent: number; bold: boolean; italic: boolean };
}>;

/** 传给 js-gerbv 绘制单个标注的参数。尺寸为毫米，旋转角为度。 */
export type GerbvTextOptions = {
  height: number;
  charWidth: number;
  strokeWidth: number;
  /** KiCad 反白笔画字的排版笔宽，挖空和边距仍使用限宽后的 strokeWidth。 */
  layoutStrokeWidth?: number;
  align: "left" | "center" | "right";
  valign: "baseline" | "bottom" | "center" | "top";
  angle: number;
  lineGap: number;
  fontFile?: string;
  fontFaceIndex?: number;
  /** 字体族名，嵌入字体的落盘路径可能只有摘要 */
  fontFamily?: string;
  /** TTF is_bold：无 Bold 字重时 js-gerbv FreeType 合成粗体 */
  bold?: boolean;
  /** KiCad Newstroke 斜体（ITALIC_TILT）；Altium/TTF 不用 */
  italic?: boolean;
  inverted?: boolean;
  invertedRect?: boolean;
  /** Allegro 负片：笔画按 LPC 清除，不画 knockout 框。 */
  clear?: boolean;
  knockoutMargin?: number;
  /** 正式条码及子标签的局部尺寸。空条列表示只显示可读文字。 */
  barcode?: { width: number; height: number; inner: number; fixed: boolean; code39: boolean; runs: string;
    left: number; bottom: number; reversed: boolean; plot?: (x: number, y: number) => [number, number] };
  mirrorX?: boolean;
  /** 镜像 Newstroke：字形 X 用 KiROUND（见 js-gerbv add-text） */
  roundGlyphXKi?: boolean;
  strokeFont?: string;
  /** Altium Stroke 等宽字盒（mm/字）；KiCad 不设 */
  fixedAdvance?: number;
  strokeGridMm?: number;
  /** kicad=Newstroke fudge；altium=.Fnt；allegro=ansifont stick、无 fudge */
  layout?: "altium" | "kicad" | "allegro";
  /** Texts6 文本框高（mm）；Stroke 2 行过大框时行距改 2×H */
  boxHeight?: number;
  /** Texts6 文本框宽（mm）；TTF 阴文矩形用 */
  boxWidth?: number;
  boxOrigin?: { x: number; y: number };
  /** 来自 GerberExportProfile.font → js-gerbv Altium TTF */
  inkSize?: { width: number; height: number } | "auto";
  /** 原笔画字是单行，保留回车对应的字格。 */
  altiumSingleLineStroke?: boolean;
  altiumStrokeOriginAu?: { x: number; y: number };
  altiumInkGroup?: InkGroup;
  /** 当前工程同一正体字面的本地量度，全部以整数 AU 表示。 */
  altiumFaceGroup?: Array<{ text: string; size: number; width: number; height: number; frame: boolean; baseline?: boolean }>;
  /** 同族正体与粗体并存时，供单色轮廓核验的源墨区，单位 AU。 */
  altiumBoldFace?: { regular: string; rows: Array<{ text: string; size: number; width: number; height: number }> };
  altiumDeviceEm?: number;
  ttfMaxChordMm?: number;
  ttfMaxChordDeviceUnits?: number;
  ttfMaxFlatnessDeviceUnits?: number;
  ttfSnapDeviceGrid?: boolean;
  ttfUnhintedUseEmCell?: boolean;
  ttfUnhintedOutlineScale?: number;
  ttfUnhintedOutlineScaleX?: number;
  ttfUnhintedOutlineScaleY?: number;
  ttfHintedOutlineScale?: number;
  ttfHintedOutlineScaleX?: number;
  ttfHintedOutlineScaleY?: number;
  ttfUnhintedMaxChordDeviceUnits?: number;
  ttfOutlineEngine?: "auto" | "freetype" | "coretext" | "bitmap" | "opentype";
  useFreeTypeHinting?: boolean;
  kicadGlyphRegions?: typeof kicadGlyphRegions;
  /** 反白文字须一次提交整个外框和按字分组的笔画。 */
  kicadKnockoutRegions?: typeof kicadKnockoutRegions;
  ttfHoleFill?: "lpc" | "nolpc" | "evenodd";
  /**
   * Altium Stroke 大框注释内缩/填行距（AD003 CURRENT/Spy）。
   * 位号框勿开（AD001 误开→丝印/铜字整板 XOR）。
   */
  strokeBoxPad?: boolean;
};
