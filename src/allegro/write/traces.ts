import type { AllegroSeg } from "../types.js";
import { copperLayerId, mmToStore } from "../layers.js";
import { arcMidFromCenterCw } from "../../geom/arcMid.js";
import { TableId, netJson, resolveNetName, type WriteCtx } from "./context.js";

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

/**
 * 写入 trace_segment：与 KiCad/V5 显示一致——弧 `cx/cy=弧上中点`，`radius=圆半径`，`clockwise` 保留。
 * Gerber 经 `resolveTraceArcCenter` 辨圆心/中点（端距≈radius→圆心，否则三点还原）。
 */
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
      const mid = arcMidFromCenterCw(
        seg.x1Mm,
        seg.y1Mm,
        seg.x2Mm,
        seg.y2Mm,
        seg.cxMm,
        seg.cyMm,
        seg.radiusMm,
        seg.clockwise,
      );
      cx = mmToStore(mid.x);
      cy = mmToStore(mid.y);
      radius = mmToStore(seg.radiusMm);
      clockwise = seg.clockwise ? 1 : 0;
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
