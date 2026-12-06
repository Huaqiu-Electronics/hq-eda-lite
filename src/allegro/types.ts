/** Allegro scan DTOs (AllegroPlace / AllegroRoute / AllegroPad). */

import type { AllegroUnits } from "./units.js";

export interface AllegroNet {
  key: number;
  name: string;
}

export interface AllegroComp {
  key: number;
  definitionKey: number;
  refdes: string;
  packageName: string;
  xMm: number;
  yMm: number;
  angleDeg: number;
  onBottom: boolean;
  flipLocalX: boolean;
  layerIndex: number;
}

export interface AllegroSeg {
  x1Mm: number;
  y1Mm: number;
  x2Mm: number;
  y2Mm: number;
  widthMm: number;
  layerIndex: number;
  netName: string;
  isArc: boolean;
  cxMm: number;
  cyMm: number;
  radiusMm: number;
  clockwise: boolean;
  sourceKey: number;
  sourcePathKey: number;
}

/** Point i describes the edge that arrives at this point (FIG / pour rings). */
export interface AllegroPt {
  xMm: number;
  yMm: number;
  isArc: boolean;
  cxMm: number;
  cyMm: number;
  radiusMm: number;
  clockwise: boolean;
  widthMm: number;
}

export function emptyPt(): AllegroPt {
  return {
    xMm: 0,
    yMm: 0,
    isArc: false,
    cxMm: 0,
    cyMm: 0,
    radiusMm: 0,
    clockwise: false,
    widthMm: 0,
  };
}

export interface AllegroPadLayer {
  layerIndex: number;
  sizeXMm: number;
  sizeYMm: number;
  figType: number;
  outline: AllegroPt[];
}

export interface AllegroPadGeom {
  xMm: number;
  yMm: number;
  drillMm: number;
  figType: number;
  hasCopper: boolean;
  layers: AllegroPadLayer[];
}

export interface AllegroPad {
  refdes: string;
  number: string;
  xMm: number;
  yMm: number;
  sizeXMm: number;
  sizeYMm: number;
  drillMm: number;
  figType: number;
  layerGeometries: AllegroPadLayer[];
  hasCopper: boolean;
  stackName: string;
  netName: string;
  sourcePinKey: number;
  sourceDefKey: number;
  sourceInstKey: number;
  boardLevel: boolean;
  isMechanical: boolean;
  angleDeg: number;
  onBottom: boolean;
  ownerName: string;
}

export interface AllegroVia {
  sourceKey: number;
  xMm: number;
  yMm: number;
  sizeMm: number;
  drillMm: number;
  padKey: number;
  stackName: string;
  netName: string;
  layerFromIndex: number;
  layerToIndex: number;
}

export interface AllegroPoly {
  layerIndex: number;
  netName: string;
  pts: AllegroPt[];
}

export interface AllegroGfx {
  layerIndex: number;
  pts: AllegroPt[];
}

export interface AllegroBoard {
  sourcePath: string;
  versionText: string;
  magic: number;
  units: AllegroUnits;
  copperCount: number;
  layerNames: string[];
  segLayout16: boolean;
  nets: AllegroNet[];
  comps: AllegroComp[];
  fpDefKeys: Set<number>;
  segs: AllegroSeg[];
  vias: AllegroVia[];
  pads: AllegroPad[];
  pours: AllegroPoly[];
  gfx: AllegroGfx[];
  notes: string[];
}

export class AllegroImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AllegroImportError";
  }
}
