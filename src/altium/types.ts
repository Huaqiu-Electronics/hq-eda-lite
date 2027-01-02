/** Altium `.PcbDoc` scan DTOs (mirrors AltiumPcbScan.h / related headers). */

export interface AltiumNet {
  index: number;
  name: string;
}

export interface AltiumComp {
  /** Explicit SOURCEDESIGNATOR, before the NAME and generated instance fallbacks. */
  logicalRefdes?: string;
  sourceRefdes?: string;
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
  polyIndex?: number;
  x1Mm: number;
  y1Mm: number;
  x2Mm: number;
  y2Mm: number;
  widthMm: number;
  layerIndex: number;
  netName: string;
  /** Tracks6 body[2]==2：禁布线（AD004 铺铜轮廓笔），金标铜层不含。 */
  keepout?: boolean;
  /**
   * `SOLDERMASKEXPANSIONMODE`：0=None 1=Rule 2=Manual。
   * ASCII 直接读；二进制来自 ExtendedPrimitive `PRIMITIVEOBJECTID=Track` TYPE=Mask。
   * 规则和手动模式分别读取板级与图元的单边外扩。
   */
  solderMaskExpMode?: number;
  /** 手动阻焊单边外扩，毫米，零值表示原笔宽。 */
  solderMaskExpMm?: number;
  /** 独立锡膏开窗模式及手动单边外扩，毫米。 */
  pasteMaskExpMode?: number;
  pasteMaskExpMm?: number;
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
  /** 扫描阶段的公称直径与避空直径，整数 AU。建栈时只发布毫米几何。 */
  diameterAu?: number;
  clearDiameterAu?: number;
  planeContact?: import("./planeContact.js").PlaneContact;
  xMm: number;
  yMm: number;
  sizeMm: number;
  drillMm: number;
  netName: string;
  /** 源过孔锁定状态，仅在导入时求工艺作用域。 */
  locked?: boolean;
  tentTop: boolean;
  tentBot: boolean;
  /**
   * 盲埋孔起止：ASCII `STARTLAYER`/`ENDLAYER`；Vias6 `body[29]`/`body[30]`（Altium 层号）。
   * 缺省 1/32 = Top→Bottom 通孔。经 `stack.copper` 映射物理序后写 padstack 跨层。
   */
  startAltiumLayer?: number;
  endAltiumLayer?: number;
  /**
   * Via `REMOVEDPADS` / Vias6 body[209+copperIdx]：内层已移除铜环。
   * copperIdx 与 Pad 相同（0=Top…）；导出 `_um` 跳过暗闪。
   */
  unusedMidRemoved?: boolean[];
  /**
   * 各铜层盘径（mm）。已展开时按物理铜序，带 sizeSlotMode 时按 AD 层号。
   * ASCII `TOPLAYERSIZE`/`MIDLAYER{n}SIZE`/`BOTTOMLAYERSIZE`。
   * Vias6：`body[74]`=`PADMODE`（0=SIMPLE 各层 `DIAMETER`；1=TOP_MIDDLE_BOTTOM
   * 槽 0/1/31；2=FULL_STACK 槽=`altiumIndex−1`，Bottom=31）。
   * `body[75+4*slot]` 为该层直径 AU；0 → `drillMm`（金标 In* 对 0mil 层闪 C,hole）。
   * 缺省（SIMPLE / 无分层字段）→ 各层均 `sizeMm`。
   */
  layerSizeMm?: number[];
  /** 尚未按实际层叠展开的 PADMODE。1 共用中间槽，2 按逻辑层独立取槽。 */
  sizeSlotMode?: 1 | 2;
  /** ASCII `BOTTOMLAYERSIZE`；write 时并入 `layerSizeMm[last]`。 */
  sizeBotMm?: number;
  /**
   * Via 阻焊单边外扩（mm）。与 Pad `solderExpMm` 同口径：
   * ASCII `CSEV=2`/`SOLDERMASKEXPANSIONMODE=Manual` → `SOLDERMASKEXPANSION_MANUAL`，≈0 则用 `CSE`；
   * Vias6 `body[66]`=2 + `body[54]` i32 AU（AD044 Manual 0 / 0.7874mil）。
   * `solderFromRule=false` 时 write 用此值（可 0）；未置 / Rule 仍走板规/`IsVia`。
   */
  solderExpMm?: number;
  /** CUSE 为真时从 CSB 读取的底面单边外扩。零是显式值。 */
  solderExpBotMm?: number;
  /** false = Manual（跟 `solderExpMm`）；true/缺省 = 跟规则。 */
  solderFromRule?: boolean;
  /** Vias6 body[258] / ASCII SOLDERMASKEXPANSIONFROMHOLEEDGE：手动外扩基径=孔径（AD042）。 */
  solderFromHoleEdge?: boolean;
}

