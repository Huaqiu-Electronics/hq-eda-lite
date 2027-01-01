import { u32, i32 } from "./buf.js";
import { isNative16Family } from "./layout25.js";
import { readRing16 } from "./ring16.js";
import { kSubOutline, kSubDesignOut } from "./scanLimits.js";
import { emptyPt, type AllegroPoly } from "./types.js";
import type { AllegroUnits } from "./units.js";

/** RECT、FRECT 和 SHAPE 共享头部链。父键和末项 next 都必须回到同一哨兵。 */
function outlines(data: Buffer, start: number): number[] {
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
    if (data[at + 2] === 1 && data[at + 1] === 0 && (sub === kSubOutline || sub === kSubDesignOut)
        && (data[at] === 0x28 || data[at] === 0x24)) result.push(at);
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
  if (start < 0 || !isNative16Family(u32(data, 0))) return [];
  const shapes = outlines(data, start);
  const parents = new Set(shapes.filter(at => data[at] === 0x28).map(at => u32(data, at + 4)));
  const edges = new Map<number, number>();
  for (let i = start; parents.size && i + 40 <= data.length; i += 4) {
    const h = u32(data, i);
    if (h !== 1 && h !== 0x40000001 && (h < 21 || h > 23)) continue;
    if (!parents.has(u32(data, i + 12))) continue;
    // 同键或有显式非零宽度的段不能按此零宽布局发布。
    const key = u32(data, i + 4);
    if (key) edges.set(key, edges.has(key) || u32(data, i + 20) ? -1 : i);
  }
  const result: AllegroPoly[] = [];
  for (const at of shapes) {
    const pts = data[at] === 0x24 ? rectangle(data, at, units)
      : readRing16(data, units, edges, u32(data, at + 4), u32(data, at + 32));
    if (!pts) return [];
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
