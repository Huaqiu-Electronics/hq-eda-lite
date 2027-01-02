import { u32, i32 } from "./buf.js";
import { isNative16Family } from "./layout25.js";
import { readBoundaryRing } from "./ring16.js";
import { kSubOutline, kSubDesignOut } from "./scanLimits.js";
import { emptyPt, type AllegroPoly, type AllegroPt, type AllegroText } from "./types.js";
import type { AllegroUnits } from "./units.js";

/** RECT、FRECT 和 SHAPE 共享头部链。父键和末项 next 都必须回到同一哨兵。 */
function outlines(data: Buffer, start: number, plot: boolean): number[] {
  const owner = u32(data, 0x74);
  let key = u32(data, 0x78);
  if (!owner || !key) return [];
  const objects = new Map<number, number>();
  for (let i = start; i + 36 <= data.length; i += 4) {
    if (u32(data, i + 12) !== owner) continue;
    const type = data[i];
    if (type !== 0x0e && type !== 0x24 && type !== 0x28) continue;
    const id = u32(data, i + 4);
    if (id) objects.set(id, objects.has(id) ? -1 : i);
  }
  const result: number[] = [], seen = new Set<number>();
  while (key !== owner) {
    const at = objects.get(key) ?? -1;
    if (at < 0 || seen.has(key)) return [];
    seen.add(key);
    // 板级链中其它类和填充矩形只用于验证 next，不作为轮廓描边。
    const sub = data[at + 3];
    const selected = plot ? data[at + 2] === 7 && sub === 0xfd
      : data[at + 2] === 1 && (sub === kSubOutline || sub === kSubDesignOut);
    if (selected && data[at + 1] === 0 && (data[at] === 0x28 || data[at] === 0x24)) result.push(at);
    key = u32(data, at + 8);
  }
  return result;
}

/** 以原生对角点展开 RECT。此处只接受已验证的零宽描边布局。 */
export function rectangle(data: Buffer, at: number, units: AllegroUnits, drawing = false) {
  // 仅绘图链中的 RECT 允许状态 0x20，铜片和板框解析规则保持不变。
  if (u32(data, at + 16) & ~(drawing ? 0x20 : 0)) return;
  const mm = (offset: number) => units.rawToMm(i32(data, at + offset));
  const x = mm(20), y = mm(24), u = mm(28), v = mm(32);
  if (x === u || y === v) return;
  const point = (xMm: number, yMm: number) => ({ ...emptyPt(), xMm, yMm });
  return [point(x,y), point(x,v), point(u,v), point(u,y), point(x,y)];
}

/** 独立保留每个板级胶片轮廓。机械板框选取、负片暗底及 ACTUAL 材料均不在此生成。 */
export function readFilmShapes16(data: Buffer, start: number, units: AllegroUnits): AllegroPoly[] {
  return readShapes(data,start,units,false);
}

/** 出片框只读板级链中的唯一 PHOTOPLOT_OUTLINE，不能用机械板框代替。 */
function readShapes(data: Buffer, start: number, units: AllegroUnits, plot: boolean): AllegroPoly[] {
  if (start < 0 || data.length < 0x7c) return [];
  const modern = !plot && (u32(data,0) >>> 8) === 0x1404;
  if (!modern && !isNative16Family(u32(data,0))) return [];
  // 17.2 的 OUTLINE 开线只与同层的板级空心 SHAPE 合并，不引入 DESIGN_OUTLINE。
  const shapes = outlines(data,start,plot).filter(at => !modern ||
    (at+44 <= data.length && u32(data,at) === 0xfd010028 && !u32(data,at+20)));
  const shift = modern ? 4 : 0;
  if (plot && shapes.length !== 1) return [];
  const parents = new Set(shapes.filter(at => data[at] === 0x28).map(at => u32(data, at + 4)));
  const edges = new Map<number, number>();
  for (let i = start; parents.size && i + 40 + shift <= data.length; i += 4) {
    const h = u32(data, i);
    if (h !== 1 && h !== 0x40000001 && (h < 21 || h > 23)) continue;
    if (!parents.has(u32(data, i + 12))) continue;
    // 同键或有显式非零宽度的段不能按此零宽布局发布。
    const key = u32(data, i + 4);
    if (key) edges.set(key, edges.has(key) || u32(data, i + 20 + shift) ? -1 : i);
  }
  const result: AllegroPoly[] = [];
  for (const at of shapes) {
    const pts = data[at] === 0x24 ? rectangle(data, at, units)
      : readBoundaryRing(data,units,edges,u32(data,at+4),u32(data,at+32+2*shift),"outline",shift,false);
    if (!pts) return [];
    // 含圆角的图框也须达到记录的四个极值。弧顶越过端点时不猜测可见范围。
    if (plot && data[at] === 0x28) {
      if (at + 68 > data.length) return [];
      const b = extents(pts);
      if ([b.left,b.bottom,b.right,b.top].some((v,i) => v !== units.rawToMm(i32(data,at+52+i*4)))) return [];
    }
    result.push({ layerIndex: data[at + 3]!, netName: "", holes: [], pts, lineWidthMm: 0 });
  }
  return result;
}