export interface AltiumPad {
  planeContact?: import("./planeContact.js").PlaneContact;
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
  /**
   * 逐内层铜尺寸（mm），下标 = Mid 序号（1=Mid1/MIDXSIZE，2=MID2XSIZE…）。
   * 缺项回退 `sizeMidX/YMm`。AD058 安装孔 Mid2/Mid3=4mm、Mid1=5mm。
   */
  sizeMidXByLayer?: number[];
  sizeMidYByLayer?: number[];
  /** 单外环内层焊盘，键为物理槽位。每条边只在所属焊盘栈中写一次。 */
  innerContours?: Map<number, { source: number; points: AltiumPt[] }>;
  sizeBotXMm: number;
  sizeBotYMm: number;
  drillMm: number;
  slotLenMm: number;
  /**
   * ASCII `HOLETYPE=1` / APAD6 holeshape=1：方孔或矩形孔。
   * 金标平面开窗为 R（AD030 1.2064×3.4064、AD100 R,1.1×1.2）；HOLETYPE=2 仍为 O。
   */
  slotRect: boolean;
  /** ASCII `HOLEROTATION` / APAD6 slotrot：钻槽相对焊盘局部角（度）。 */
  slotAngleDeg: number;
  /**
   * Pads6 subs[5] hole_offset[0]（焊盘局部坐标）。
   * 铜/阻焊闪点相对 LOCATION 偏移；PTH 孔心仍在 LOCATION（AD058 金标孔 −83.2,50.2 / 铜 −83.0,50.0）。
   * SMD 无孔时把偏移并入闪点（AD001 U5 ±0.1 / SW3 ±0.15）。
   */
  holeOffsetXMm: number;
  holeOffsetYMm: number;
  angleDeg: number;
  /**
   * 阻焊外扩（mm，顶面 / CSE）。`solderFromRule` 为真时优先采用适用规则，缺失时保留本值。
   * 手动模式可以正好是 −1（AD002 测试点/基准点），不能再拿 −1 当规则哨兵。
   */
  solderExpMm: number;
  solderFromRule: boolean;
  /**
   * 底阻焊单边外扩（mm）。`solderBotFromCuse` 为真时用本值（ASCII `CSB` / Pads6 body@121），
   * 可为负（AD008 通孔底开窗远小于铜+顶 CSE）；否则底面跟顶面 `solderExpMm` / 规则。
   */
  solderExpBotMm: number;
  /** ASCII `CUSE` / Pads6 body[120]：底阻焊用独立 CSB。 */
  solderBotFromCuse: boolean;
  /**
   * ASCII `SOLDERMASKEXPANSIONFROMHOLEEDGE` / Pads6 body[125]：
   * 阻焊基径跟孔径（+外扩），非铜盘（AD014/016 MULTILAYER 安装孔）。
   */
  solderFromHoleEdge: boolean;
  /** 锡膏外扩（mm）。语义同 `solderExpMm` / `pasteFromRule`。 */
  pasteExpMm: number;
  pasteFromRule: boolean;
  /** 通孔钢网按面授权。缺省不生成开窗，阻焊盖油状态独立。 */
  thPasteTop?: boolean;
  thPasteBot?: boolean;
  altiumLayer: number;
  compIndex: number;
  netName: string;
  thruHole: boolean;
  /**
   * ASCII `PLATED` / Pads6 body[60]：镀通孔。FALSE/0 → NPTH。
   * 导出 `PadIsPlated` 平面规则与 drill_type=2（NonPlated）同源。
   */
  plated: boolean;
  /** Pads6 body[1] 的 0x20 和 0x40 分别控制顶面和底面阻焊。锡膏不受影响。 */
  tentSolderTop: boolean;
  tentSolderBot: boolean;
  /** SPM 指定了独立开窗的工艺层。基本铜盘在这些层上不再生成外扩闪光。 */
  customMaskLayers?: Set<number>;
  isCircle: boolean;
  /** Pads6 ROUND 且宽高不等 → 胶囊/obround（金标常 %ADD…O,%） */
  isOval: boolean;
  cornerRMm: number;
  /** APAD6 cornerradius[0]（%，仅 alt_shape[0]=9 RoundedRectangle）；r=pct×短边/2 */
  cornerPct?: number;
  /** PADMODE=1 的内层和底层独立于顶层。成员缺省表示本层不是圆角矩形，零是有效比例。 */
  layerCorners?: { mid?: number; bottom?: number };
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
  /**
   * APAD6 subs[5][596+i]（i=Altium 铜层序 0=Top…）：1=该内层焊盘已被 Remove Unused 剔除。
   * AD004 J8.B9 VBUSIN `0,1,1,1,0` → 仅 In4 留 mid；AD001 J6 全 0 → 全留。
   */
  unusedMidRemoved?: boolean[];
}

