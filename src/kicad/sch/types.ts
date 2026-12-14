import type { Pt } from "./geom";

export type KiPin = {
  name: string;
  number: string;
  type: string;
  /** KiCad connection point, millimetres, Y up. */
  hot: Pt;
  ang: number;
  length: number;
  nameSize: number;
  numSize: number;
  unit: number;
  style: number;
};

export type KiGeom =
  | { kind: "rect"; a: Pt; b: Pt; filled: boolean; unit: number; style: number }
  | { kind: "poly"; pts: Pt[]; filled: boolean; unit: number; style: number }
  | { kind: "ellipse"; c: Pt; r: number; unit: number; style: number }
  | { kind: "text"; at: Pt; text: string; size: number; unit: number; style: number };

export type KiProp = { name: string; value: string };

export type KiSymbol = {
  libId: string;
  power: boolean;
  refPrefix: string;
  value: string;
  footprint: string;
  hidePinNames: boolean;
  hidePinNumbers: boolean;
  pins: KiPin[];
  geoms: KiGeom[];
  /** 符号 property 全量（Reference / Value / Footprint / Datasheet …）。 */
  props: KiProp[];
};

export type KiFieldAt = { x: number; y: number; ang: number; size: number };

export type KiInst = {
  libId: string;
  at: Pt;
  ang: number;
  mirror: "" | "x" | "y";
  unit: number;
  convert: number;
  ref: string;
  value: string;
  footprint: string;
  hideRef: boolean;
  hideValue: boolean;
  refAt: KiFieldAt | null;
  valAt: KiFieldAt | null;
};

export type KiLabel = {
  text: string;
  at: Pt;
  ang: number;
  shape: string;
  hidden: boolean;
  size: number;
};

export type KiSheet = {
  at: Pt;
  size: Pt;
  name: string;
  file: string;
  nameAt: Pt | null;
  fileAt: Pt | null;
  pins: { name: string; shape: string; at: Pt }[];
};

export type KiGraphic =
  | { kind: "poly"; pts: Pt[] }
  | { kind: "rect"; a: Pt; b: Pt; filled: boolean }
  | { kind: "circle"; c: Pt; r: number }
  | { kind: "arc"; start: Pt; mid: Pt; end: Pt }
  | { kind: "text"; at: Pt; ang: number; text: string; size: number };

export type KiSheetFile = {
  absPath: string;
  paper: string;
  userWidth: number;
  userHeight: number;
  portrait: boolean;
  symbols: KiSymbol[];
  wires: { a: Pt; b: Pt }[];
  buses: { a: Pt; b: Pt }[];
  busEntries: { at: Pt; size: Pt }[];
  junctions: Pt[];
  labels: KiLabel[];
  globalLabels: KiLabel[];
  hierLabels: KiLabel[];
  instances: KiInst[];
  sheets: KiSheet[];
  graphics: KiGraphic[];
  noConnects: Pt[];
  images: number;
  tables: number;
};

export type HqWire = {
  id: number;
  tlast: string;
  nm: string;
  a: Pt;
  b: Pt;
  bus: boolean;
  aliases: { name: string; at: Pt }[];
};

export type HqPin = {
  name: string;
  number: string;
  pos: number;
  type: number;
  localHot: Pt;
  localStart: Pt;
  hot: Pt;
  bakedHot: Pt;
  bakedStart: Pt;
  nc: boolean;
  aliases: string[];
};

export type HqPart = {
  ref: string;
  value: string;
  pkg: string;
  lib: string;
  fp: string;
  at: Pt;
  rot: number;
  mir: number;
  id: number;
  guid: number;
  tlast: string;
  instName: string;
  hideRef: boolean;
  hideValue: boolean;
  refOff: Pt | null;
  valOff: Pt | null;
  pins: HqPin[];
};

export type HqSymInst = {
  kind: "global" | "port" | "offpage";
  name: string;
  sym: string;
  lib: string;
  at: Pt;
  rot: number;
  mir: number;
  id: number;
  guid: number;
  pinType: number;
  hot: Pt;
  /** Electrical name. `name` is the symbol instance name, which for a hierarchical port is the shape. */
  net: string;
  text: string;
  nameAt: Pt;
  nameFid: number;
  /** 2 centers the text. Labels leave this unset. */
  nameTj: number | null;
  hideName: boolean;
};

