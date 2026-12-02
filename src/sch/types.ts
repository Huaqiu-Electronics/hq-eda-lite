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
export type SchTextBaseline = "top" | "alphabetic" | "middle";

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
  /** image：data URL（如 data:image/png;base64,...）。 */
  imageSrc?: string;
  filled?: boolean;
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
};

export type SchSelGroup = {
  id: number;
  kind: SchSelKind;
  title?: string;
  value?: string;
  detail?: string;
  /** 电源/地符号（global 实例）。 */
  power?: boolean;
  connPts?: Pt[];
  /** 元件扩展属性（Datasheet / MPN 等）。 */
  props?: SchPropRow[];
  /** 元件管脚表。 */
  pins?: SchPinRow[];
};

export type SchPageDto = {
  title: string;
  box: { x: number; y: number; w: number; h: number } | null;
  prims: SchPrim[];
  groups: SchSelGroup[];
};

export type SchSceneDoc = {
  fmt: "sch-dto-1";
  version: number;
  path: string;
  theme: "light" | "dark";
  pageCount: number;
  pages: SchPageDto[];
};