/**
 * Map Pads6 shape byte + size → circle/oval/roundrect flags for one layer.
 * `smdRoundRect`：仅正式圆角（APAD6 alt=9 / ASCII CRPCT|ROUNDEDRECTANGLE）。
 * SHAPE=ROUND 即使有 APAD6/`REMOVEDPADS` 仍是圆或胶囊（AD010 金标 C,0.35）。
 * 通孔 ROUND 不等边、无 cornerPct 时是胶囊 O（AD003 J200 Z*）。
 * **正式 cornerPct** 时通孔等边也走 RR，勿塌成 C（AD058 金标 ROUNDEDRECTD 2.5×2.5 r=50%）。
 */
export function shapeFlagsFor(
  shape: number,
  sizeXMm: number,
  sizeYMm: number,
  opts?: { smdRoundRect?: boolean; cornerPct?: number },
): { isCircle: boolean; isOval: boolean; cornerRMm: number } {
  if (shape === 1) {
    // 仅显式 cornerPct：RoundedRectangle（等边/不等边同一公式）。pct≥100 → 满圆角≡圆。
    // 缺省 50%（AD003 SOT 1.2×0.6→0.15）；AD004/AD046 有 10/18/20/25%。
    if (opts?.smdRoundRect) {
      // 显式 0% 的圆角矩形保留直角，只有未给出百分比时取默认值。
      const pct = opts.cornerPct ?? 50;
      const halfMin = 0.5 * Math.min(sizeXMm, sizeYMm);
      const cornerRMm = (pct / 100) * halfMin;
      // pct≥100 仅等边才收成圆。不等边满圆角是胶囊圆角矩形（AD049 0.3×1.448 r=0.15），
      // 金标 %AMROUNDEDRECT，勿写成 C。
      if (pct >= 100 && sizeXMm === sizeYMm) {
        return { isCircle: true, isOval: false, cornerRMm: 0 };
      }
      return { isCircle: false, isOval: false, cornerRMm };
    }
    if (sizeXMm === sizeYMm) {
      return { isCircle: true, isOval: false, cornerRMm: 0 };
    }
    // 其余 ROUND 不等边：%ADD…O,% 胶囊（EQFP / 通孔安装孔）。
    return { isCircle: false, isOval: true, cornerRMm: 0 };
  }
  return { isCircle: false, isOval: false, cornerRMm: 0 };
}

/** 仅正式 CRPCT / APAD6 alt=9 / ROUNDEDRECTANGLE 走 RoundedRectangle。 */
export function useSmdRoundRect(pad: AltiumPad): boolean {
  return pad.cornerPct != null;
}

export function applyRoundShape(pad: AltiumPad): void {
  const flags = shapeFlagsFor(1, pad.sizeXMm, pad.sizeYMm, {
    smdRoundRect: useSmdRoundRect(pad),
    cornerPct: pad.cornerPct,
  });
  pad.isCircle = flags.isCircle;
  pad.isOval = flags.isOval;
  pad.cornerRMm = flags.cornerRMm;
}

