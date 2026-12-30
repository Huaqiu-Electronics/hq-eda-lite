/**
 * KiCad board DTOs (port of KicadPcbScan.h).
 * Coordinates are mm in the PCB file frame; writers convert via `dbu()`.
 */
import {
  DEFAULT_KICAD_PCB_PLOT_PARAMS,
  type KicadPcbPlotParams,
} from "./pcbPlotParams";

/** Net table entry: numeric id + canonical name. */
export type KicadNet = { id: number; name: string };

/** Copper track segment (straight or arc-backed). */
export type KicadSeg = {
  x1Mm: number;
  y1Mm: number;
  x2Mm: number;
  y2Mm: number;
  widthMm: number;
  layer: string;
  netId: number;
  /** KiCad `(net "NAME")` 或 `(net N "NAME")` 的名称；纯名称格式没有数字 id。 */
  netName: string;
  isArc: boolean;
  cxMm: number;
  cyMm: number;
  radiusMm: number;
  clockwise: boolean;
  /** 走线弧 `(mid x y)`：KiCad 出图用 start/mid/end 重算圆心（CalcArcCenter），须原样入库。 */
  mxMm?: number;
  myMm?: number;
  /**
   * 走线级 `(solder_mask_margin)`；落 Mask 层时开窗宽 = width+2×margin。
   * 铜层走线忽略；缺省 0。
   */
  solderMaskMarginMm: number;
};

/** Through/micro via with optional free/keep-end layer flags. */
export type KicadVia = {
  xMm: number;
  yMm: number;
  sizeMm: number;
  drillMm: number;
  layerFrom: string;
  layerTo: string;
  netId: number;
  /** 与 segment 相同：`(net "GND")` 无数字 id 时靠名称匹配。 */
  netName: string;
  isMicro: boolean;
  /** KiCad `(free yes)`：可改网的自由过孔。 */
  isFree: boolean;
  removeUnusedLayers: boolean;
  keepEndLayers: boolean;
  zoneLayerConnections: string[];
  /** 显式空表也禁止按旧文件格式补充连接。 */
  hasZoneLayerConnections?: boolean;
  /** 单孔显式 `(tenting …)`；缺省则继承板级 tenting / viasonmask。 */
  hasTenting: boolean;
  /** 顶阻焊盖孔（仅 hasTenting 时有效）。 */
  tentFront: boolean;
  /** 底阻焊盖孔（仅 hasTenting 时有效）。 */
  tentBack: boolean;
};

/** Board/footprint stroked line (`gr_line` / `fp_line`). */
export type KicadLine = {
  x1Mm: number;
  y1Mm: number;
  x2Mm: number;
  y2Mm: number;
  widthMm: number;
  /** `(stroke (type …))`：solid/dash/dot/dash_dot/dash_dot_dot；空=实线。 */
  strokeType?: string;
  layer: string;
  ownerRef: string;
  /** PCB_TARGET / Edge curve 折线：出图但不参与板框拼接。 */
  isTarget?: boolean;
  /** Edge.Cuts curve 端点拓扑边：只拼板框，不出图。 */
  outlineOnly?: boolean;
};

/** Mid-arc geometry (`gr_arc` / `fp_arc`); may be a full 360° ring. */
export type KicadArc = {
  x1Mm: number;
  y1Mm: number;
  x2Mm: number;
  y2Mm: number;
  cxMm: number;
  cyMm: number;
  radiusMm: number;
  clockwise: boolean;
  widthMm: number;
  /** `(stroke (type …))`；虚线弧在 write 侧按 STROKE_PARAMS 展开。 */
  strokeType?: string;
  layer: string;
  ownerRef: string;
  /** KiCad `gr_arc`/`fp_arc` with start≈end (360°); mid is the opposite point. */
  fullCircle?: boolean;
  /** 新格式 mid；封装变换后供 Gerber 出图重建端点。 */
  mxMm?: number;
  myMm?: number;
};

/** Parametric circle from `gr_circle` / `fp_circle` (center + end radius). */
/** 非实心图形的填充类型。保留到板坐标确定后再展开。 */
export type HatchMode = "hatch" | "reverse_hatch" | "cross_hatch";

