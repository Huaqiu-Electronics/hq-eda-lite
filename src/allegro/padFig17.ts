/** FIG_SHAPE rings for padstacks (AllegroPadFig). Local Y is flipped once. */

import { u32 } from "./buf.js";
import { makeArcLayout, makeSegLayout, type BoardBox } from "./scanLayout.js";
import {
  cloneSegMap,
  findSeg,
  indexArcNodes,
  indexSegNodes,
  isClosedRing,
  makePolyPts,
  walkSegRing,
} from "./scanRing.js";
import { kXMaxDef, kXMinDef, kYMaxDef, kYMinDef } from "./scanLimits.js";
import type { AllegroPt } from "./types.js";
import type { AllegroUnits } from "./units.js";

const kShapeSize = 76;

function localBox(): BoardBox {
  return {
    xMin: kXMinDef,
    xMax: kXMaxDef,
    yMin: kYMinDef,
    yMax: kYMaxDef,
    coreXMin: kXMinDef,
    coreXMax: kXMaxDef,
    coreYMin: kYMinDef,
    coreYMax: kYMaxDef,
    fromPlace: false,
  };
}

export function readFiguresForPad(
  data: Buffer,
  keys: Set<number>,
  units: AllegroUnits,
  layout16: boolean,
): Map<number, AllegroPt[]> {
  const result = new Map<number, AllegroPt[]>();
  if (!keys.size) return result;
  const firstOff = layout16 ? 32 : 40;
  const offsets = new Map<number, number>();
  for (let offset = 0; offset + kShapeSize <= data.length; offset++) {
    // byte1=0：常规铜 FIG_SHAPE；byte1=2：阻焊等工艺层 FIG_SHAPE（样板 02 CONNECTOR_PIN1）。
    // 仅接受 padstack 显式请求的 key，故放宽 byte1 不会把段载荷里的 0x28 误收进来。
    if (data[offset] !== 0x28 || (data[offset + 1] !== 0 && data[offset + 1] !== 2)) continue;
    const key = u32(data, offset + 4);
    if (!keys.has(key) || offsets.has(key)) continue;
    offsets.set(key, offset);
  }
  if (!offsets.size) return result;
  const box = localBox();
  const lines = indexSegNodes(data, box, makeSegLayout(layout16), keys);
  const curves = cloneSegMap(lines);
  indexArcNodes(data, box, makeArcLayout(layout16), units, keys, curves);
  for (const [shapeKey, at] of offsets) {
    const first = u32(data, at + firstOff);
    if (!first || !findSeg(curves, first, shapeKey)) continue;
    const ring = walkSegRing(first, shapeKey, curves, units);
    if (!ring || !isClosedRing(ring.xs, ring.ys, units)) continue;
    const pts = makePolyPts(ring.xs, ring.ys, ring.arcs, units, true);
    if (pts.length < 3) continue;
    for (const point of pts) {
      point.yMm = -point.yMm;
      if (point.isArc) {
        point.cyMm = -point.cyMm;
        point.clockwise = !point.clockwise;
      }
    }
    result.set(shapeKey, pts);
  }
  return result;
}