export interface AltiumArc {
  polyIndex?: number;
  cxMm: number;
  cyMm: number;
  radiusMm: number;
  startDeg: number;
  endDeg: number;
  widthMm: number;
  altiumLayer: number;
  netName: string;
  fullCircle: boolean;
  /** Arcs6 body[2]==2：禁布线弧。 */
  keepout: boolean;
  /**
   * `SOLDERMASKEXPANSIONMODE`：0=None 1=Rule 2=Manual（与 Track 同口径；AD059）。
   * ASCII 直读；二进制 ExtendedPrimitive `PRIMITIVEOBJECTID=Arc` TYPE=Mask。
   */
  solderMaskExpMode?: number;
  /** 手动阻焊单边外扩，毫米，零值表示原笔宽。 */
  solderMaskExpMm?: number;
  /** 独立锡膏开窗模式及手动单边外扩，毫米。 */
  pasteMaskExpMode?: number;
  pasteMaskExpMm?: number;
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
  /** Texts6 所属联合编号，零或缺失表示未归组。 */
  unionIndex?: number;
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
  /** 允许按可用宽度重新分行的反白段落。固定矩形内的换行符仍由字符串承载。 */
  wrapInvertedText?: boolean;
  /** 反白自由字的独立框角。xMm/yMm 保留实际字形基线。 */
  boxOrigin?: { xMm: number; yMm: number };
  /** 无框文字在显式左下或中心锚点上的局部墨区尺寸。与字号、折行框分别存储。 */
  inkSize?: { widthMm: number; heightMm: number };
  boxWidthMm: number;
  boxHeightMm: number;
  isComment: boolean;
  isDesignator: boolean;
  compIndex: number;
  fmt: AltiumTextFmt;
  barcode: AltiumBarcode;
}

/** SmartUnions/Data 一条（层叠表 UNIONTYPE=3 等）。 */
export interface AltiumSmartUnion {
  /** 仅供导入期重建层叠表。UNITS=0 毫米，1 mil。 */
  units?: number;
  angle?: number;
  layer: string;
  unionIndex: number;
  /** 3 = Layer Stack Tables（UnionNames）。 */
  unionType: number;
  x1Mm: number;
  y1Mm: number;
  x2Mm: number;
  y2Mm: number;
}

export interface AltiumSheet {
  /** 仅扫描期使用，图纸的毫米原点已经舍入，不能反推原始 AU。 */
  originAu?: { x: number; y: number };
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
  /** 源支撑圆上的入口角和有向扫角（度），独立于量化后的接缝。 */
  entryDeg?: number;
  sweepDeg?: number;
}

/** Region 的 SA/EA 定义逆时针角区间；轮廓反向时由 EA 起步。 */
export function bindRegionAngles(pt: AltiumPt, sa: number, ea: number): void {
  let span = (ea - sa) % 360;
  if (!Number.isFinite(span) || span === 0) return;
  if (span < 0) span += 360;
  pt.entryDeg = pt.clockwise ? ea : sa;
  pt.sweepDeg = pt.clockwise ? -span : span;
}

export interface AltiumRegion {
  name: string;
  netName: string;
  altiumLayer: number;
  kind: number;
  polyIndex: number;
  /** Board VX 外框，缺省时沿用 BoardRegions 中的板边。 */
  boardOutline?: boolean;
  boardCutout: boolean;
  keepout: boolean;
  pts: AltiumPt[];
  holes: AltiumPt[][];
  /** Owner component index (Regions6 body[7..8]); −1 = free. */
  compIndex?: number;
  /**
   * 由二进制或 ASCII 的一基 PADINDEX 换算出的零基下标，未引用时不设置。
   * Region 可以夹在 Pad 记录之间，扫完后统一解析组件和网络。
   */
  padIndex?: number;
  /**
   * `SOLDERMASKEXPANSIONMODE`：0=None 1=Rule 2=Manual。
   * 自由铜区仅 Rule/Manual 出阻焊开窗（AD046 底两大 G36）；None 不开（禁一律自由开窗）。
   */
  solderMaskExpMode?: number;
  /** Manual `SOLDERMASKEXPANSION_MANUAL`（mm）；Rule/缺省走板规。 */
  solderMaskExpMm?: number;
  /**
   * `PASTEMASKEXPANSIONMODE`：0=None 1=Rule 2=Manual。
   * 缺省 undefined：无正式字段时仍按 SMD 器件铜区出锡膏（AD004）。
   * 显式 None 不出（AD099 器件 Region）。
   */
  pasteMaskExpMode?: number;
  /** Manual `PASTEMASKEXPANSION_MANUAL`（mm）。 */
  pasteMaskExpMm?: number;
  /**
   * `ARCRESOLUTION`（mm）。缺省 0.5 mil。
   * Gerber 铜皮：≤0.1 mil 保留真弧（AD005）；更粗则按 0.008 mm 弦高半步折线（AD084）。
   */
  arcResolutionMm?: number;
}

