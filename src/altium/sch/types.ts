import type { Pt } from "../../kicad/sch/geom.js";

export type AltiumSchRecord = Map<string, string>;

export type AltiumSchFont = {
  id: number;
  size: number;
  rotation: number;
  name: string;
  bold: boolean;
  italic: boolean;
};

export type AltiumSchSheetInfo = {
  paper: string;
  /** Sheet width in Altium 10-mil DXP units. */
  width: number;
  /** Sheet height in Altium 10-mil DXP units. */
  height: number;
  portrait: boolean;
  fonts: Map<number, AltiumSchFont>;
};

export type AltiumSchPin = {
  name: string;
  number: string;
  /** Altium ELECTRICAL enum (0..7), identical to HQSch pin type. */
  electrical: number;
  /** Body attachment point in Altium sheet coordinates (10-mil, Y-up). */
  start: Pt;
  /** Electrical connection point in Altium sheet coordinates (10-mil, Y-up). */
  hot: Pt;
  /** 0=+X, 1=+Y, 2=-X, 3=-Y. */
  orientation: number;
  length: number;
  hidden: boolean;
  showName: boolean;
  showNumber: boolean;
};

export type AltiumSchGeom =
  | { kind: "line"; a: Pt; b: Pt }
  | { kind: "rect"; a: Pt; b: Pt; filled: boolean }
  | { kind: "poly"; pts: Pt[]; filled: boolean; closed: boolean }
  | { kind: "ellipse"; c: Pt; rx: number; ry: number; filled: boolean }
  | {
      kind: "arc";
      c: Pt;
      rx: number;
      ry: number;
      startAngle: number;
      endAngle: number;
    }
  | {
      kind: "text";
      at: Pt;
      text: string;
      size: number;
      orientation: number;
    };

export type AltiumSchParam = {
  name: string;
  value: string;
  at: Pt | null;
  orientation: number;
  fontId: number;
  hidden: boolean;
};

export type AltiumSchComponent = {
  uniqueId?: string;
  libRef: string;
  designItemId: string;
  sourceLib: string;
  description: string;
  at: Pt;
  orientation: number;
  mirrored: boolean;
  /** Total sub-part slots (Altium PARTCOUNT - 1, >= 1). */
  partCount: number;
  currentPartId: number;
  displayMode: number;
  ref: string;
  value: string;
  footprint: string;
  hideRef: boolean;
  hideValue: boolean;
  refAt: Pt | null;
  refOrientation: number;
  refFontSize: number;
  valAt: Pt | null;
  valOrientation: number;
  valFontSize: number;
  pins: AltiumSchPin[];
  geoms: AltiumSchGeom[];
  params: AltiumSchParam[];
};

export type AltiumSchNetLabel = {
  text: string;
  at: Pt;
  orientation: number;
  fontSize: number;
  hidden: boolean;
};

export type AltiumSchPower = {
  text: string;
  at: Pt;
  style: number;
  orientation: number;
  showNetName: boolean;
};

export type AltiumSchPort = {
  name: string;
  at: Pt;
  width: number;
  height: number;
  style: number;
  ioType: number;
  harnessType: string;
};

export type AltiumSchOffSheet = {
  name: string;
  at: Pt;
  style: number;
};

export type AltiumSchSheetEntry = {
  name: string;
  side: number;
  distanceFromTop: number;
  ioType: number;
  harnessType: string;
};

export type AltiumSchSheetSymbol = {
  uniqueId?: string;
  name: string;
  fileName: string;
  at: Pt;
  xSize: number;
  ySize: number;
  nameAt: Pt | null;
  fileAt: Pt | null;
  itemGuid: string;
  revisionGuid: string;
  entries: AltiumSchSheetEntry[];
};

export type AltiumSchHarnessEntry = {
  name: string;
  side: number;
  distanceFromTop: number;
};

export type AltiumSchHarnessConnector = {
  at: Pt;
  xSize: number;
  ySize: number;
  side: number;
  primaryPos: number;
  typeName: string;
  typeAt: Pt | null;
  hideType: boolean;
  entries: AltiumSchHarnessEntry[];
};

export type AltiumSchDoc = {
  absPath: string;
  sheet: AltiumSchSheetInfo;
  params: Map<string, string>;
  components: AltiumSchComponent[];
  wires: { a: Pt; b: Pt }[];
  buses: { a: Pt; b: Pt }[];
  busEntries: { a: Pt; b: Pt }[];
  harnessWires: { a: Pt; b: Pt }[];
  junctions: Pt[];
  netLabels: AltiumSchNetLabel[];
  powerObjects: AltiumSchPower[];
  ports: AltiumSchPort[];
  offSheets: AltiumSchOffSheet[];
  sheetSymbols: AltiumSchSheetSymbol[];
  harnessConnectors: AltiumSchHarnessConnector[];
  graphics: AltiumSchGeom[];
  noConnects: Pt[];
  images?: { a: Pt; b: Pt; b64: string }[];
  skippedImages: number;
};

export type AltiumSchImportStats = {
  outputPath: string;
  schematics: number;
  pages: number;
  parts: number;
  wires: number;
  buses: number;
  namedNets: number;
  skippedImages: number;
  missingSheets: string[];
  notes: string[];
};
