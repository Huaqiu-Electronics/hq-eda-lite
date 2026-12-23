import type { AltiumBoard, AltiumArc } from "../types.js";
import { altiumCopperIndex, copperLayerId, mmToStore } from "../layers.js";
import { TableId } from "./context.js";
import { WriteCtx, resolveNetName } from "./context.js";

/** 带网导体弧用正式路径保存电气归属。非导体、无网弧由图形表处理。 */
export function writeRoutedArc(ctx: WriteCtx, arc: AltiumArc): boolean {
  const net = resolveNetName(ctx.nets, arc.netName);
  const layer = altiumCopperIndex(arc.altiumLayer, ctx.copper, ctx.src.stack.copper);
  const width = mmToStore(arc.widthMm);
  if (arc.keepout || layer < 0 || !net.id || width <= 0 || !(arc.radiusMm > 0)) return false;
  const point = (angle: number) => {
    const rad = angle * (Math.PI / 180);
    return {
      x: String(mmToStore(arc.cxMm + arc.radiusMm * Math.cos(rad))),
      y: String(mmToStore(arc.cyMm + arc.radiusMm * Math.sin(rad))),
    };
  };
  // 单个闭合三点弧的圆心不唯一。整圆保留为一路径内的两段半圆，共用闭合点。
  const count = arc.fullCircle ? 2 : 1;
  const sweep = arc.fullCircle ? 180 : ((arc.endDeg - arc.startDeg) % 360 + 360) % 360;
  const start = point(arc.startDeg);
  const end = arc.fullCircle ? start : point(arc.endDeg);
  const path = ctx.board.nextId("trace_path", TableId.TracePath);
  const common = { layer_id: String(copperLayerId(layer, ctx.copper)), width_mm: String(width) };
  ctx.board.table("trace_path").add({
    id: path, net_id: String(net.id), segment_count: String(count), ...common,
    x1_mm: start.x, y1_mm: start.y, x2_mm: end.x, y2_mm: end.y,
  });
  const parent = ctx.board.addNode(path);
  let from = start;
  for (let i = 0; i < count; ++i) {
    const to = i + 1 === count ? end : point(arc.startDeg + sweep);
    // TraceSegment 以弧上中点确定扫向。图形路径的同名列才表示圆心。
    const mid = point(arc.startDeg + (i + 0.5) * sweep);
    const id = ctx.board.nextId("trace_segment", TableId.TraceSegment);
    ctx.board.table("trace_segment").add({
      id, ...common, seq_no: String(i), segment_type: "2", clockwise: "0",
      x1_mm: from.x, y1_mm: from.y, x2_mm: to.x, y2_mm: to.y,
      cx_mm: mid.x, cy_mm: mid.y, radius_mm: String(mmToStore(arc.radiusMm)),
    });
    ctx.board.addNode(id, parent);
    from = to;
    ++ctx.stats.trackSegs;
  }
  return true;
}

/** Tracks6 的每条直线单独生成一条正式走线路径。 */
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
