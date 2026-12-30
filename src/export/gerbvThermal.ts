import { slotReliefRings } from "../board/slotRelief.js";
import { cellInt, type ProjectTables } from "../../orm";
import type { SegInput } from "./geomSample";
import { padContourPoints } from "../board/padContour";
import type { GerbvImage } from "./gerbvNative";
import { segFromRow, segsToLpcCmds } from "./gerbvShapeGeometry";

/** 只投影导入时已确定的独立热开窗。局部 DBU 与普通引脚使用同一镜像和旋转顺序。 */
export function thermalRegions(proj: ProjectTables, explicitViaSlots = false, resolvedOnly = false) {
  const geometries = proj.rows("pad_geometry").filter(g =>
    cellInt(g, "pad_use_type") === 4 || cellInt(g, "pad_use_type") === 3);
  const antipads = new Map<string, { x: number; y: number; w: number; h: number }>();
  // 负片普通长圆替代热闪时是 Clear，异网避让孔是 Dark。几何相同也不能混用极性。
  const reliefs = new Map<string, { x: number; y: number; w: number; h: number }>();
  const rectangles = new Set<string>();
  const resolvedRects = new Set<string>();
  const direct = new Set<string>();
  const thermalSlots = new Set<string>();
  const byStack = new Map<string, { x: number; y: number; rotation: number; rings: SegInput[][] }>();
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
        // 过孔兼容栈内的通用避让圆没有实例连通结论。
        const resolved = /^allegro_antipad_\d+$/.test(g.figure_name ?? "");
        if (resolvedOnly && !resolved) continue;
        if (explicitViaSlots && !resolved && !["allegro_fig_2", "allegro_fig_11"].includes(g.figure_name)) continue;
        const type = cellInt(g, "geometry_type");
        const rectangle = type === 1 && g.shape_class === "rect";
        if (rectangle) rectangles.add(key);
        if (rectangle && resolved) resolvedRects.add(key);
        if (rectangle || type === 4 || type === 2) {
          const w = cellInt(g, "width_mm"), h = cellInt(g, "height_mm");
          // 显式零直径圆与缺少该层定义语义不同。
          if (type === 2 && g.shape_class === "circle" && !w && !h && !cellInt(g,"diameter_mm")) direct.add(key);
          if (w > 0 && h > 0 && (rectangle || type === 4 || w === h)) {
            antipads.set(key, { x: cellInt(g, "offset_x_mm"), y: cellInt(g, "offset_y_mm"), w, h });
          }
        }
        continue;
      }
      thermalSlots.add(key);
      const type = cellInt(g,"geometry_type");
      const rectRelief = type === 1 && g.shape_class === "rect";
      const relief = /^allegro_relief_\d+$/.test(g.figure_name ?? "") && (type === 2 || type === 4 || rectRelief);
      if (relief && rectRelief) resolvedRects.add(key);
      if (relief || (!explicitViaSlots && !resolvedOnly && type === 4 &&
          (g.figure_name === "allegro_fig_11" || g.figure_name === "allegro_fig_12"))) {
        const w = cellInt(g, "width_mm"), h = cellInt(g, "height_mm");
        if (w > 0 && h > 0)
          reliefs.set(key, { x:cellInt(g,"offset_x_mm"), y:cellInt(g,"offset_y_mm"), w, h });
      }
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
        x: cellInt(g, "offset_x_mm"), y: cellInt(g, "offset_y_mm"), rotation: Number(g.rotation_deg) || 0, rings,
      });
    }
  }
  return (image: GerbvImage, stack: string, lid: number, x: number, y: number,
          angle: number, mirror: boolean, plane = false): boolean => {
    const key = stack + "/" + lid;
    const symbol = byStack.get(key);
    if (plane && direct.has(key) && !thermalSlots.has(key)) return true;
    if (plane && symbol) angle += symbol.rotation;
    // 仅有源避让槽时，沿用该槽的局部尺寸和偏移，不将长轴当圆径。
    const clear = !plane && reliefs.has(key);
    const anti = clear ? reliefs.get(key) : !thermalSlots.has(key) &&
      (plane || !rectangles.has(key) || resolvedRects.has(key)) ? antipads.get(key) : undefined;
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
      // 方孔的两个尺寸可相等，仍须按矩形曝光。局部槽轴和引脚角仅在此合成一次。
      const dx = (Math.max(w-h,0)*c - Math.max(h-w,0)*s)/2;
      const dy = (Math.max(w-h,0)*s + Math.max(h-w,0)*c)/2;
      if (!plane && resolvedRects.has(key)) {
        if (angle % 90 === 0 && image.addFlashRect) {
          const swap = angle % 180 !== 0;
          image.addFlashRect(x0, y0, swap ? h : w, swap ? w : h, clear);
        } else if (image.addFlashRotRect) {
          image.addFlashRotRect(x0, y0, w, h, angle, clear);
        } else return false;
      } else if (plane && rectangles.has(key)) {
        if (angle % 90 === 0 && image.addFlashRect) {
          const swap = angle % 180 !== 0;
          image.addFlashRect(x0, y0, swap ? h : w, swap ? w : h);
        } else if (image.addFlashRotRect) {
          image.addFlashRotRect(x0, y0, w, h, angle);
        } else return false;
      } else if (w === h) image.addFlashCircle(x0, y0, w, clear);
      else if (angle % 90 === 0 && image.addFlashObround) {
        const swap = angle % 180 !== 0;
        image.addFlashObround(x0, y0, swap ? h : w, swap ? w : h, clear);
      } else if (plane && image.addFlashHorizOval) {
        // 负片旋转长圆以一次 OVALD 闪光曝光。两端圆心是相对孔心的偏移。
        image.addFlashHorizOval(x0, y0, Math.min(w,h), -dx, -dy, dx, dy, {altiumOval:true});
      } else {
        // 任意方向长圆等于两个圆心间的圆头描边。
        image.addLine(x0-dx,y0-dy,x0+dx,y0+dy,Math.min(w,h),clear);
      }
      return true;
    }
    if (!symbol) return false;
    if (plane && !mirror) {
      // 只对逐段恒等的四瓣轮廓使用 Gerber primitive 7。编辑过的几何走通用区域路径。
      const oval = exactSlotRelief(symbol.rings);
      const slotImage = image as GerbvImage & { addFlashThermalOval?: (...args: [...number[], boolean]) => void };
      if (oval && slotImage.addFlashThermalOval) {
        const [ox,oy] = place(0,0);
        slotImage.addFlashThermalOval(ox/1e6, oy/1e6, oval.short, oval.long,
          oval.air, oval.width, angle + oval.rotation, false);
        return true;
      }
      const macro = exactRelief(symbol.rings);
      const native = image as GerbvImage & { addFlashThermal?: (...args: [...number[], boolean]) => void };
      if (macro && native.addFlashThermal) {
        const [ox, oy] = place(0, 0);
        native.addFlashThermal(ox/1e6, oy/1e6, macro.outer, macro.inner, macro.gap, angle, false);
        return true;
      }
    }
    // 导入已选定本层热槽。一个正式几何对应一次闪光，各外环独立闭合。
    // 与普通自定义盘共用局部弦化，保留工程表中的原生线弧及原始环序。
    if (!plane && (image.addFlashMultiPoly || (explicitViaSlots && image.addFlashFreePoly))) {
      const [ox, oy] = place(0, 0);
      const rings = symbol.rings.map(ring => {
        const pts = padContourPoints(ring.map((e, seq) => ({
          ...e, seq, cx: e.cx ?? 0, cy: e.cy ?? 0, rad: e.rad ?? 0, cw: !!e.cw,
        })));
        return pts.map(p => ({ x: (mirror ? -p.x : p.x)/1e6, y: p.y/1e6 }));
      });
      if (image.addFlashMultiPoly) {
        image.addFlashMultiPoly(ox/1e6, oy/1e6, rings, angle, false);
      } else {
        // 旧后端仍按原过孔路径逐环输出，禁止拼接不相邻的顶点。
        for (const pts of rings) image.addFlashFreePoly!(ox/1e6, oy/1e6, pts, angle, false);
      }
      return true;
    }
    if (!image.appendRegionLpc) return false;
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