export interface AltiumPoly {
  /** 失效的未铺阻焊边界不能代替实际填充岛。独立线弧保留在各自的记录中。 */
  invalidMaskBase?: boolean;
  /** 未铺的丝印网格保留设计边界和岛索引，不能将外环绘制成实心。 */
  hatchedOverlay?: boolean;
  /** AD 铺铜次序，独立于 Region 引用的 Polygon 记录下标。 */
  pourIndex?: number;
  /** 仅在 Polygon 启用 REMOVENECKS 且阈值有效时提供。 */
  neckWidthMm?: number;
  /** 启用 REMOVEISLANDSBYAREA 时的最小外环面积（平方 DBU）。 */
  minPolygonArea?: number;
  /** REMOVEDEAD 与按面积过滤可独立开启。 */
  removeDead?: boolean;
  name: string;
  netName: string;
  altiumLayer: number;
  pts: AltiumPt[];
  holes: AltiumPt[][];
  islands: AltiumRegion[];
}

export interface AltiumFill {
  /** 轴对齐矩形的整 AU 中心，仅在定位图纸原点前使用。 */
  centerAu?: { x: number; y: number };
  x1Mm: number;
  y1Mm: number;
  x2Mm: number;
  y2Mm: number;
  angleDeg: number;
  altiumLayer: number;
  netName: string;
  keepout: boolean;
  /** Owner component index (Fills6 body[7..8]); −1 = free. */
  compIndex?: number;
  /**
   * `SOLDERMASKEXPANSIONMODE`：0=None 1=Rule 2=Manual。
   * ASCII 直接读；二进制来自 ExtendedPrimitive `PRIMITIVEOBJECTID=Fill` TYPE=Mask。
   * 缺省 0：Mode=None 不开阻焊窗（AD097 两大假 R 闪）。
   */
  solderMaskExpMode?: number;
  /** Manual `SOLDERMASKEXPANSION_MANUAL`（mm）；可为负（AD099 −39.3701mil 收缩至无窗）。 */
  solderMaskExpMm?: number;
  /** 锡膏独立开窗，0 关闭、1 板规、2 手动。 */
  pasteMaskExpMode?: number;
  pasteMaskExpMm?: number;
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
  /** 仅显式拉伸体能与同一封装的 STEP 一起显示。 */
  isExtrusion?: boolean;
  /** 圆柱的轴向长度与半径以毫米记录，用于区分圆柱和矩形投影。 */
  cylinderRadiusMm?: number;
  cylinderHeightMm?: number;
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
  /** 显式投影面，缺失时沿用所属封装的安装面。 */
  projection?: number;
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
  netScope?: string;
  /** OBJECTCLEARANCES 中的对象对，值从 AD 内部单位转换为毫米。 */
  objectClearances?: Record<string, number>;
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
  /**
   * ASCII/Rules6 `SOLDERMASKFROMHOLE`：阻焊外扩相对孔径（AD052 Via IsVia +1mil
   * → 开窗 = drill+2×exp = 0.3048，非 size+2×exp）。
   */
  solderFromHole?: boolean;
  /** 锡膏按铜盘面积调整的百分比，可为负。 */
  pastePercent?: number;
  /** 通孔钢网按面授权。缺省不生成开窗，阻焊盖油状态独立。 */
  thPasteTop?: boolean;
  thPasteBot?: boolean;
  /** PlaneConnect `PAD.PLANECONNECTSTYLE`（All 规则分流）；空则回退 style。 */
  stylePad?: string;
  /** PlaneConnect `VIA.PLANECONNECTSTYLE`；空则回退 style。 */
  styleVia?: string;
  /** PlaneConnect Relief 热焊盘几何（PAD./VIA. 分流；缺省回退 gap/width/minWidth）。 */
  padReliefAirgapMm?: number;
  padReliefConductorMm?: number;
  padReliefEntries?: number;
  /** `PAD.RELIEFEXPANSION` / `RELIEFEXPANSION`：槽孔 THOVALD hub = slot+2×(exp+air)。 */
  padReliefExpansionMm?: number;
  viaReliefAirgapMm?: number;
  viaReliefConductorMm?: number;
  viaReliefEntries?: number;
  /** `VIA.RELIEFEXPANSION` / `RELIEFEXPANSION`。 */
  viaReliefExpansionMm?: number;
}

