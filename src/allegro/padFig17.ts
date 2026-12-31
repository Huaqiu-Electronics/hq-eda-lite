/** FIG_SHAPE rings for padstacks (AllegroPadFig). Local Y-down is flipped to Y-up. */

import { u32 } from "./buf.js";
import { etchCircle } from "./polyScan.js";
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
  const candidates: number[] = [];
  for (let offset = 0; offset + kShapeSize <= data.length; offset++) {
    // byte1=0：常规铜 FIG_SHAPE；byte1=2：阻焊等工艺层 FIG_SHAPE（样板 02 CONNECTOR_PIN1）。
    // 仅接受 padstack 显式请求的 key，故放宽 byte1 不会把段载荷里的 0x28 误收进来。
    if (data[offset] !== 0x28 || (data[offset + 1] !== 0 && data[offset + 1] !== 2)) continue;
    const key = u32(data, offset + 4);
    if (keys.has(key)) candidates.push(offset);
  }
  if (!candidates.length) return result;
  const box = localBox();
  const lines = indexSegNodes(data, box, makeSegLayout(layout16), keys);
  const curves = cloneSegMap(lines);
  indexArcNodes(data, box, makeArcLayout(layout16), units, keys, curves);
  // 载荷中的键不等于图形记录。先核实首段的父键，再拒绝歧义的同键定义。
  const offsets = new Map<number, number>();
  for (const at of candidates) {
    const key = u32(data, at + 4), first = u32(data, at + firstOff);
    if (first && findSeg(curves, first, key)) offsets.set(key, offsets.has(key) ? -1 : at);
  }
  const native172 = !layout16 && u32(data, 0) === 0x140400;
  for (const [shapeKey, at] of offsets) {
    if (at < 0) continue;
    const first = u32(data, at + firstOff);
    const node = findSeg(curves, first, shapeKey)!;
    // 17.2 FIG_SHAPE 可以只有一条整圆弧。尾键必须回形，不能借轮廓尺寸拟圆或覆盖内孔。
    if (native172 && (u32(data, at) & 0xfffdff) === 0x60028 && !u32(data, at + 36) &&
        node.next === shapeKey && node.fileOff + 84 <= data.length) {
      const circle = etchCircle(node, shapeKey, units);
      if (circle) {
        result.set(shapeKey, circle);
        continue;
      }
    }
    const ring = walkSegRing(first, shapeKey, curves, units);
    if (!ring || !isClosedRing(ring.xs, ring.ys, units)) continue;
    const pts = makePolyPts(ring.xs, ring.ys, ring.arcs, units, true);
    if (pts.length < 3) continue;
    // 金标 MACRO 与 FIG 局部坐标同向，保持源 Y。
    result.set(shapeKey, pts);
  }
  return result;
}