/** 由圆弧半径和直边反算宏参数，再校验每个局部端点、弧心和方向，禁止容差拟合。 */
function exactRelief(rings: SegInput[][]) {
  if (rings.length !== 4 || rings.some(r => r.length !== 4)) return;
  const first = rings[0]!;
  const ro = first[0]!.rad!, ri = first[2]!.rad!, w = first[0]!.y1;
  if (!(ro > ri && w > 0 && ri > 0 && 2*w*w < ri*ri)) return;
  const x = (radius: number) => Math.round(Math.sqrt(radius * radius - w * w));
  let pts: [number, number][] = [[x(ro),w],[w,x(ro)],[w,x(ri)],[x(ri),w]];
  for (const ring of rings) {
    for (const [i, edge] of ring.entries()) {
      const a = pts[i]!, b = pts[(i + 1) % 4]!;
      if (edge.x1 !== a[0] || edge.y1 !== a[1] || edge.x2 !== b[0] || edge.y2 !== b[1]) return;
      if (edge.st !== (i % 2 ? 1 : 2)) return;
      if (edge.st === 2 && (edge.cx || edge.cy || edge.radY || edge.rad !== (i ? ri : ro) ||
          !!edge.cw !== (i === 2))) return;
    }
    pts = pts.map(([x,y]) => [-y,x]);
  }
  return { outer: 2*ro/1e6, inner: 2*ri/1e6, gap: 2*w/1e6 };
}