export type KicadCircle = {
  hatch?: HatchMode;
  cxMm: number;
  cyMm: number;
  radiusMm: number;
  widthMm: number;
  filled: boolean;
  /** `(stroke (type …))`；虚线圆按 360° 弧展开。 */
  strokeType?: string;
  /** KiCad `GetEnd()`：虚线圆从该圆周点起笔。 */
  startXMm?: number;
  startYMm?: number;
  layer: string;
  ownerRef: string;
};

/** Board/fp text item, including designator/value and optional TTF face. */
export type KicadText = {
  text: string;
  /** 板级文字展开前的 KiCad 变量正文，供再次导出时由 KiCad 求值。 */
  sourceText?: string;
  xMm: number;
  yMm: number;
  angleDeg: number;
  heightMm: number;
  charWidthMm: number;
  thicknessMm: number;
  layer: string;
  mirrored: boolean;
  textAlign: string;
  textBaseline: string;
  ownerRef: string;
  isDesignator: boolean;
  /** fp_text value / property Value */
  isValue?: boolean;
  knockout: boolean;
  /**
   * knockout 文本的 render_cache 字形（板坐标）。扫描收尾做成 hull−glyphs，
   * 不把字形当阳文 area_figure。
   */
  knockoutGlyphs?: KicadPt[][];
  /** KiCad `unlocked`（节点级或 `(at … unlocked)`）：关闭 keep_upright。 */
  unlocked?: boolean;
  /** KiCad `(font (face "…"))` TrueType 族名；空=stroke。 */
  fontFace?: string;
  bold?: boolean;
  italic?: boolean;
  /** Exact KiCad-rendered glyph polygons are stored as board artwork. */
  hasRenderCache?: boolean;
  /** gr_text_box：空的 ${TITLE} 仍占一行，不要丢掉首空行。 */
  isTextBox?: boolean;
  /**
   * gr_text_box 列宽 mm（对角边长 − 水平 margins；竖排用上下 margins）。
   * 写入前按 Pcbnew `FONT::LinebreakText` 折行。
   */
  textBoxColWidthMm?: number;
};

/** Polygon / path vertex; optional native arc payload when `isArc`. */
export type KicadPt = {
  xMm: number;
  yMm: number;
  isArc?: boolean;
  cxMm?: number;
  cyMm?: number;
  radiusMm?: number;
  clockwise?: boolean;
};

export type KicadPad = {
  number: string;
  attr: string;
  shape: string;
  xMm: number;
  yMm: number;
  angleDeg: number;
  sizeXMm: number;
  sizeYMm: number;
  drillMm: number;
  drillXMm: number;
  drillYMm: number;
  drillOval: boolean;
  drillOffsetXMm: number;
  drillOffsetYMm: number;
  roundRatio: number;
  layers: string[];
  netId: number;
  netName: string;
  /**
   * KiCad `(remove_unused_layers yes)`：仅在端层 / zone_layer_connections /
   * 走线端点层保留铜环（与过孔同口径）。
   */
  removeUnusedLayers: boolean;
  /** 与 remove_unused 配套；缺 keep_end_layers 节点时为 false（KiCad REMOVE_ALL）。 */
  keepEndLayers: boolean;
  /** `(zone_layer_connections "In1.Cu" …)`：铺铜连接层仍落铜环。 */
  zoneLayerConnections: string[];
  /** 显式空表也禁止按旧文件格式补充连接。 */
  hasZoneLayerConnections?: boolean;
  zoneConnect: number;
  thermalGapMm: number;
  thermalWidthMm: number;
  hasSolderMaskMargin: boolean;
  solderMaskMarginMm: number;
  hasSolderPasteMargin: boolean;
  solderPasteMarginMm: number;
  hasSolderPasteRatio: boolean;
  solderPasteRatio: number;
  /** 倒角矩形和梯形的成面轮廓沿用标准焊盘的阻焊公差。 */
  polygonFromStandardPad?: boolean;
  customAnchor: string;
  customPts: KicadPt[];
  /** 局部实心多边形的描边，按工程公差构造阻焊后丢弃。 */
  maskStrokes?: { widthIu: number; points: KicadPt[] }[];
  /**
   * KiCad `(padstack (mode front_inner_back|custom) (layer …))`。
   * 缺省空：全层共用顶层 size/shape。
   */
  padstackMode?: "" | "front_inner_back" | "custom";
  /** padstack 分层外形；键为 `Inner` / `B.Cu` / `In1.Cu` 等。 */
  padstackLayers?: Record<string, KicadPadLayerGeom>;
};