export type HqDrawnPin = {
  name: string;
  hot: Pt;
  type: number;
  bus: boolean;
  pos: number;
  nc: boolean;
  aliases: string[];
};

export type HqDrawn = {
  ref: string;
  value: string;
  cview: string;
  min: Pt;
  max: Pt;
  refAt: Pt;
  valAt: Pt;
  id: number;
  guid: number;
  pins: HqDrawnPin[];
};

export type HqGraphic =
  | { kind: "line"; a: Pt; b: Pt }
  | { kind: "rect"; a: Pt; b: Pt; filled: boolean }
  | { kind: "poly"; pts: Pt[] }
  | { kind: "text"; at: Pt; text: string; rot: number; size: number };

export type HqGeom =
  | { kind: "line"; a: Pt; b: Pt }
  | { kind: "rect"; a: Pt; b: Pt; filled: boolean }
  | { kind: "poly"; pts: Pt[]; filled: boolean }
  | { kind: "ellipse"; a: Pt; b: Pt }
  | { kind: "text"; at: Pt; text: string; size: number; tj?: number };

export type HqViewAttr = {
  key: string;
  value: string;
  at?: Pt;
  dt?: number;
  fid?: number;
  /** 已格式化的 r g b，不含 alpha。 */
  color?: string;
};

export type HqLibPin = {
  name: string;
  number: string;
  pos: number;
  type: number;
  hot: Pt;
  start: Pt;
  numAt: Pt;
  numFid?: number;
  shape?: number;
  /** 隐藏的 PinName 锚点；有名字且要显示的管脚不写这条。 */
  nameAt?: Pt;
};

export type HqLibCell = {
  name: string;
  pins: HqLibPin[];
  geoms: HqGeom[];
  attrs?: HqViewAttr[];
  bbox?: { a: Pt; b: Pt };
};

export type HqPackage = {
  name: string;
  lib: string;
  refdes: string;
  fp: string;
  pins: HqLibPin[];
  geoms: HqGeom[];
  hidePinNames: boolean;
  hidePinNumbers: boolean;
  /** 写入 nview attrs；缺省或空数组时不输出，原理图导入保持原样。 */
  attrs?: HqViewAttr[];
  /** 多单元时为 0，与 HQ 的 homo 一致。 */
  homo?: number;
  /** 同一 package 内的多个 cell。缺省时用 pins/geoms 写一个 cell。 */
  cells?: HqLibCell[];
  bbox?: { a: Pt; b: Pt };
};

export type HqSymbolDef = {
  kind: "global" | "port" | "offpage";
  name: string;
  lib: string;
  pins: { name: string; hot: Pt; start: Pt; type: number; shape?: number }[];
  geoms: HqGeom[];
};

export type HqOccurrence = {
  path: string;
  references: Map<number, string>;
  wireNames: Map<number, string>;
};

export type HqPage = {
  bitmaps?: { a: Pt; b: Pt; b64: string }[];
  occurrences?: HqOccurrence[];
  name: string;
  paper: string;
  metric: 0 | 1;
  p2p: number;
  w: number;
  h: number;
  wires: HqWire[];
  buses: HqWire[];
  parts: HqPart[];
  syms: HqSymInst[];
  drawn: HqDrawn[];
  graphics: HqGraphic[];
};

export type HqSchematic = {
  name: string;
  page: HqPage;
};

export type HqDesign = {
  singlePinNets?: boolean;
  root: string;
  schematics: HqSchematic[];
  packages: HqPackage[];
  symbols: HqSymbolDef[];
  maxId: number;
  skippedImages: number;
  skippedTables: number;
  namedNets: number;
};

export type SchImportStats = {
  outputPath: string;
  schematics: number;
  pages: number;
  parts: number;
  wires: number;
  buses: number;
  namedNets: number;
  skippedImages: number;
  skippedTables: number;
  notes: string[];
};
