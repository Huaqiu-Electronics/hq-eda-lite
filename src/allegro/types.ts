/** Allegro scan DTOs (AllegroPlace / AllegroRoute / AllegroPad). */

import type { AllegroUnits } from "./units.js";

export interface AllegroNet {
  key: number;
  name: string;
}

export interface AllegroComp {
  /** 与放置记录双向校验的 COMP 键，仅用于导入期消歧。 */
  componentKey?: number;
  key: number;
  definitionKey: number;
  refdes: string;
  packageName: string;
  xMm: number;
  yMm: number;
  angleDeg: number;
  onBottom: boolean;
  flipLocalX: boolean;
  /** 17.x 0x0001002d：写入前先对局部 X 取反，角度另加 180°。 */
  preFlipX?: boolean;
  layerIndex: number;
}

export interface AllegroSeg {
  x1Mm: number;
  y1Mm: number;
  x2Mm: number;
  y2Mm: number;
  widthMm: number;
  layerIndex: number;
  netName: string;
  isArc: boolean;
  cxMm: number;
  cyMm: number;
  radiusMm: number;
  clockwise: boolean;
  sourceKey: number;
  sourcePathKey: number;
  /** PIN 和 SHAPE 均有回链的原生单段热桥。 */
  thermalIsland?: number;
}

/** Point i describes the edge that arrives at this point (FIG / pour rings). */
export interface AllegroPt {
  /** 仅标明从无笔宽单弧 SHAPE 展开的入弧，不写入工程属性。 */
  singleCircle?: boolean;
  xMm: number;
  yMm: number;
  isArc: boolean;
  cxMm: number;
  cyMm: number;
  radiusMm: number;
  clockwise: boolean;
  widthMm: number;
}

export function emptyPt(): AllegroPt {
  return {
    xMm: 0,
    yMm: 0,
    isArc: false,
    cxMm: 0,
    cyMm: 0,
    radiusMm: 0,
    clockwise: false,
    widthMm: 0,
  };
}

export interface AllegroPadLayer {
  /** 17.2 无孔单层栈，局部铜层号来自记录头。 */
  singleCopperSlot?: boolean;
  layerIndex: number;
  sizeXMm: number;
  sizeYMm: number;
  figType: number;
  /**
   * 源 padstack 槽图元码。12 落库仍归一成长圆 11，但金标对 FIG 11 开窗闪
   * CLEAR O、对 FIG 12 槽孔保持 G36，导出只读本字段。
   */
  sourceFigType?: number;
  /** 源槽局部偏移，毫米。金标按 LOCATION+offset 闪原生光圈，不落 FreePoly。 */
  offsetXMm?: number;
  offsetYMm?: number;
  outline: AllegroPt[];
  /** 圆环焊盘的局部孔轮廓。与钻孔、避让槽和焊盘外环分别存储。 */
  holeOutline?: AllegroPt[];
  /**
   * Plane clearance flash (Native16 Regular − 2). Cadence Negative films use this
   * diameter for opposite-net antipads; Regular (sizeX/Y) stays for dark copper.
   */
  clearSizeXMm?: number;
  clearSizeYMm?: number;
  /** Native16 独立避让槽。负片实例解析后仅保留适用的开窗。 */
  antipad?: { fig: number; w: number; h: number; x: number; y: number };
  antipadActive?: boolean;
  /**
   * Thermal-pad flash (Native16 Regular − 1, Cadence type 23). Plot-negative films
   * flash this size instead of full AntiPad (gold pgp MACRO ≈0.12 mm).
   * Source padstack geometry only — not fill_options / connect-mode synthesis.
   */
  thermalSizeXMm?: number;
  thermalSizeYMm?: number;
  /** 完整的局部热符号链。仅在所属负片岛已核实后写成该引脚的开窗。 */
  thermal?: { key: number; rings: AllegroPt[][]; x: number; y: number; mirrored?: boolean };
  thermalConnected?: boolean;
  /** Native16 热槽完整且七个字均为空。符号链解析失败不等于空槽。 */
  emptyThermalSlot?: boolean;
  /** 普通盘槽明确引用同层且已验证的符号定义。 */
  regularFlashName?: string;
  /** 负片同网连接按制片警告使用普通长圆盘。 */
  regularRelief?: boolean;
  /** 正片源制片规则已证明此实例内层无连接，仅省略 Regular。 */
  suppressRegular?: boolean;
}

