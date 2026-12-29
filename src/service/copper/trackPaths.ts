import { CopperCurveCodec } from "../../board/copper/curveCodec";
import { CurveMath } from "../../geometry/curveMath";
import type { CurveEdge, CurvePoint } from "../../geometry/curveTypes";
import type { StrokePath } from "../../geometry/engineeringStroke";
import type { PadShapeInput } from "../../board/copper/padShape";

type SegmentRow = Record<string, unknown> & {
  id: string; width_dbu: number | null; pathGroup?: string; clearanceDbu: number; baseClearanceDbu: number;
};
type Part = { row: SegmentRow; net: number; sameNet: boolean };
type ViaHintRow = { netId: number; kind: string; pad: PadShapeInput; clearanceDbu: number; baseClearanceDbu: number };
type TrackPath = Part & { path: StrokePath; segmentIds: string[] };

const pointKey = ({ x, y }: CurvePoint) => `${x}:${y}`;
const viaKey = (layer: number, net: number, point: CurvePoint) => `${layer}:${net}:${pointKey(point)}`;
const math = new CurveMath();

function append(edges: CurveEdge[], edge: CurveEdge) {
  const previous = edges.at(-1);
  if (previous && !edge.center && !previous.center) {
    const ax = BigInt(previous.b.x) - BigInt(previous.a.x), ay = BigInt(previous.b.y) - BigInt(previous.a.y);
    const bx = BigInt(edge.b.x) - BigInt(edge.a.x), by = BigInt(edge.b.y) - BigInt(edge.a.y);
    if (ax * by === ay * bx && ax * bx + ay * by > 0n) {
      edges[edges.length - 1] = { a: previous.a, b: edge.b };
      return;
    }
  }
  edges.push(edge);
}

/** 当前层的连续原生线弧；只用本层实际存在的圆过孔，不借用走线的间距。 */
export function packCopperTrackPaths(layer: number, parts: Part[], vias: ViaHintRow[] = [], zoneNet = 0,
  edgeCache = new Map<string, CurveEdge>()): TrackPath[] {
  const viaCaps = new Map<string, { full: number; electrical: number }>();
  for (const via of vias) {
    if (via.netId <= 0 || via.kind !== "via" || via.pad.shape !== "circle" || !(via.pad.w > 0) || via.pad.w !== via.pad.h) continue;
    const key = viaKey(layer, via.netId, via.pad), radius = via.pad.w / 2;
    const previous = viaCaps.get(key);
    const sameNet = via.netId === zoneNet;
    viaCaps.set(key, { full: Math.max(previous?.full ?? 0, radius + (sameNet ? 0 : via.clearanceDbu)),
      electrical: Math.max(previous?.electrical ?? 0, radius + (sameNet ? 0 : via.baseClearanceDbu)) });
  }
  const groups = new Map<string, Part[]>();
  for (const part of parts) {
    const { row } = part;
    const key = JSON.stringify([layer, Number(row.width_dbu), part.sameNet, part.net, row.clearanceDbu, row.baseClearanceDbu, row.pathGroup ?? ""]);
    const group = groups.get(key);
    if (group) group.push(part);
    else groups.set(key, [part]);
  }
  const codec = new CopperCurveCodec(), paths: TrackPath[] = [];
  for (const key of [...groups.keys()].sort()) {
    const links = new Map<string, number[]>();
    const rows = groups.get(key)!;
    const segments = rows.map(({ row }, i) => {
      let edge = edgeCache.get(row.id);
      if (!edge) {
        // 图形段使用圆心；走线段的同名字段可能是弧上中点。
        edge = row.graphic ? codec.edge({ ...row, x1: row.x1_mm, y1: row.y1_mm, x2: row.x2_mm,
          y2: row.y2_mm, cx: row.cx_mm, cy: row.cy_mm, radius: row.radius_mm }, false, true) : codec.edge(row, true);
        edgeCache.set(row.id, edge);
      }
      for (const point of [edge.a, edge.b]) {
        const name = pointKey(point), linksAt = links.get(name);
        if (linksAt) linksAt.push(i);
        else links.set(name, [i]);
      }
      return edge;
    });
    const used = new Set<number>();
    const follow = (first: number, start: CurvePoint) => {
      const part = rows[first], { row, net } = part;
      const halfWidth = Math.ceil(Number(row.width_dbu) / 2);
      const edges: CurveEdge[] = [], segmentIds: string[] = [];
      const startKey = pointKey(start);
      let i = first, end = start, endKey = startKey;
      while (!used.has(i)) {
        const segment = segments[i];
        const edge = pointKey(segment.a) === endKey ? segment : math.reverse(segment);
        append(edges, edge);
        segmentIds.push(rows[i].row.id);
        used.add(i);
        end = edge.b;
        endKey = pointKey(end);
        if (endKey === startKey) break;
        const adjacent = links.get(endKey)!;
        if (adjacent.length !== 2) break;
        const next = adjacent.find(index => !used.has(index));
        if (next === undefined) break;
        i = next;
      }
      const closed = endKey === startKey;
      const cap = (point: CurvePoint) => {
        const via = !closed && net > 0 ? viaCaps.get(viaKey(layer, net, point)) : undefined;
        return via && via.full >= halfWidth + row.clearanceDbu &&
          via.electrical >= halfWidth + row.baseClearanceDbu ? "butt" : "round";
      };
      paths.push({ ...part, segmentIds, path: { edges, halfWidth, closed, startCap: cap(start), endCap: cap(end) } });
    };
    // 从路径端头/分叉出发；剩余的每个分量都是闭环。
    for (const [i, { a, b }] of segments.entries()) {
      if (used.has(i)) continue;
      if (links.get(pointKey(a))!.length !== 2) follow(i, a);
      else if (links.get(pointKey(b))!.length !== 2) follow(i, b);
    }
    for (const [i, { a }] of segments.entries()) if (!used.has(i)) follow(i, a);
  }
  return paths;
}

export function obstacleTrack({ row, path }: TrackPath) {
  return { edge: path.edges[0], path, radius: path.halfWidth + row.clearanceDbu,
    electricalRadius: path.halfWidth + row.baseClearanceDbu };
}
