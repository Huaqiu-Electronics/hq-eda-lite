import type { AltiumBoard } from "../types.js";
import { copperLayerId, mmToStore } from "../layers.js";
import { TableId } from "./context.js";
import { WriteCtx, netJson, resolveNetName } from "./context.js";

/**
 * Altium Tracks6 → flat `trace_segment` roots（V5 AltiumWireDto）。
 * Tracks 仅直线（`segment_type=1`）；弧在 Arcs6 → `graphic_path`（圆心合同，PathStroke 显示）。
 * 若日后铜弧进 TraceSegment：须写 V5 显示中点合同（`cx/cy=弧中点`，`radius` 仍为圆半径），与 KiCad/Allegro 一致。
 */
export function writeTraces(ctx: WriteCtx, src: AltiumBoard): void {
  const copper = ctx.copper;
  for (const seg of src.segs) {
    const width = mmToStore(seg.widthMm);
    if (width <= 0) continue;
    // 铜层禁布线迹（body[2]==2；AD004 107 条 ×0.15 空网），金标 Gerber 不含。
    if (seg.keepout) continue;
    const layerId = copperLayerId(seg.layerIndex, copper);
    const net = resolveNetName(ctx.nets, seg.netName);
    const id = ctx.board.nextId("trace_segment", TableId.TraceSegment);
    ctx.board.table("trace_segment").add({
      id,
      layer_id: String(layerId),
      seq_no: "0",
      segment_type: "1",
      x1_mm: String(mmToStore(seg.x1Mm)),
      y1_mm: String(mmToStore(seg.y1Mm)),
      x2_mm: String(mmToStore(seg.x2Mm)),
      y2_mm: String(mmToStore(seg.y2Mm)),
      width_mm: String(width),
      cx_mm: "0",
      cy_mm: "0",
      radius_mm: "0",
      clockwise: "0",
      raw_geom_json: netJson(net.name, net.id),
    });
    ctx.board.addNode(id);
    ctx.stats.trackSegs++;
  }
}