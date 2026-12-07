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
  /** 主尺寸（mask/兼容）：优先 top，否则 mid/bot */
  sizeXMm: number;
  sizeYMm: number;
  /** Pads6 body@21/25 / @29/33 / @37/41 — Top / Mid / Bottom */
  sizeTopXMm: number;
  sizeTopYMm: number;
  sizeMidXMm: number;
  sizeMidYMm: number;
  sizeBotXMm: number;
  sizeBotYMm: number;
  drillMm: number;
  slotLenMm: number;
  /**
   * Pads6 subs[5] hole_offset[0]（焊盘局部坐标）。
   * SMD 无孔时 Altium Gerber 仍用该偏移闪铜（AD001 U5 ±0.1 / SW3 ±0.15）。
   */
  holeOffsetXMm: number;
  holeOffsetYMm: number;
  angleDeg: number;
  /**
   * 阻焊外扩（mm）。`solderFromRule` 为真时忽略本值，跟 Rules6。
   * 手动模式可以正好是 −1（AD002 测试点/基准点），不能再拿 −1 当规则哨兵。
   */
  solderExpMm: number;
  solderFromRule: boolean;
  /** 锡膏外扩（mm）。语义同 `solderExpMm` / `pasteFromRule`。 */
  pasteExpMm: number;
  pasteFromRule: boolean;
  altiumLayer: number;
  compIndex: number;
  netName: string;
  thruHole: boolean;
  /**
   * Pads6 body[1] bit 0x20：阻焊盖油，焊盘本身不开窗（AD002 SJ0805）。
   * 同层 Fill 仍画开窗；锡膏不受影响。
   */
  tentSolder: boolean;
  isCircle: boolean;
  /** Pads6 ROUND 且宽高不等 → 胶囊/obround（金标常 %ADD…O,%） */
  isOval: boolean;
  cornerRMm: number;
  /** Pads6 body[49]/[50]/[51]：1=ROUND 2=矩形 3=八边形 */
  shapeTop: number;
  shapeMid: number;
  shapeBot: number;
  /**
   * 各层铜尺寸均为 0，外形由钻孔/槽孔补齐：只出阻焊+钻孔
   * （AD001 安装孔 / P6 槽孔金标 Cu 无 flash）。
   */
  holeOnlyPad: boolean;
  /**
   * Pads6 subs[5] ≥596B（APAD6_SIZE_AND_SHAPE）→ 启用 Remove Unused Pad Shapes：
   * 内层 mid 面积 < top 且该层无同网走线触及则不 flash。
   * sub5 为空/短（AD001 P10.18）→ false，各内层仍 flash mid（金标 In1 保留 19.5,96.1）。
   */
  removeUnusedPadShapes: boolean;
}

/**
 * Map Pads6 shape byte + size → circle/oval/roundrect flags for one layer.
 * `smdRoundRect`: APAD6 且无钻孔的 ROUND 不等边 → 金标 RoundedRectangle（r=短边/4）。
 * 通孔 ROUND 不等边即使有 APAD6 仍是胶囊 O（AD003 J200 Z*）。
 */
export function shapeFlagsFor(
  shape: number,
  sizeXMm: number,
  sizeYMm: number,
  opts?: { smdRoundRect?: boolean },
): { isCircle: boolean; isOval: boolean; cornerRMm: number } {
  if (shape === 1) {
    if (Math.abs(sizeXMm - sizeYMm) < 1e-4) {
      return { isCircle: true, isOval: false, cornerRMm: 0 };
    }
    // SMD+APAD6：RoundedRectangle，CornerRadius=短边/4（AD003 SOT 1.2×0.6→0.15）。
    // 其余 ROUND 不等边：%ADD…O,% 胶囊（EQFP / 通孔安装孔）。
    if (opts?.smdRoundRect) {
      return {
        isCircle: false,
        isOval: false,
        cornerRMm: 0.25 * Math.min(sizeXMm, sizeYMm),
      };
    }
    return { isCircle: false, isOval: true, cornerRMm: 0 };
  }
  return { isCircle: false, isOval: false, cornerRMm: 0 };
}

export function applyRoundShape(pad: AltiumPad): void {
  const flags = shapeFlagsFor(1, pad.sizeXMm, pad.sizeYMm, {
    smdRoundRect: pad.removeUnusedPadShapes && !pad.thruHole && pad.drillMm <= 1e-6,
  });
  pad.isCircle = flags.isCircle;
  pad.isOval = flags.isOval;
  pad.cornerRMm = flags.cornerRMm;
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

/** EmbeddedFonts6 解压后的板内嵌 TrueType/OpenType。 */
export interface AltiumEmbeddedFont {
  displayName: string;
  familyName: string;
  styleName: string;
  format: string;
  faceIndex: number;
  weight: number;
  italic: number;
  contentSha256: string;
  data: Buffer;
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
  embeddedFonts: AltiumEmbeddedFont[];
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
    embeddedFonts: [],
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