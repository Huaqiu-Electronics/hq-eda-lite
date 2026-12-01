/**
 * SchPageDto 风格 scene（对齐 Plugins/Buildins/Sch/SchView/SchPrimDto.h）。
 * 坐标：设计 mil，Y 向下（预览约定）。
 */

export type SchPrimKind = "line" | "rect" | "ellipse" | "poly" | "text" | "dot";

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

export type SchPrim = {
  kind: SchPrimKind;
  pts: Pt[];
  text?: string;
  color?: string;
  width?: number;
  fontHt?: number;
  filled?: boolean;
  closed?: boolean;
  zIndex?: number;
  groupId?: number;
  role?: SchPrimRole;
};

export type SchSelGroup = {
  id: number;
  kind: SchSelKind;
  title?: string;
  value?: string;
  detail?: string;
  connPts?: Pt[];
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
