/** Altium `.PcbDoc` scan DTOs (mirrors AltiumPcbScan.h / related headers). */

export interface AltiumNet {
  index: number;
  name: string;
}

export interface AltiumComp {
  refdes: string;
  pattern: string;
  libRef: string;
  sourceDesc: string;
  fpDesc: string;
  xMm: number;
  yMm: number;
  angleDeg: number;
  onBottom: boolean;
  nameOn: boolean;
  commentOn: boolean;
}

export interface AltiumSeg {
  x1Mm: number;
  y1Mm: number;
  x2Mm: number;
  y2Mm: number;
  widthMm: number;
  layerIndex: number;
  netName: string;
}

export interface AltiumLine {
  x1Mm: number;
  y1Mm: number;
  x2Mm: number;
  y2Mm: number;
  widthMm: number;
  altiumLayer: number;
  keepout: boolean;
}

export interface AltiumVia {
  xMm: number;
  yMm: number;
  sizeMm: number;
  drillMm: number;
  netName: string;
  tentTop: boolean;
  tentBot: boolean;
}

export interface AltiumPad {
  name: string;
  xMm: number;
  yMm: number;
  sizeXMm: number;
  sizeYMm: number;
  drillMm: number;
  slotLenMm: number;
  angleDeg: number;
  solderExpMm: number;
  pasteExpMm: number;
  altiumLayer: number;
  compIndex: number;
  netName: string;
  thruHole: boolean;
  isCircle: boolean;
  cornerRMm: number;
}

export function applyRoundShape(pad: AltiumPad): void {
  if (Math.abs(pad.sizeXMm - pad.sizeYMm) < 1e-4) {
    pad.isCircle = true;
    pad.cornerRMm = 0;
    return;
  }
  pad.isCircle = false;
  pad.cornerRMm = 0.5 * Math.min(pad.sizeXMm, pad.sizeYMm);
}

export interface AltiumArc {
  cxMm: number;
  cyMm: number;
  radiusMm: number;
  startDeg: number;
  endDeg: number;
  widthMm: number;
  altiumLayer: number;
  netName: string;
  fullCircle: boolean;
  keepout: boolean;
}

export interface AltiumTextFmt {
  fontType: number;
  strokeFont: number;
  strokeWidthMm: number;
  bold: boolean;
  italic: boolean;
}

export interface AltiumBarcode {
  present: boolean;
  kind: number;
  fullWMm: number;
  fullHMm: number;
  marginXMm: number;
  marginYMm: number;
  minWMm: number;
  renderMode: number;
  inverted: boolean;
  showText: boolean;
  fontName: string;
}

export interface AltiumText {
  text: string;
  xMm: number;
  yMm: number;
  heightMm: number;
  angleDeg: number;
  altiumLayer: number;
  fontFamily: string;
  textAlign: string;
  textBaseline: string;
  originType: string;
  mirrored: boolean;
  inverted: boolean;
  invertedRect: boolean;
  boxWidthMm: number;
  boxHeightMm: number;
  isComment: boolean;
  isDesignator: boolean;
  compIndex: number;
  fmt: AltiumTextFmt;
  barcode: AltiumBarcode;
}

export interface AltiumSheet {
  xMm: number;
  yMm: number;
  widthMm: number;
  heightMm: number;
  valid: boolean;
}

export interface AltiumPt {
  xMm: number;
  yMm: number;
  isArc: boolean;
  cxMm: number;
  cyMm: number;
  radiusMm: number;
  clockwise: boolean;
}

export interface AltiumRegion {
  name: string;
  netName: string;
  altiumLayer: number;
  kind: number;
  polyIndex: number;
  boardCutout: boolean;
  keepout: boolean;
  pts: AltiumPt[];
  holes: AltiumPt[][];
}

export interface AltiumPoly {
  name: string;
  netName: string;
  altiumLayer: number;
  pts: AltiumPt[];
  holes: AltiumPt[][];
  islands: AltiumRegion[];
}