/**
 * REMOVEDPADS / Vias6@209 位按下标 = AltiumLayer−1。
 * 导出 `_um` 须按 stack.copper 物理序重排，否则 Mid 重排板（AD046）In* 错位。
 */
export function remapUnusedMidToPhysical(
  um: boolean[] | undefined,
  stackCu: readonly { altiumIndex: number }[],
): boolean[] | undefined {
  if (!um || !um.some(Boolean) || stackCu.length < 2) return um;
  const out = new Array<boolean>(Math.max(um.length, stackCu.length)).fill(false);
  let any = false;
  for (let phys = 0; phys < stackCu.length; phys++) {
    const altiumIdx = stackCu[phys]!.altiumIndex;
    if (!(altiumIdx >= 1)) continue;
    const bit = !!um[altiumIdx - 1];
    out[phys] = bit;
    if (bit) any = true;
  }
  return any ? out : undefined;
}

export interface AltiumStackCu {
  altiumIndex: number;
  name: string;
  /**
   * Altium Internal Plane（LAYER 39–54）在 LAYER*NEXT 链上出现时为 true。
   * 写入 layer_stack.layer_type=plane，Gerber 名 CopperPlaneN.GPN（InP）。
   */
  isPlane?: boolean;
  /**
   * Board `PLANE{n}NETNAME`（n=altiumIndex−38）。单网如 `GND`；
   * `(No Net)` / `(Multiple Nets)` 表示无网或分割平面（导出不按同网省略开窗）。
   */
  netName?: string;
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
  /** 标注引用的原始序号在跨层展开前确定，解析完成后释放。 */
  dimensionWidths?: Map<string, number>;
  bodies: AltiumBody[];
  models: AltiumModel[];
  embeddedFonts: AltiumEmbeddedFont[];
  // KIND=1 是器件类，仅导入求值期间持有位号集合。键和值均为大写。
  componentClasses?: Map<string, Set<string>>;
  /** KIND=3 独立于器件类，超类仅作用于焊盘。 */
  padClasses?: { supers: Set<string>; members: Map<string, Set<string>> };
  netClasses: AltiumNetClass[];
  diffPairs: AltiumDiffPair[];
  rules: AltiumRule[];
  stack: AltiumStack;
  sheet: AltiumSheet;
  /**
   * Board `PULLBACKDISTANCE`（毫米）。Internal Plane 负片 Gerber 板边开窗笔宽 = 2×pullback。
   * 0 = 未写入；不编码 PlaneConnect Relief/Direct（热焊盘连通模式已屏蔽）。
   */
  planePullbackMm: number;
  /** Lowercase name → value from sibling `.PrjPcb` `[ParameterN]` (e.g. project_title). */
  projectParams: Record<string, string>;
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
    componentClasses: new Map(),
    padClasses: { supers: new Set(), members: new Map() },
    netClasses: [],
    diffPairs: [],
    rules: [],
    stack: { copper: [], userAlias: [], hasMaskTop: false, hasMaskBot: false, maskTopMm: 0, maskBotMm: 0 },
    sheet: { xMm: 0, yMm: 0, widthMm: 0, heightMm: 0, valid: false },
    planePullbackMm: 0,
    projectParams: {},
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