export interface AllegroPadGeom {
  xMm: number;
  yMm: number;
  drillMm: number;
  figType: number;
  hasCopper: boolean;
  layers: AllegroPadLayer[];
  /**
   * Padstack 关闭「Suppress unconnected internal pads」时为 true。
   * 17.x：layerMode==257；16.x：记录 +43 == 1。金标内层仍闪未连通盘。
   */
  keepUnusedInternal?: boolean;
}

export interface AllegroPad {
  refdes: string;
  number: string;
  xMm: number;
  yMm: number;
  sizeXMm: number;
  sizeYMm: number;
  drillMm: number;
  figType: number;
  layerGeometries: AllegroPadLayer[];
  hasCopper: boolean;
  stackName: string;
  netName: string;
  sourcePinKey: number;
  sourceDefKey: number;
  sourceInstKey: number;
  /** 经放置闭链和 0x23 端点链双重核对的绝对脚位，原板格。仅用于核对局部变换后的板格位置。 */
  instanceCenterRaw?: readonly [number,number];
  boardLevel: boolean;
  copperSideResolved?: boolean;
  isMechanical: boolean;
  angleDeg: number;
  onBottom: boolean;
  ownerName: string;
  /** PIN 负片的逐实例普通盘，写入独立工艺槽。 */
  solderPadTop?: boolean;
  /** 源 padstack 关闭未连接内层盘抑制；写入 padstack_def.usage_raw。 */
  keepUnusedInternal?: boolean;
}

export interface AllegroVia {
  sourceKey: number;
  xMm: number;
  yMm: number;
  sizeMm: number;
  drillMm: number;
  padKey: number;
  stackName: string;
  netName: string;
  layerFromIndex: number;
  layerToIndex: number;
  /** Tech mask/paste slots from padstack (layerIndex −1…−4). */
  layerGeometries: AllegroPadLayer[];
}

export interface AllegroPoly {
  layerIndex: number;
  netName: string;
  pts: AllegroPt[];
  /** SHAPE 源键，标识独立铜岛及其 VOID 的父对象。 */
  sourceKey?: number;
  /** BOUNDARY 正反向成员表核实的源组键。 */
  sourceBaseKey?: number;
  /** ETCH VOID rings. Empty for board outlines. */
  holes: AllegroPt[][];
  /** 动态铜岛对应的原始 BOUNDARY，不含派生避让与热连接。 */
  sourceOuter?: AllegroPt[];
  /** BASE 永久孔与 ACTUAL 孔列分别保存。 */
  sourceHoles?: AllegroPt[][];
  /** 经整层包含链验证的负片曝光次序，1 为板框内首批清除。 */
  negativeOrder?: number;
  /** 板框 LINE 源线宽（mm）；0 = 源未定义宽，按胶片 UndefLineWidth 出图。 */
  lineWidthMm?: number;
}

