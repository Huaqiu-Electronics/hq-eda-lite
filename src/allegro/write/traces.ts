import type { AllegroSeg } from "../types.js";
import { copperLayerId, mmToStore } from "../layers.js";
import { TableId, netJson, resolveNetName, type WriteCtx } from "./context.js";

const kTwoPi = Math.PI * 2;

/** TraceSegment contract: cx/cy is the arc midpoint, radius is start→mid distance. */
export function centerToMid(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  cx: number,
  cy: number,
  radiusMm: number,
  clockwise: boolean,
): { midX: number; midY: number; startToMid: number } | null {
  if (!(radiusMm > 0)) return null;
  const startAng = Math.atan2(y1 - cy, x1 - cx);
  const endAng = Math.atan2(y2 - cy, x2 - cx);
  let sweep = endAng - startAng;
  if (clockwise) {
    while (sweep >= 0) sweep -= kTwoPi;
  } else {
    while (sweep <= 0) sweep += kTwoPi;
  }
  if (Math.abs(sweep) < 1e-12) sweep = clockwise ? -kTwoPi : kTwoPi;
  const midAng = startAng + sweep * 0.5;
  const midX = cx + radiusMm * Math.cos(midAng);
  const midY = cy + radiusMm * Math.sin(midAng);
  const startToMid = Math.hypot(midX - x1, midY - y1);
  if (!(startToMid > 0)) return null;
  return { midX, midY, startToMid };
}

function traceJson(seg: AllegroSeg, netName: string, netId: number, pathGroup: string): string {
  const body: Record<string, unknown> = {};
  if (netName && netId) {
    body.net = netName;
    body.netId = netId;
  }
  if (seg.sourcePathKey) {
    body.path_group = pathGroup;
    body.source_path_key = String(seg.sourcePathKey);
    body.source_segment_key = String(seg.sourceKey);
  }
  return Object.keys(body).length ? JSON.stringify(body) : netJson(netName, netId);
}

export function writeTraces(ctx: WriteCtx): void {
  const copper = ctx.copper;
  const pathIds = new Map<number, string>();
  for (const seg of ctx.src.segs) {
    const width = mmToStore(seg.widthMm);
    if (width <= 0) continue;
    const net = resolveNetName(ctx.nets, seg.netName);
    const id = ctx.board.nextId("trace_segment", TableId.TraceSegment);
    if (seg.sourcePathKey && !pathIds.has(seg.sourcePathKey)) {
      pathIds.set(seg.sourcePathKey, id);
    }
    let cx = 0;
    let cy = 0;
    let radius = 0;
    let clockwise = 0;
    if (seg.isArc && seg.radiusMm > 0) {
      const mid = centerToMid(
        seg.x1Mm,
        seg.y1Mm,
        seg.x2Mm,
        seg.y2Mm,
        seg.cxMm,
        seg.cyMm,
        seg.radiusMm,
        seg.clockwise,
      );
      if (mid) {
        cx = mmToStore(mid.midX);
        cy = mmToStore(mid.midY);
        radius = mmToStore(mid.startToMid);
        clockwise = 0;
      } else {
        cx = mmToStore(seg.cxMm);
        cy = mmToStore(seg.cyMm);
        radius = mmToStore(seg.radiusMm);
        clockwise = seg.clockwise ? 1 : 0;
      }
    }
    ctx.board.table("trace_segment").add({
      id,
      layer_id: String(copperLayerId(seg.layerIndex, copper)),
      seq_no: "0",
      segment_type: seg.isArc ? "2" : "1",
      x1_mm: String(mmToStore(seg.x1Mm)),
      y1_mm: String(mmToStore(seg.y1Mm)),
      x2_mm: String(mmToStore(seg.x2Mm)),
      y2_mm: String(mmToStore(seg.y2Mm)),
      width_mm: String(width),
      cx_mm: String(cx),
      cy_mm: String(cy),
      radius_mm: String(radius),
      clockwise: String(clockwise),
      raw_geom_json: traceJson(seg, net.name, net.id, pathIds.get(seg.sourcePathKey) ?? id),
    });
    ctx.board.addNode(id);
    ctx.stats.trackSegs++;
  }
}
