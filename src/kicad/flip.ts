/** Flip KiCad Y-down board coordinates to HQ Y-up. */

import type { KicadBoard, KicadPt } from "./types";

/** 单点 Y 取反；弧心同步，方向翻转。 */
function flipPt(pt: KicadPt): void {
  pt.yMm = -pt.yMm;
  if (pt.isArc) {
    pt.cyMm = -(pt.cyMm ?? 0);
    pt.clockwise = !pt.clockwise;
  }
}

/** 板级坐标：KiCad Y 向下 → HQ Y 向上（与 V5 flipKicadBoardYToHq 对齐）。 */
export function flipKicadBoardYToHq(board: KicadBoard): void {
  for (const seg of board.segments) {
    seg.y1Mm = -seg.y1Mm;
    seg.y2Mm = -seg.y2Mm;
    seg.cyMm = -seg.cyMm;
    if (seg.myMm != null) seg.myMm = -seg.myMm;
    if (seg.isArc) seg.clockwise = !seg.clockwise;
  }
  for (const via of board.vias) via.yMm = -via.yMm;
  for (const line of board.graphics) {
    line.y1Mm = -line.y1Mm;
    line.y2Mm = -line.y2Mm;
  }
  for (const arc of board.arcs) {
    arc.y1Mm = -arc.y1Mm;
    arc.y2Mm = -arc.y2Mm;
    arc.cyMm = -arc.cyMm;
    if (arc.myMm != null) arc.myMm = -arc.myMm;
    arc.clockwise = !arc.clockwise;
  }
  for (const circle of board.circles) {
    circle.cyMm = -circle.cyMm;
    if (circle.startYMm != null) circle.startYMm = -circle.startYMm;
  }
  for (const text of board.texts) {
    // Texts: flip Y only (keep angle — matches V5).
    text.yMm = -text.yMm;
  }
  // 多边形只翻坐标，不 reverse 顶点（丝印角序由 writeGraphics 规范）。
  for (const poly of board.polys) {
    for (const pt of poly.pts) flipPt(pt);
    for (const hole of poly.holes || []) {
      for (const pt of hole) flipPt(pt);
    }
  }
  for (const fp of board.footprints) {
    fp.yMm = -fp.yMm;
    fp.angleDeg = -fp.angleDeg;
    for (const pad of fp.pads) {
      pad.yMm = -pad.yMm;
      pad.angleDeg = -pad.angleDeg;
      // 板文件 pad 角为绝对朝向；入库相对 fp，须减掉 fp 角。
      pad.angleDeg -= fp.angleDeg;
      pad.drillOffsetYMm = -pad.drillOffsetYMm;
      if (pad.padstackLayers) {
        for (const geom of Object.values(pad.padstackLayers)) {
          if (geom.drillOffsetYMm != null) geom.drillOffsetYMm = -geom.drillOffsetYMm;
          for (const pt of geom.customPts ?? []) flipPt(pt);
        }
      }
      for (const pt of pad.customPts) flipPt(pt);
      // 描边与锚盘使用同一局部坐标系。
      for (const stroke of pad.maskStrokes ?? []) for (const pt of stroke.points) flipPt(pt);
    }
    for (const model of fp.models) {
      model.offsetYMm = -model.offsetYMm;
      model.rotZDeg = -model.rotZDeg;
    }
  }
  for (const zone of board.zones) {
    for (const pt of zone.outline) flipPt(pt);
    for (const fill of zone.fills) {
      for (const pt of fill.pts) flipPt(pt);
    }
  }
}