/** padstack 单层覆盖：未写的字段继承焊盘顶层。 */
export type KicadPadLayerGeom = {
  /** 当前层已合并锚盘的局部实心轮廓，不覆盖其它层。 */
  customPts?: KicadPt[];
  shape?: string;
  sizeXMm?: number;
  sizeYMm?: number;
  roundRatio?: number;
  drillOffsetXMm?: number;
  drillOffsetYMm?: number;
};

export type KicadFpModel = {
  pathRaw: string;
  offsetXMm: number;
  offsetYMm: number;
  offsetZMm: number;
  scaleX: number;
  scaleY: number;
  scaleZ: number;
  rotXDeg: number;
  rotYDeg: number;
  rotZDeg: number;
  hidden: boolean;
};

/**
 * 板级封装实例摘要（scan 产出，write 消费）。
 * `props` 与 KiCad FOOTPRINT 字段表对齐，供丝印 `${var}` 展开；
 * 焊盘/模型仍挂在实例上，坐标变换在 graphics/pad 写出阶段完成。
 */
export type KicadFp = {
  /** 库路径标识，如 `Connector:PinHeader_…`。 */
  libId: string;
  /** 位号 Reference。 */
  refdes: string;
  /** Value 属性原文。 */
  value: string;
  /** 全部 `(property "Name" "Value")`；写侧 `${Name}` → Value（066 Purpose PinN）。 */
  props: Record<string, string>;
  /** 放置 X，毫米。 */
  xMm: number;
  /** 放置 Y，毫米。 */
  yMm: number;
  /** 放置角，度（板文件角）。 */
  angleDeg: number;
  /** 放置层，通常 F.Cu / B.Cu。 */
  layer: string;
  /** 背面放置时为 true。 */
  onBottom: boolean;
  /** KiCad `(attr … dnp …)`：不贴装。锡膏仍写出以对齐多数随包 Gerber。 */
  dnp: boolean;
  /** 封装级 zone_connect；-1 表示未声明。 */
  zoneConnect: number;
  /** 是否声明封装级阻焊外扩。 */
  hasSolderMaskMargin: boolean;
  solderMaskMarginMm: number;
  /** 是否声明封装级锡膏绝对外扩。 */
  hasSolderPasteMargin: boolean;
  solderPasteMarginMm: number;
  /** 是否声明锡膏比例外扩。 */
  hasSolderPasteRatio: boolean;
  solderPasteRatio: number;
  /** 局部坐标系焊盘。 */
  pads: KicadPad[];
  /** 3D 模型引用（多为 STEP）。 */
  models: KicadFpModel[];
};

export type KicadZoneFill = { layer: string; pts: KicadPt[] };

export type KicadPoly = {
  hatch?: HatchMode;
  pts: KicadPt[];
  widthMm: number;
  /** `(stroke (type …))`；虚线描边在 write 侧展开为短实线段。 */
  strokeType?: string;
  filled: boolean;
  layer: string;
  ownerRef: string;
  /** knockout hull−glyphs 的孔；写出 contour_type=2。 */
  holes?: KicadPt[][];
  /** KiCad render_cache polygons are already in absolute board coordinates. */
  absolute?: boolean;
  isRenderCache?: boolean;
  /** 来自 `fp_rect`/`gr_rect`（非 `fp_poly` 作者点列）。 */
  fromRect?: boolean;
};