/** 板级符号的定义指定放置实例，实例指回定义，RECT 的 parent 和 next 均回到实例。
 * 只画实例的对角点。铜层暗底和器件内的局部矩形不参与独立板框制片。
 */
export function placedBoardRects16(data: Buffer, units: AllegroUnits) {
  const defs = new Map<number, number>(), placed = new Map<number, number>(), rects = new Map<number, number>();
  if (data.length < 40 || !isNative16Family(u32(data, 0))) return [];
  for (let i = 0; i + 40 <= data.length; i += 4) {
    const h = u32(data, i);
    if (h !== 0x2002b && h !== 0x2d && h !== 0xfd010024) continue;
    const key = u32(data, i + 4);
    if (!key) continue;
    if (h === 0xfd010024) {
      const owner = u32(data, i + 12);
      if (owner && u32(data, i + 8) === owner && !u32(data, i + 16))
        rects.set(owner, rects.has(owner) ? -1 : i);
      continue;
    }
    const index = h === 0x2d ? placed : defs;
    index.set(key, index.has(key) ? -1 : i);
  }
  const result = [];
  for (const [key, def] of defs) {
    if (def < 0) continue;
    const id = u32(data, def + 36);
    const inst = placed.get(id) ?? -1, at = rects.get(id) ?? -1;
    if (inst < 0 || at < 0 || u32(data, inst + 8) !== key) continue;
    const pts = rectangle(data, at, units);
    if (pts) result.push(pts.slice(0, -1)); // 闭合边由 graphic_path 表达。
  }
  return result;
}

/** 出片时仅剔除完全位于范围外的图签图元，不截断边缘文字或改变线弧。 */
export type PlotBox16 = {left:number; bottom:number; right:number; top:number};

function extents(pts: readonly AllegroPt[]): PlotBox16 {
  const box = {left:Infinity,bottom:Infinity,right:-Infinity,top:-Infinity};
  for (const p of pts) {
    box.left = Math.min(box.left,p.xMm);
    box.bottom = Math.min(box.bottom,p.yMm);
    box.right = Math.max(box.right,p.xMm);
    box.top = Math.max(box.top,p.yMm);
  }
  return box;
}

export function drawingPlot16(data:Buffer, start:number, units:AllegroUnits): PlotBox16 | undefined {
  if (data.length < 4 || (u32(data,0) >>> 16) !== 0x13) return;
  const shape = readShapes(data,start,units,true)[0];
  if (!shape) return;
  const b = extents(shape.pts);
  return b.left < b.right && b.bottom < b.top ? b : undefined;
}

// 判定单位为毫米。包含笔宽的外包框触边时也保留原始图元。
function overlaps(b:PlotBox16, x:number, y:number, dx:number, dy:number, w:number) {
  return x+dx+w >= b.left && x-dx-w <= b.right && y+dy+w >= b.bottom && y-dy-w <= b.top;
}

export function plotLine16(box:PlotBox16, a:AllegroPt, b:AllegroPt, width:number) {
  // 弧形使用保守的整圆包围盒，端点在同一侧不等于整条弧在框外。
  if (b.isArc) return overlaps(box,b.cxMm,b.cyMm,b.radiusMm,b.radiusMm,width/2);
  return overlaps(box,(a.xMm+b.xMm)/2,(a.yMm+b.yMm)/2,
    Math.abs(a.xMm-b.xMm)/2,Math.abs(a.yMm-b.yMm)/2,width/2);
}

export function plotText16(box:PlotBox16, t:AllegroText) {
  const angle = t.angleDeg*Math.PI/180, c = Math.cos(angle), s = Math.sin(angle);
  const w = (t.advanceMm ?? t.charWidthMm ?? t.heightMm)*t.text.length/2, h = t.heightMm/2;
  const u = (t.align === "center" ? 0 : t.align === "right" ? -w : w)*(t.mirror ? -1 : 1);
  // 按整串的基线、镜像、对齐和旋转定位。重叠图签不能只按文字锚点裁剪。
  return overlaps(box,t.xMm+c*u-s*h,t.yMm+s*u+c*h,
    Math.abs(c)*w+Math.abs(s)*h,Math.abs(s)*w+Math.abs(c)*h,(t.strokeMm ?? 0)/2);
}