export interface AltiumFill {
  x1Mm: number;
  y1Mm: number;
  x2Mm: number;
  y2Mm: number;
  angleDeg: number;
  altiumLayer: number;
  netName: string;
  keepout: boolean;
}

export interface AltiumDim {
  kind: number;
  altiumLayer: number;
  ref0XMm: number;
  ref0YMm: number;
  ref1XMm: number;
  ref1YMm: number;
  textXMm: number;
  textYMm: number;
  heightMm: number;
  lineWidthMm: number;
  prefix: string;
  suffix: string;
  label: string;
}

export interface AltiumModel {
  id: string;
  name: string;
  rotXDeg: number;
  rotYDeg: number;
  rotZDeg: number;
  dzMm: number;
  checksum: number;
  streamIndex: number;
  zlibStep: Buffer;
}

export interface AltiumBody {
  name: string;
  altiumLayer: number;
  compIndex: number;
  pts: AltiumPt[];
  modelId: string;
  modelName: string;
  heightMm: number;
  standoffMm: number;
  rotXDeg: number;
  rotYDeg: number;
  rotZDeg: number;
  dzMm: number;
  x2dMm: number;
  y2dMm: number;
  rot2dDeg: number;
}

export interface AltiumNetClass {
  name: string;
  memberNames: string[];
}

export interface AltiumDiffPair {
  name: string;
  netPos: string;
  netNeg: string;
}

export interface AltiumRule {
  name: string;
  kind: string;
  style: string;
  scope1: string;
  scope2: string;
  priority: number;
  enabled: boolean;
  scopeAll: boolean;
  gapMm: number;
  widthMm: number;
  minWidthMm: number;
  maxWidthMm: number;
  drillMm: number;
}

export interface AltiumStackCu {
  altiumIndex: number;
  name: string;
  hasCopper: boolean;
  copperMm: number;
  hasDiel: boolean;
  dielMm: number;
  dielMaterial: string;
  dielConst: number;
  dielType: number;
}

export interface AltiumStack {
  copper: AltiumStackCu[];
  userAlias: string[];
  hasMaskTop: boolean;
  hasMaskBot: boolean;
  maskTopMm: number;
  maskBotMm: number;
}

export interface AltiumBoard {
  sourcePath: string;
  copperCount: number;
  nets: AltiumNet[];
  comps: AltiumComp[];
  segs: AltiumSeg[];
  lines: AltiumLine[];
  vias: AltiumVia[];
  pads: AltiumPad[];
  arcs: AltiumArc[];
  texts: AltiumText[];
  polys: AltiumPoly[];
  regions: AltiumRegion[];
  fills: AltiumFill[];
  dims: AltiumDim[];
  bodies: AltiumBody[];
  models: AltiumModel[];
  netClasses: AltiumNetClass[];
  diffPairs: AltiumDiffPair[];
  rules: AltiumRule[];
  stack: AltiumStack;
  sheet: AltiumSheet;
  notes: string[];
}

export function emptyAltiumBoard(): AltiumBoard {
  return {
    sourcePath: "",
    copperCount: 2,
    nets: [],
    comps: [],
    segs: [],
    lines: [],
    vias: [],
    pads: [],
    arcs: [],
    texts: [],
    polys: [],
    regions: [],
    fills: [],
    dims: [],
    bodies: [],
    models: [],
    netClasses: [],
    diffPairs: [],
    rules: [],
    stack: { copper: [], userAlias: [], hasMaskTop: false, hasMaskBot: false, maskTopMm: 0, maskBotMm: 0 },
    sheet: { xMm: 0, yMm: 0, widthMm: 0, heightMm: 0, valid: false },
    notes: [],
  };
}

export enum AltiumStrokeFont {
  Default = 1,
  SansSerif = 2,
  Serif = 3,
}

export enum AltiumFontType {
  Stroke = 0,
  TrueType = 1,
  Barcode = 2,
}