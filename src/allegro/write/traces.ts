import { positionDbu } from "./position.js";
import { copperLayerId, mmToStore } from "../layers.js";
import { arcMidFromCenterCw } from "../../geom/arcMid.js";
import { TableId, resolveNetName, type WriteCtx } from "./context.js";

/**
 * 写入 trace_segment：与 KiCad/V5 显示一致——弧 `cx/cy=弧上中点`，`radius=圆半径`，`clockwise` 保留。
 * Gerber 经 `resolveTraceArcCenter` 辨圆心/中点（端距≈radius→圆心，否则三点还原）。
 */
export function writeTraces(ctx: WriteCtx): void {
  const copper = ctx.copper;
  // 路径身份来自 BRD 父键。没有父键的段必须独立，不能根据层、网或坐标拼接。
  type Path = {
    id: string; branch_key: string; net_id: string; layer_id: string; width_mm: string;
    x1_mm: string; y1_mm: string; x2_mm: string; y2_mm: string; segment_count: string;
  };
  const sources = new Map<number, Path>();
  const paths: Path[] = [];
  const segments: { parent: Path; row: Record<string,string> }[] = [];
  for (const seg of ctx.src.segs) {
    const width = mmToStore(seg.widthMm);
    if (width <= 0) continue;
    const net = resolveNetName(ctx.nets, seg.netName);
    const id = ctx.board.nextId("trace_segment", TableId.TraceSegment);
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
    // 子段与路径摘要共用同一次位置换算。线宽与弧参数保持长度换算。
    const geometry = {
      layer_id: String(copperLayerId(seg.layerIndex, copper)),
      x1_mm: String(positionDbu(ctx.src.units, seg.x1Mm)),
      y1_mm: String(positionDbu(ctx.src.units, seg.y1Mm)),
      x2_mm: String(positionDbu(ctx.src.units, seg.x2Mm)),
      y2_mm: String(positionDbu(ctx.src.units, seg.y2Mm)),
      width_mm: String(width),
    };
    const netId = String(net.id || -1);
    let parent = sources.get(seg.sourcePathKey);
    if (!parent || parent.net_id !== netId || parent.layer_id !== geometry.layer_id) {
      parent = {
        id: ctx.board.nextId("trace_path", TableId.TracePath),
        branch_key: seg.sourcePathKey ? String(seg.sourcePathKey) : "",
        net_id: netId, segment_count: "0", ...geometry,
      };
      if (seg.sourcePathKey) sources.set(seg.sourcePathKey, parent);
      paths.push(parent);
    }
    const seq_no = parent.segment_count;
    parent.segment_count = String(Number(seq_no) + 1);
    parent.x2_mm = geometry.x2_mm;
    parent.y2_mm = geometry.y2_mm;
    segments.push({ parent, row: {
      id, ...geometry, seq_no,
      segment_type: seg.isArc ? "2" : "1",
      cx_mm: String(cx),
      cy_mm: String(cy),
      radius_mm: String(radius),
      clockwise: String(clockwise),
    } });
  }
  // 段应指向父节点 ID。路径对象 ID、节点 ID 和源键分属不同标识空间。
  const roots = new Map<Path,string>();
  for (const path of paths) {
    ctx.board.table("trace_path").add(path);
    roots.set(path, ctx.board.addNode(path.id));
  }
  for (const {parent, row} of segments) {
    ctx.board.table("trace_segment").add(row);
    ctx.board.addNode(row.id!, roots.get(parent)!);
    ctx.stats.trackSegs++;
  }
}