export type KicadZone = {
  /** 源 UUID：同优先级异网区按其降序决胜；缺失时沿用文件顺序。 */
  uuid?: string;
  rules: Record<string, unknown>;
  netId: number;
  netName: string;
  layer: string;
  layers: string[];
  isKeepout: boolean;
  keepoutRules: string;
  outline: KicadPt[];
  /** 各 polygon 的原始点数，含显式闭合点。旧调用方可省略单环的长度。 */
  polygonSizes?: number[];
  /** KiCad 自动生成的泪滴由上游定义，Lite 将它作为固定导体。 */
  isTeardrop?: boolean;
  fills: KicadZoneFill[];
};

export type KicadSheetMeta = {
  paperName: string;
  landscape: boolean;
  title: string;
  date: string;
  revision: string;
  company: string;
  comments: string[];
  /** 板级 `(property "NAME" "VALUE")`，标题栏字段里的 `${NAME}` 再展开一层。 */
  textVars: Record<string, string>;
};

export type KicadViaSize = {
  hasDia: boolean;
  diaMm: number;
  hasDrill: boolean;
  drillMm: number;
};

export type KicadStackLayer = {
  name: string;
  type: string;
  color: string;
  hasThickness: boolean;
  thicknessMm: number;
  material: string;
  hasEpsilon: boolean;
  epsilonR: number;
  hasLoss: boolean;
  lossTangent: number;
  cuRole: string;
};

export type KicadStackup = {
  layers: KicadStackLayer[];
  copperFinish: string;
  hasDielectricConstraints: boolean;
  dielectricConstraints: boolean;
};

export type KicadSetupDef = {
  hasClearance: boolean;
  clearanceMm: number;
  hasWidth: boolean;
  traceWidthMm: number;
  hasViaDia: boolean;
  viaDiaMm: number;
  hasViaDrill: boolean;
  viaDrillMm: number;
  hasMinTrack: boolean;
  minTrackMm: number;
  hasHoleToHole: boolean;
  holeToHoleMm: number;
  hasEdgeClearance: boolean;
  edgeClearanceMm: number;
  hasSolderMaskMargin: boolean;
  solderMaskMarginMm: number;
  /** setup.solder_mask_min_width；>0 时 PlotSolderMaskLayer 走合并路径，走线开窗外扩计 2 次 margin。 */
  solderMaskMinWidthMm: number;
  /** 工程 rules.max_error 在导入时转换为纳米，未提供时沿用 ARC_HIGH_DEF。 */
  maxErrorIu?: number;
  hasSolderPasteMargin: boolean;
  solderPasteMarginMm: number;
  hasSolderPasteRatio: boolean;
  solderPasteRatio: number;
  /** pcbplotparams.plotreference（缺省 true；入库，Gerber 金标仍画可见位号） */
  plotReference: boolean;
  /** pcbplotparams.plotvalue（缺省 true；入库，Gerber 金标仍画可见 Value） */
  plotValue: boolean;
  /** pcbplotparams.dashed_line_dash_ratio（ISO 128-2 默认 12） */
  dashLengthRatio: number;
  /** pcbplotparams.dashed_line_gap_ratio（ISO 128-2 默认 3） */
  gapLengthRatio: number;
  /**
   * 完整 Gerber/光绘参数（pcbplotparams + solder_mask_min_width 等）。
   * 导入写入 global；导出优先读此快照。
   */
  plotParams: KicadPcbPlotParams;
  trackWidths: number[];
  viaSizes: KicadViaSize[];
  microViaSizes: KicadViaSize[];
};

export type KicadNetClass = {
  name: string;
  hasClearance: boolean;
  clearanceMm: number;
  hasWidth: boolean;
  traceWidthMm: number;
  hasViaDia: boolean;
  viaDiaMm: number;
  hasViaDrill: boolean;
  viaDrillMm: number;
  hasDpWidth: boolean;
  dpWidthMm: number;
  hasDpGap: boolean;
  dpGapMm: number;
  hasDpViaGap: boolean;
  dpViaGapMm: number;
  hasMicroDia: boolean;
  microDiaMm: number;
  hasMicroDrill: boolean;
  microDrillMm: number;
  netNames: string[];
};