export interface AllegroGfx {
  /** 仅原板明确声明的 ROUTE_KEEPOUT/ALL 可将实填轮廓写到公共禁布层。 */
  routeKeepoutAll?: boolean;
  /** 复合铜片的其余实填轮廓。与首环共用同一曝光次序，所有开窗紧随实填轮廓。 */
  filmOuters?: AllegroPt[][];
  /** LINE 所属的放置实例已经通过父键校验，不能按装配层的相似笔画删除。 */
  placedLine?: boolean;
  /** Verified SHAPE contours. Inner rings belong only to this figure. */
  holes?: AllegroPt[][];
  layerIndex: number;
  pts: AllegroPt[];
  /** silk | assembly | placement | keepout | dimension | soldermask | pastemask. */
  use?: "etch" | "outline" | "silk" | "assembly" | "placement" | "keepout" | "dimension" | "soldermask" | "pastemask";
  onBottom?: boolean;
  widthMm?: number;
  closed?: boolean;
  /** Filled silk mark / mask opening (area_figure); false → stroked graphic_path. */
  filled?: boolean;
  /**
   * 整圆半径（mm）。设置后 pts[0] 为圆心，按 source_shape_type=4 描边，
   * 不把圆折成线段。
   */
  radiusMm?: number;
  /**
   * 除主层以外再铺到哪些菲林。
   * film=只主层；side=主层+对应 Placement；side+all=再加 Placement All；
   * all3=Top+Bottom+All。
   */
  filmMember172?: boolean;
  placementMember?: boolean;
  /** 临时孔标序号只用于建立父子关系，孔心是所有笔画的原点。 */
  drillGroup?: number;
  drillXMm?: number;
  drillYMm?: number;
  filmMember16?: boolean;
  /** 制造丝印已接管主层，原封装图形或针号仅供已有的辅助层复用。 */
  auxiliaryOnly?: boolean;
  fabSheet?: number;
  placementAll?: boolean;
  placeWith?: "film" | "side" | "side+all" | "all3";
}

export interface AllegroText {
  drillLetter?: boolean;
  drillGroup?: number;
  filmMember16?: boolean;
  /** 制造丝印已接管主层，原封装图形或针号仅供已有的辅助层复用。 */
  auxiliaryOnly?: boolean;
  fabSheet?: number;
  placementAll?: boolean;
  strokeGridMm?: number;
  text: string;
  refdes?: string;
  xMm: number;
  yMm: number;
  heightMm: number;
  /** FontDef CharWidth → ansifont 字形 X 缩放（mm）。缺省等于 heightMm。 */
  charWidthMm?: number;
  /**
   * 光标进给（mm/字）= CharWidth + CharacterSpace（KiCad FontDef_X08）。
   * 缺省等于 charWidthMm（无字距时）。
   */
  advanceMm?: number;
  /** Photoplot 线宽（mm）。 */
  strokeMm?: number;
  /** FontDef StrokeWidth=0 时扫描侧用 0.116×h；装配胶片金标小字仍要 6 mil。 */
  strokeFromZero?: boolean;
  align?: "left" | "center" | "right";
  mirror?: boolean;
  angleDeg: number;
  onBottom?: boolean;
  /** silk | assembly | dimension | tooling — maps to graphic_label layer. */
  use?: "outline" | "pastemask" | "soldermask" | "placement" | "silk" | "assembly" | "dimension" | "tooling" | "etch";
  /** use=etch 时的铜层序号（源 ETCH subclass，0=TOP）。 */
  copperLayer?: number;
  /** PACKAGE 纯数字针号（可兼写 PLACE；BOARD 丝印数字勿兼写）。 */
  packagePin?: boolean;
  /** PACKAGE 短字母极性标（E/B/C）；丝印金标亦 6 mil，勿仅抬装配。 */
  packagePolarity?: boolean;
}

