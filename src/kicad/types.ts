/**
 * KiCad board DTOs (port of KicadPcbScan.h).
 * Coordinates are mm in the PCB file frame; writers convert via `dbu()`.
 */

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
  isArc: boolean;
  cxMm: number;
  cyMm: number;
  radiusMm: number;
  clockwise: boolean;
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
  isMicro: boolean;
  /** KiCad `(free yes)`：可改网的自由过孔。 */
  isFree: boolean;
  removeUnusedLayers: boolean;
  keepEndLayers: boolean;
  zoneLayerConnections: string[];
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
  layer: string;
  ownerRef: string;
  /** KiCad `gr_arc`/`fp_arc` with start≈end (360°); mid is the opposite point. */
  fullCircle?: boolean;
};

/** Parametric circle from `gr_circle` / `fp_circle` (center + end radius). */
export type KicadCircle = {
  cxMm: number;
  cyMm: number;
  radiusMm: number;
  widthMm: number;
  filled: boolean;
  layer: string;
  ownerRef: string;
};

/** Board/fp text item, including designator/value and optional TTF face. */
export type KicadText = {
  text: string;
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
  /** KiCad `(unlocked yes)`：关闭 keep_upright，角度随封装任意旋转。 */
  unlocked?: boolean;
  /** KiCad `(font (face "…"))` TrueType 族名；空=stroke。 */
  fontFace?: string;
  bold?: boolean;
  italic?: boolean;
  /** Exact KiCad-rendered glyph polygons are stored as board artwork. */
  hasRenderCache?: boolean;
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
  zoneConnect: number;
  thermalGapMm: number;
  thermalWidthMm: number;
  hasSolderMaskMargin: boolean;
  solderMaskMarginMm: number;
  hasSolderPasteMargin: boolean;
  solderPasteMarginMm: number;
  hasSolderPasteRatio: boolean;
  solderPasteRatio: number;
  customAnchor: string;
  customPts: KicadPt[];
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

export type KicadFp = {
  libId: string;
  refdes: string;
  value: string;
  xMm: number;
  yMm: number;
  angleDeg: number;
  layer: string;
  onBottom: boolean;
  /** KiCad `(attr … dnp …)`：不贴装。锡膏仍写出以对齐多数随包 Gerber。 */
  dnp: boolean;
  zoneConnect: number;
  hasSolderMaskMargin: boolean;
  solderMaskMarginMm: number;
  hasSolderPasteMargin: boolean;
  solderPasteMarginMm: number;
  hasSolderPasteRatio: boolean;
  solderPasteRatio: number;
  pads: KicadPad[];
  models: KicadFpModel[];
};

export type KicadZoneFill = { layer: string; pts: KicadPt[] };

export type KicadPoly = {
  pts: KicadPt[];
  widthMm: number;
  /** `(stroke (type …))`；虚线描边在 write 侧展开为短实线段。 */
  strokeType?: string;
  filled: boolean;
  layer: string;
  ownerRef: string;
  /** KiCad render_cache polygons are already in absolute board coordinates. */
  absolute?: boolean;
  isRenderCache?: boolean;
  renderCacheFont?: string;
};

export type KicadZone = {
  rules: Record<string, unknown>;
  netId: number;
  netName: string;
  layer: string;
  layers: string[];
  isKeepout: boolean;
  keepoutRules: string;
  outline: KicadPt[];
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
  hasSolderPasteMargin: boolean;
  solderPasteMarginMm: number;
  hasSolderPasteRatio: boolean;
  solderPasteRatio: number;
  /** pcbplotparams.plotreference（缺省 true） */
  plotReference: boolean;
  /** pcbplotparams.plotvalue（缺省 true） */
  plotValue: boolean;
  /** pcbplotparams.dashed_line_dash_ratio（ISO 128-2 默认 12） */
  dashLengthRatio: number;
  /** pcbplotparams.dashed_line_gap_ratio（ISO 128-2 默认 3） */
  gapLengthRatio: number;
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
    hasSolderPasteMargin: false,
    solderPasteMarginMm: 0,
    hasSolderPasteRatio: false,
    solderPasteRatio: 0,
    plotReference: true,
    plotValue: true,
    dashLengthRatio: 12,
    gapLengthRatio: 3,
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
