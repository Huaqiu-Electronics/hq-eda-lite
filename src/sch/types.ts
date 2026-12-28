/**
 * SchPageDto 风格 scene（对齐 Plugins/Buildins/Sch/SchView/SchPrimDto.h）。
 * 坐标：设计 mil，Y 向下（预览约定）。
 */

export type SchPrimKind =
  | "line"
  | "rect"
  | "ellipse"
  | "poly"
  | "text"
  | "dot"
  | "image";

export type SchPrimRole =
  | "other"
  | "symbolBody"
  | "symbolPin"
  | "symbolText"
  | "wire"
  | "wireAlias"
  | "junction";

export type SchSelKind = "lone" | "symbol" | "wire";

export type Pt = { x: number; y: number };

export type SchTextAlign = "left" | "center" | "right";
export type SchTextBaseline = "top" | "alphabetic" | "middle" | "bottom";

export type SchPrim = {
  kind: SchPrimKind;
  pts: Pt[];
  text?: string;
  color?: string;
  width?: number;
  fontHt?: number;
  /** 水平对齐；缺省 left。 */
  textAlign?: SchTextAlign;
  /** 垂直锚点；有 min/max 文本框时用 top，否则 alphabetic。 */
  textBaseline?: SchTextBaseline;
  /**
   * 字形顺时针角度（度，预览 Y 向下，与 canvas.rotate 一致）。
   * 符号本体文字随实例 rot 转动。管脚名/号在水平朝向为 0，垂直朝向为 -90
   * （对应 canvas font_escapement 900，字形沿管脚向上）。0 或省略表示水平。
   */
  textAngle?: number;
  /** image：data URL（如 data:image/png;base64,...）。 */
  imageSrc?: string;
  filled?: boolean;
  /** 实心填充色（HQSch `(fc …)`）；缺省时预览用描边色半透明。 */
  fillColor?: string;
  closed?: boolean;
  zIndex?: number;
  groupId?: number;
  role?: SchPrimRole;
};

export type SchPropRow = { key: string; value: string };

export type SchPinRow = {
  number: string;
  name: string;
  type: string;
  /** 电气热点（页坐标，Y 向下）。 */
  x?: number;
  y?: number;
  /** 管脚线段起点（页坐标）。 */
  x0?: number;
  y0?: number;
  /** 实例 portinst `(nc 1)`：只画 X，不画未连接方框。 */
  noConnect?: boolean;
};

export type SchSelGroup = {
  id: number;
  kind: SchSelKind;
  title?: string;
  value?: string;
  /** part/drawn 的 `(guid …)`，用于页内 occ 的 `instocc (refid N)` 匹配。 */
  refId?: number;
  detail?: string;
  /** 电源/地符号（global 实例）。 */
  power?: boolean;
  /**
   * power/offpage/port/title：属性面板不展示位号、PCB 封装和元件管脚；名称取实例 attr Name。
   * block：层次块，常规改为名称、值、原理图名称（cview），仍显示管脚。
   */
  symbolKind?: "power" | "offpage" | "port" | "title" | "block";
  connPts?: Pt[];
  /** 元件扩展属性（Datasheet / MPN 等）。 */
  props?: SchPropRow[];
  /** 元件管脚表。 */
  pins?: SchPinRow[];
};

/** 页边框与分区标尺。坐标为预览 mil，Y 向下，y 为页顶。 */
export type SchPageFrame = {
  x: number;
  y: number;
  w: number;
  h: number;
  /** bdvis：画外框与内框。 */
  border: boolean;
  /** gridvis：画分区刻度和区号。 */
  zones: boolean;
  hCount: number;
  vCount: number;
  /** 上下分区带高度（画布单位，10mil）。 */
  hBand: number;
  /** 左右分区带宽度。 */
  vBand: number;
  hLabels: string[];
  vLabels: string[];
};

export type SchPageDto = {
  dirty?: boolean;
  title: string;
  /** Occurrence 视图路径（如 `/`、`/ES8312`）；缺省表示非 occ 展开页。 */
  occPath?: string;
  /** UI 导航标题，如 `ES8311(/ES8312)/PAGE1`。 */
  navTitle?: string;
  /** 物理页键 `sch/PAGE`。 */
  baseKey?: string;
  box: { x: number; y: number; w: number; h: number } | null;
  /** 页边框。缺省表示文件没有 sizeinfo。 */
  frame?: SchPageFrame;
  prims: SchPrim[];
  groups: SchSelGroup[];
};

/** Occurrence Mode 文件树（对齐 ProjectTreeModel::insertSchemWhenSubModule）。 */
export type SchNavTreeNode = {
  kind: "sch" | "page";
  title: string;
  /** 该页节点在层次中的 occurrence 路径；仅 kind=page 时有效。 */
  occPath?: string;
  /** 扁平 pages[] 下标；仅 kind=page 时有效。 */
  pageIndex?: number;
  children?: SchNavTreeNode[];
};

export type SchSceneDoc = {
  dirty?: boolean;
  fmt: "sch-dto-1";
  version: number;
  path: string;
  theme: "light" | "dark";
  pageCount: number;
  pages: SchPageDto[];
  rootSchematic?: string;
  /** Occurrence 导航根（根原理图位于 "/")。 */
  navTree?: SchNavTreeNode;
  /** 没有任何层次块 cview 指向的原理图，与根原理图并列。 */
  navSiblings?: SchNavTreeNode[];
};