export type KicadBoard = {
  version: number;
  title: string;
  sourcePath: string;
  sheet: KicadSheetMeta;
  setup: KicadSetupDef;
  stackup: KicadStackup;
  copperCount: number;
  /**
   * `(layers …)` 中 signal/power/mixed/jumper 且名含 `.Cu` 的层名，
   * 自上而下物理序（与 Gerber L1…Ln / CopperConductor 序一致）。
   * 用于 Gnd2.Cu、Inner1.Cu 等非 InN.Cu 别名 → 导体下标。
   */
  copperLayerNames: string[];
  nets: KicadNet[];
  netClasses: KicadNetClass[];
  segments: KicadSeg[];
  vias: KicadVia[];
  graphics: KicadLine[];
  arcs: KicadArc[];
  circles: KicadCircle[];
  polys: KicadPoly[];
  texts: KicadText[];
  footprints: KicadFp[];
  zones: KicadZone[];
};

export function emptySheet(): KicadSheetMeta {
  return {
    paperName: "",
    landscape: true,
    title: "",
    date: "",
    revision: "",
    company: "",
    comments: [],
    textVars: {},
  };
}

export function emptySetup(): KicadSetupDef {
  return {
    hasClearance: false,
    clearanceMm: 0,
    hasWidth: false,
    traceWidthMm: 0,
    hasViaDia: false,
    viaDiaMm: 0,
    hasViaDrill: false,
    viaDrillMm: 0,
    hasMinTrack: false,
    minTrackMm: 0,
    hasHoleToHole: false,
    holeToHoleMm: 0,
    hasEdgeClearance: false,
    edgeClearanceMm: 0,
    hasSolderMaskMargin: false,
    solderMaskMarginMm: 0,
    solderMaskMinWidthMm: 0,
    hasSolderPasteMargin: false,
    solderPasteMarginMm: 0,
    hasSolderPasteRatio: false,
    solderPasteRatio: 0,
    plotReference: true,
    plotValue: true,
    dashLengthRatio: 12,
    gapLengthRatio: 3,
    plotParams: { ...DEFAULT_KICAD_PCB_PLOT_PARAMS },
    trackWidths: [],
    viaSizes: [],
    microViaSizes: [],
  };
}

export function emptyBoard(sourcePath = ""): KicadBoard {
  return {
    version: 0,
    title: "",
    sourcePath,
    sheet: emptySheet(),
    setup: emptySetup(),
    stackup: {
      layers: [],
      copperFinish: "",
      hasDielectricConstraints: false,
      dielectricConstraints: false,
    },
    copperCount: 2,
    copperLayerNames: [],
    nets: [],
    netClasses: [],
    segments: [],
    vias: [],
    graphics: [],
    arcs: [],
    circles: [],
    polys: [],
    texts: [],
    footprints: [],
    zones: [],
  };
}

export function emptyPt(x = 0, y = 0): KicadPt {
  return {
    xMm: x,
    yMm: y,
    isArc: false,
    cxMm: 0,
    cyMm: 0,
    radiusMm: 0,
    clockwise: false,
  };
}

export type ImportStats = {
  layerCount?: number;
  netCount?: number;
  trackSegs: number;
  viaWritten: number;
  lineWritten: number;
  arcWritten: number;
  circleWritten: number;
  labelWritten: number;
  placeWritten: number;
  padWritten: number;
  pourWritten: number;
  keepoutWritten: number;
  outlineWritten: number;
  filledWritten: number;
  /** Altium area_figure / package bodies 等区域条数。 */
  areaWritten?: number;
  classWritten: number;
  pairWritten?: number;
  netClassBound: number;
  notes: string[];
  outputPath?: string;
};

export function emptyStats(): ImportStats {
  return {
    trackSegs: 0,
    viaWritten: 0,
    lineWritten: 0,
    arcWritten: 0,
    circleWritten: 0,
    labelWritten: 0,
    placeWritten: 0,
    padWritten: 0,
    pourWritten: 0,
    keepoutWritten: 0,
    outlineWritten: 0,
    filledWritten: 0,
    areaWritten: 0,
    classWritten: 0,
    pairWritten: 0,
    netClassBound: 0,
    notes: [],
  };
}
