import type { AltiumBoard } from "../types.js";
import { copperLayerId, mmToStore } from "../layers.js";
import { TableId } from "./context.js";
import { WriteCtx, resolveNetName } from "./context.js";

/**
 * Altium Tracks6 → `trace_path` → `trace_segment`（V5 AltiumWireDto）。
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
    // 与 V5 共享一次 DBU 转换，路径摘要与唯一子段的端点完全相同。
    const geometry = {
      layer_id: String(layerId),
      x1_mm: String(mmToStore(seg.x1Mm)),
      y1_mm: String(mmToStore(seg.y1Mm)),
      x2_mm: String(mmToStore(seg.x2Mm)),
      y2_mm: String(mmToStore(seg.y2Mm)),
      width_mm: String(width),
    };
    // 源 Track 是独立对象。相交、同宽或端点接触均不足以合并路径。
    const pathId = ctx.board.nextId("trace_path", TableId.TracePath);
    ctx.board.table("trace_path").add({
      id: pathId,
      net_id: String(net.id || -1),
      segment_count: "1",
      ...geometry,
    });
    ctx.board.table("trace_segment").add({
      id,
      ...geometry,
      seq_no: "0",
      segment_type: "1",
      cx_mm: "0",
      cy_mm: "0",
      radius_mm: "0",
      clockwise: "0",
    });
    const parent = ctx.board.addNode(pathId);
    ctx.board.addNode(id, parent);
    ctx.stats.trackSegs++;
  }
}