/** 只有四个闭环的全部 24 段与长圆热焊盘完全一致时才可使用一个宏。 */
function exactSlotRelief(rings: SegInput[][]) {
  if (rings.length !== 4 || rings.some((r,i) => r.length !== (i % 2 ? 8 : 4))) return;
  const first = rings[0]![0]!, ro = first.rad!, ri = rings[0]![2]!.rad!;
  const cx = first.cx ?? 0, cy = first.cy ?? 0;
  if (!(ro > ri && ri > 0) || (cx > 0 ? cy !== 0 : cx !== 0 || cy <= 0)) return;
  const span = 2 * (cx - cy);
  // 两个端点分量投影的误差至多 1/√2 DBU，加上半辐宽量化的 0.5 DBU，
  // 仍小于半个 AU（1.27 DBU）。保留旧工程 5 DBU 半辐宽的独立校验。
  const projection = cx ? first.x1 - cx + first.y1 : first.y1 - cy - first.x1;
  const projected = projection / Math.SQRT2;
  const au = Math.round(projected * 50 / 127);
  // 投影只给候选参数。全部坐标和方向必须逐项恒等，不采用误差阈值。
  const matches = (half: number) => half > 0 && 2 * half * half < ri * ri &&
    slotReliefRings(span, ro, ri, half).every((r,q) => r.every((e,i) => {
      const s = rings[q]![i]!;
      return s.st === e.st && s.x1 === e.x1 && s.x2 === e.x2 && s.y1 === e.y1 && s.y2 === e.y2 &&
        (s.cx ?? 0) === e.cx && (s.cy ?? 0) === e.cy && (s.rad ?? 0) === e.rad && !s.radY && !!s.cw === e.cw;
    }));
  const half = [Math.round(au * 127 / 50), 5 * Math.round(projected / 5)].find(matches);
  if (!half) return;
  return { short: 2*ro/1e6, long: (2*ro + Math.abs(span))/1e6, air: (ro-ri)/1e6,
    width: 2*half/1e6, rotation: cy ? 90 : 0 };
}
