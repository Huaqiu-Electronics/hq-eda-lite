import { cellInt, type ProjectTables } from "../../orm";
import type { SegInput } from "./geomSample";
import type { GerbvImage } from "./gerbvNative";
import { segFromRow, segsToLpcCmds } from "./gerbvShapeGeometry";

/** 只投影导入时已确定的独立热开窗。局部 DBU 与普通引脚使用同一镜像和旋转顺序。 */
export function thermalRegions(proj: ProjectTables) {
  const geometries = proj.rows("pad_geometry").filter(g =>
    cellInt(g, "pad_use_type") === 4 || cellInt(g, "pad_use_type") === 3);
  const antipads = new Map<string, { x: number; y: number; w: number; h: number }>();
  const thermalSlots = new Set<string>();
  const byStack = new Map<string, { x: number; y: number; rings: SegInput[][] }>();
  if (geometries.length) {
    // 经正式对象树关联 padstack。每个符号可以有多个外环，绝不跨几何拼段。
    const nodes = proj.rows("object_node");
    const objects = new Map(nodes.map(n => [n.id, n.object_id]));
    const parent = new Map(nodes.map(n => [n.object_id, objects.get(n.parent_node_id)]));
    // 按 contour_id 收集后用 seq_no 排序，工程表的物理行序不参与出片。
    const segments = new Map<string, Record<string,string>[]>();
    for (const s of proj.rows("pad_geometry_contour_segment")) {
      const rows = segments.get(s.contour_id) ?? [];
      rows.push(s);
      segments.set(s.contour_id, rows);
    }
    const contours = new Map<string, Record<string,string>[]>();
    for (const c of proj.rows("pad_geometry_contour")) {
      const rows = contours.get(c.pad_geometry_id) ?? [];
      rows.push(c);
      contours.set(c.pad_geometry_id, rows);
    }
    const order = (a: Record<string,string>, b: Record<string,string>) =>
      cellInt(a, "seq_no") - cellInt(b, "seq_no");
    for (const g of geometries) {
      const stack = parent.get(g.id);
      if (!stack) continue;
      const key = stack + "/" + cellInt(g, "layer_id");
      if (cellInt(g, "pad_use_type") === 3) {
        const type = cellInt(g, "geometry_type");
        if (type === 4 || type === 2) {
          const w = cellInt(g, "width_mm"), h = cellInt(g, "height_mm");
          if (w > 0 && h > 0 && (type === 4 || w === h)) {
            antipads.set(key, { x: cellInt(g, "offset_x_mm"), y: cellInt(g, "offset_y_mm"), w, h });
          }
        }
        continue;
      }
      thermalSlots.add(key);
      if (cellInt(g, "geometry_type") !== 5) continue;
      const cs = (contours.get(g.id) ?? []).sort(order);
      if (!cs.length || cs.some((c,i) => cellInt(c,"contour_type") !== 1 || cellInt(c,"seq_no") !== i)) continue;
      const rings = cs.map(c => {
        const ss = (segments.get(c.id!) ?? []).sort(order);
        if (ss.some((s,i) => cellInt(s,"seq_no") !== i)) return [];
        return ss.map(s => segFromRow(s, "x1","y1","x2","y2","cx","cy","radius"));
      });
      // 段链损坏不能只画半个符号。
      if (rings.some(r => r.length < 3 || r.some((s,i) => {
        const b = r[(i+1)%r.length]!;
        return s.x2 !== b.x1 || s.y2 !== b.y1 || !(s.st === 1 || (s.st === 2 && (s.rad ?? 0) > 0));
      }))) continue;
      byStack.set(stack + "/" + cellInt(g,"layer_id"), {
        x: cellInt(g, "offset_x_mm"), y: cellInt(g, "offset_y_mm"), rings,
      });
    }
  }
  return (image: GerbvImage, stack: string, lid: number, x: number, y: number,
          angle: number, mirror: boolean): boolean => {
    const key = stack + "/" + lid;
    const symbol = byStack.get(key);
    // 仅有源避让槽时，沿用该槽的局部尺寸和偏移，不将长轴当圆径。
    const anti = !thermalSlots.has(key) ? antipads.get(key) : undefined;
    const origin = symbol ?? anti;
    if (!origin) return false;
    const rad = angle * Math.PI / 180, c = Math.cos(rad), s = Math.sin(rad);
    function place(dx: number, dy: number) {
      const u = (dx + origin!.x) * (mirror ? -1 : 1), v = dy + origin!.y;
      return [Math.round(x + u*c - v*s), Math.round(y + u*s + v*c)] as const;
    }
    if (anti) {
      const [ox,oy] = place(0,0);
      const x0 = ox/1e6, y0 = oy/1e6, w = anti.w/1e6, h = anti.h/1e6;
      if (w === h) image.addFlashCircle(x0, y0, w, false);
      else if (angle % 90 === 0 && image.addFlashObround) {
        const swap = angle % 180 !== 0;
        image.addFlashObround(x0, y0, swap ? h : w, swap ? w : h, false);
      } else {
        // 任意方向长圆等于两个圆心间的圆头描边。
        const dx = (Math.max(w-h,0)*c - Math.max(h-w,0)*s)/2;
        const dy = (Math.max(w-h,0)*s + Math.max(h-w,0)*c)/2;
        image.addLine(x0-dx,y0-dy,x0+dx,y0+dy,Math.min(w,h),false);
      }
      return true;
    }
    if (!symbol || !image.appendRegionLpc) return false;
    // 镜像会翻转有向弧，旋转和平移只改变端点和圆心。
    for (const ring of symbol.rings) {
      const world = ring.map(edge => {
        const [x1, y1] = place(edge.x1, edge.y1);
        const [x2, y2] = place(edge.x2, edge.y2);
        const [cx, cy] = place(edge.cx ?? 0, edge.cy ?? 0);
        return { ...edge, x1, y1, x2, y2, cx, cy, cw: !!edge.cw !== mirror };
      });
      image.appendRegionLpc(segsToLpcCmds(world), [], { collapseNearCircle: false });
    }
    return true;
  };
}
