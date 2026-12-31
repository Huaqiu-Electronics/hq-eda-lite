import type { AltiumBoard, AltiumPad, AltiumPt } from "./types.js";
import { mmToStore } from "./layers.js";
import { TableId, type WriteCtx } from "./write/context.js";
import { CurveMath } from "../geometry/curveMath.js";

/** 仅在层链、PADINDEX、网络和唯一外环一致时替换该层的基本盘。 */
export function bindInnerContours(b: AltiumBoard) {
  const slots = new Map<string, number[]>();
  b.regions.forEach((r, i) => {
    if (r.padIndex == null || r.altiumLayer < 2 || r.altiumLayer > 31 ||
        r.kind !== 0 || r.polyIndex >= 0 || r.keepout || r.boardOutline || r.boardCutout) return;
    const key = r.padIndex + "/" + r.altiumLayer;
    const group = slots.get(key) ?? [];
    group.push(i);
    slots.set(key, group);
  });
  const used = new Set<number>();
  for (const group of slots.values()) {
    // FreePoly 当前只回读一个外环。多岛、有孔和重复槽必须保持整组。
    if (group.length !== 1) continue;
    const source = group[0]!, r = b.regions[source]!, pad = b.pads[r.padIndex!];
    if (!pad?.thruHole || pad.holeOnlyPad || !(pad.drillMm > 0) || pad.altiumLayer !== 74 ||
        r.holes.length || (r.netName && r.netName !== pad.netName) ||
        (r.compIndex != null && r.compIndex >= 0 && r.compIndex !== pad.compIndex)) continue;
    const layers = b.stack.copper;
    const layer = layers.findIndex(s => s.altiumIndex === r.altiumLayer);
    if (layer <= 0 || layer >= b.copperCount - 1 || layers[layer]!.isPlane ||
        layers.some((s, i) => i !== layer && s.altiumIndex === r.altiumLayer)) continue;
    const points = localContour(pad, r.pts, !!b.comps[pad.compIndex]?.onBottom);
    if (!points) continue;
    (pad.innerContours ??= new Map()).set(layer, { source, points });
    used.add(source);
  }
  if (used.size) b.regions = b.regions.filter((_, i) => !used.has(i));
}

/** 逆变换到孔心坐标系。底面先逆转板角，再反射 X，圆弧方向同时翻转。 */
function localContour(pad: AltiumPad, pts: AltiumPt[], flip: boolean) {
  const angle = pad.angleDeg * Math.PI / 180, c = Math.cos(angle), s = Math.sin(angle);
  const local = (x: number, y: number) => [
    (flip ? -1 : 1) * ((x-pad.xMm)*c + (y-pad.yMm)*s), (y-pad.yMm)*c - (x-pad.xMm)*s,
  ] as const;
  const points = pts.map(p => {
    const [xMm, yMm] = local(p.xMm, p.yMm);
    const [cxMm, cyMm] = p.isArc ? local(p.cxMm, p.cyMm) : [0, 0];
    return { xMm, yMm, cxMm, cyMm, isArc: p.isArc, radiusMm: p.radiusMm, clockwise: p.clockwise !== flip };
  });
  const same = (a: AltiumPt, b: AltiumPt) =>
    mmToStore(a.xMm) === mmToStore(b.xMm) && mmToStore(a.yMm) === mmToStore(b.yMm);
  // 二进制重复的终点携带闭合弧，ASCII 首点自身携带闭合弧。
  if (points.length && same(points[0]!, points.at(-1)!)) points.shift();
  if (points.length < 3 || points.some((p,i) => same(p, points[(i+1)%points.length]!) ||
      (p.isArc && !(mmToStore(p.radiusMm) > 0)))) return;
  return points;
}

/** 自定义内层盘使用正式局部段表。孔心仍为实例原点，不能重复叠加基本盘的孔偏移。 */
export function writeInnerContour(ctx: WriteCtx, parent: string, layer: number, index: number, pts: AltiumPt[]) {
  const edit = ctx.edit, gid = edit.nextId("pad_geometry", TableId.PadGeometry);
  const point = (p: AltiumPt) => ({ x: mmToStore(p.xMm), y: mmToStore(p.yMm) });
  const edges = pts.map((p, i) => ({
    a: point(pts[(i+pts.length-1)%pts.length]!), b: point(p),
    center: p.isArc ? { x: mmToStore(p.cxMm), y: mmToStore(p.cyMm) } : undefined,
    radius: p.isArc ? mmToStore(p.radiusMm) : 0, clockwise: p.isArc && p.clockwise,
  }));
  const box = new CurveMath().ringBox(edges);
  edit.table("pad_geometry").add({ id: gid, layer_scope: "Inner_"+index, layer_id: String(layer),
    pad_use_type: "1", geometry_type: "5", shape_class: "custom", offset_x_mm: "0", offset_y_mm: "0",
    width_mm: String(Math.round(box.maxX-box.minX)), height_mm: String(Math.round(box.maxY-box.minY)),
    rotation_deg: "0", diameter_mm: "0", corner_radius_mm: "0" });
  edit.addNode(gid, parent);
  const cid = edit.nextId("pad_geometry_contour", TableId.PadGeometryContour);
  edit.table("pad_geometry_contour").add({ id: cid, pad_geometry_id: gid, contour_type: "1", seq_no: "0" });
  edges.forEach((e, i) => {
    edit.table("pad_geometry_contour_segment").add({
      id: edit.nextId("pad_geometry_contour_segment", TableId.PadGeometryContourSegment),
      contour_id: cid, seq_no: String(i), segment_type: e.center ? "2" : "1",
      x1: String(e.a.x), y1: String(e.a.y), x2: String(e.b.x), y2: String(e.b.y),
      cx: String(e.center?.x ?? 0), cy: String(e.center?.y ?? 0), radius: String(e.radius),
      clockwise: e.clockwise ? "1" : "0",
    });
  });
}