export interface AllegroBoard {
  explicitPlacementTop?: boolean;
  /** 独立装配胶片实际声明的 PIN 物理外层，按板上层序而非封装镜像选取。 */
  assemblyPinLayers?: Set<number>;
  drillSymbols?: {xMm:number; yMm:number; diameterMm:number; letter:string; widthMm:number; fabSheet?:number}[];
  sourcePath: string;
  versionText: string;
  magic: number;
  units: AllegroUnits;
  copperCount: number;
  layerNames: string[];
  /** 头部 BOARD GEOMETRY 子类名表（序号=记录 subclass）。 */
  boardSubNames: string[];
  /** DRAWING FORMAT 子类名表（原始 subclass 序号，不能按坐标推层）。 */
  drawingSubNames: string[];
  packageSubNames?: string[]; // PACKAGE GEOMETRY 自定义子类。
  manufacturingSubNames?: string[]; // 当前板 MANUFACTURING 自定义子类。
  /**
   * Per-copper layer type from ETCH flags (bit 0x8000 → signal, else plane).
   * Empty when ETCH table absent — writers fall back to name-based roles.
   */
  layerTypes: Array<"signal" | "plane">;
  /**
   * BRD 胶片静态抑制或设计动态抑制 → writers → layer_stack.via_suppressed（导出只读表）。
   */
  viaSuppressByLayer: boolean[];
  /** 普通过孔盘已由全层实例端点决定。原制片的 PIN 抑制保持独立。 */
  resolvedViaLayers?: Set<number>;
  /**
   * BRD 已核验内层的动态抑制 → writers → layer_stack.pin_suppressed=2。
   * YES 仍写 pin_suppressed=1；导出只读表，不读 log。
   */
  suppressDynamicByLayer: boolean[];
  /**
   * BRD FILM「Plot negative YES」per copper layer → layer_stack.plot_negative='1'.
   */
  plotNegByLayer: boolean[];
  /** 铜胶片声明 PIN 时为真。缺席则该层不写元件盘。无独立铜片时保持为真。 */
  filmPinByLayer: boolean[];
  /** 仅导入期间核对正片 DYNAMIC 的普通 PIN 暗光圈，不写入工程。 */
  darkPinTools?: (ReadonlySet<string> | undefined)[];
  /** 铜胶片声明 VIA CLASS 时为真。缺席则该层不写过孔盘。无独立铜片时保持为真。 */
  filmViaByLayer: boolean[];
  /** 仅单一复合正片具有有序过孔槽。不会改变物理孔跨。 */
  filmViaMembers?: (number[] | undefined)[];
  /**
   * BRD 铜胶片 ETCH 在 PIN/VIA CLASS 之后 → layer_stack.fpc_layer='etch_after_pads'。
   * 导出只读该字段，不读 Gerber 头。
   */
  etchAfterPadsByLayer: boolean[];
  /**
   * BRD 铜胶片 含 BOARD GEOMETRY/OUTLINE → layer_stack.fpc_layer 含 film_outline。
   * 导出只读该字段，把已导入板框描到对应铜层。
   */
  filmOutlineByLayer: boolean[];
  /** 负片铜层的 OUTLINE 晚于该片的全部本层盘类。 */
  outlineAfterPadsByLayer?: boolean[];
  /** 同片原生笔宽=0：源宽 0 的 film outline 链不出笔画。 */
  filmUndefZeroByLayer: boolean[];
  /**
   * BRD 铜胶片 含 BOARD GEOMETRY/TOOLING_CORNERS → layer_stack.fpc_layer 含 film_tooling。
   * 导出只读该字段，把已导入 0xFA 工艺字画到对应铜层。
   */
  filmToolingByLayer: boolean[];
  /** 出片日志声明 OUTPUT-UNITS MM → layer_stack.fpc_layer 含 film_metric。 */
  filmMetric?: boolean;
  /** 出片日志声明的英寸坐标小数位 → layer_stack.fpc_layer 含 film_inch_digits_N。 */
  filmInchDigits?: number;
  segLayout16: boolean;
  nets: AllegroNet[];
  comps: AllegroComp[];
  fpDefKeys: Set<number>;
  segs: AllegroSeg[];
  vias: AllegroVia[];
  pads: AllegroPad[];
  pours: AllegroPoly[];
  /**
   * BOARD_GEOMETRY 板框（BGEOM_OUTLINE / DESIGN_OUTLINE / boardPick），
   * 写入 area_figure 供 PlotNeg LPD 外框；空则导出不加 invented 外框。
   */
  outlines: AllegroPoly[];
  /**
   * 铜胶片 `BOARD GEOMETRY/OUTLINE` 描边源：BOARD LINE 的 OUTLINE/DESIGN_OUTLINE 链
   * （无则回落 outlines）。与 PlotNeg 外框 outlines 分开，避免多段开链顶掉单环外框。
   */
  filmOutlines: AllegroPoly[];
  /** Native Photoplot Outline, with the exact final closing point and millimetre coordinates. */
  photoplotOutline?: AllegroPt[];
  gfx: AllegroGfx[];
  texts: AllegroText[];
  notes: string[];
}

export class AllegroImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AllegroImportError";
  }
}
