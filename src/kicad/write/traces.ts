import type { KicadBoard, KicadSeg } from "../types";
import { mapKicadLayer, mmToStore } from "../layers";
import { arcMidFromCenterCw } from "../../geom/arcMid";
import { TBL } from "./ids";
import { WriteCtx, netJson, resolveNet } from "./context";

type SegRow = {
  seg: KicadSeg;
  layerId: number;
  width: number;
  netId: number;
  netName: string;
  id: string;
};

function endsTouch(
  a: { x1: number; y1: number; x2: number; y2: number },
  b: { x1: number; y1: number; x2: number; y2: number },
): boolean {
  const pts = [
    [a.x1, a.y1],
    [a.x2, a.y2],
  ];
  for (const [x, y] of pts) {
    if (
      (x === b.x1 && y === b.y1) ||
      (x === b.x2 && y === b.y2)
    ) {
      return true;
    }
  }
  return false;
}

export function writeTraces(ctx: WriteCtx, src: KicadBoard) {
  const prepared: SegRow[] = [];
  for (const seg of src.segments) {
    const layerId = mapKicadLayer(seg.layer, ctx.copper, ctx.copperNames);
    if (layerId == null) continue;
    // Mask 共层走线：开窗宽 = 铜宽 + 2×solder_mask_margin（0769/0215）。
    const onMask = /mask/i.test(seg.layer);
    const margin = onMask ? Math.max(0, seg.solderMaskMarginMm || 0) : 0;
    const width = mmToStore(seg.widthMm + 2 * margin);
    if (width <= 0) continue;
    const net = resolveNet(ctx.nets, seg.netId);
    const id = ctx.board.nextId("trace_segment", TBL.TraceSegment);
    prepared.push({
      seg,
      layerId,
      width,
      netId: net.id,
      netName: net.name,
      id,
    });
  }

  // group by net/layer/width
  const groups = new Map<string, SegRow[]>();
  for (const row of prepared) {
    const key = `${row.netId}/${row.layerId}/${row.width}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(row);
  }

  for (const group of groups.values()) {
    // chain connected segments into paths
    const unused = new Set(group);
    while (unused.size) {
      const start = unused.values().next().value as SegRow;
      unused.delete(start);
      const chain = [start];
      let grew = true;
      while (grew) {
        grew = false;
        for (const cand of [...unused]) {
          const head = chain[0];
          const tail = chain[chain.length - 1];
          const hs = {
            x1: mmToStore(head.seg.x1Mm),
            y1: mmToStore(head.seg.y1Mm),
            x2: mmToStore(head.seg.x2Mm),
            y2: mmToStore(head.seg.y2Mm),
          };
          const ts = {
            x1: mmToStore(tail.seg.x1Mm),
            y1: mmToStore(tail.seg.y1Mm),
            x2: mmToStore(tail.seg.x2Mm),
            y2: mmToStore(tail.seg.y2Mm),
          };
          const cs = {
            x1: mmToStore(cand.seg.x1Mm),
            y1: mmToStore(cand.seg.y1Mm),
            x2: mmToStore(cand.seg.x2Mm),
            y2: mmToStore(cand.seg.y2Mm),
          };
          if (endsTouch(ts, cs)) {
            chain.push(cand);
            unused.delete(cand);
            grew = true;
            break;
          }
          if (endsTouch(hs, cs)) {
            chain.unshift(cand);
            unused.delete(cand);
            grew = true;
            break;
          }
        }
      }

      const first = chain[0].seg;
      const last = chain[chain.length - 1].seg;
      const pathId = ctx.board.nextId("trace_path", TBL.TracePath);
      ctx.board.table("trace_path").add({
        id: pathId,
        net_id: String(chain[0].netId || 0),
        layer_id: String(chain[0].layerId),
        width_mm: String(chain[0].width),
        segment_count: String(chain.length),
        x1_mm: String(mmToStore(first.x1Mm)),
        y1_mm: String(mmToStore(first.y1Mm)),
        x2_mm: String(mmToStore(last.x2Mm)),
        y2_mm: String(mmToStore(last.y2Mm)),
      });
      const parent = ctx.board.addNode(pathId);
      chain.forEach((row, seq) => {
        const s = row.seg;
        // V5 显示：TraceSegment.cx/cy = 弧上中点（非圆心）；radius/clockwise 仍保留。
        let cxStore = 0;
        let cyStore = 0;
        if (s.isArc && s.radiusMm > 0) {
          const mid = arcMidFromCenterCw(
            s.x1Mm,
            s.y1Mm,
            s.x2Mm,
            s.y2Mm,
            s.cxMm,
            s.cyMm,
            s.radiusMm,
            s.clockwise,
          );
          cxStore = mmToStore(mid.x);
          cyStore = mmToStore(mid.y);
        }
        ctx.board.table("trace_segment").add({
          id: row.id,
          layer_id: String(row.layerId),
          seq_no: String(seq),
          segment_type: s.isArc ? "2" : "1",
          x1_mm: String(mmToStore(s.x1Mm)),
          y1_mm: String(mmToStore(s.y1Mm)),
          x2_mm: String(mmToStore(s.x2Mm)),
          y2_mm: String(mmToStore(s.y2Mm)),
          width_mm: String(row.width),
          cx_mm: String(cxStore),
          cy_mm: String(cyStore),
          radius_mm: s.isArc ? String(mmToStore(s.radiusMm)) : "0",
          clockwise: s.isArc && s.clockwise ? "1" : "0",
          raw_geom_json: netJson(row.netName, row.netId),
        });
        ctx.board.addNode(row.id, parent);
        ctx.stats.trackSegs++;
      });
    }
  }
}
