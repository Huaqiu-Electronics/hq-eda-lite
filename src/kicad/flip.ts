/** Flip KiCad Y-down board coordinates to HQ Y-up. */

import type { KicadBoard, KicadPt } from "./types";

function flipPt(pt: KicadPt): void {
  pt.yMm = -pt.yMm;
  if (pt.isArc) {
    pt.cyMm = -pt.cyMm;
    pt.clockwise = !pt.clockwise;
  }
}

export function flipKicadBoardYToHq(board: KicadBoard): void {
  for (const seg of board.segments) {
    seg.y1Mm = -seg.y1Mm;
    seg.y2Mm = -seg.y2Mm;
    seg.cyMm = -seg.cyMm;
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
    arc.clockwise = !arc.clockwise;
  }
  for (const circle of board.circles) circle.cyMm = -circle.cyMm;
  for (const text of board.texts) {
    // Texts: flip Y only (keep angle — matches V5).
    text.yMm = -text.yMm;
  }
  for (const poly of board.polys) {
    for (const pt of poly.pts) flipPt(pt);
  }
  for (const fp of board.footprints) {
    fp.yMm = -fp.yMm;
    fp.angleDeg = -fp.angleDeg;
    for (const pad of fp.pads) {
      pad.yMm = -pad.yMm;
      pad.angleDeg = -pad.angleDeg;
      pad.angleDeg -= fp.angleDeg;
      pad.drillOffsetYMm = -pad.drillOffsetYMm;
      for (const pt of pad.customPts) flipPt(pt);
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
