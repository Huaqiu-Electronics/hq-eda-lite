/** Native16 负片明确指定 Board Outline 时，按实际描边范围构造制片矩形。 */
import { i32, u32 } from "./buf.js";
import { emptyPt, type AllegroBoard, type AllegroPt } from "./types.js";

// 板级暗底只有一个。缺少逐片声明或混用不同来源时不能共用一个矩形。
export function usesBoardOutline(text: string): boolean {
  const films = text.split(/PROCESSING FILM\s*</i).slice(1);
  const negative = films.filter((film) => /Plot negative\s+YES\b/i.test(film));
  const warning = /No Photoplot Outline was found,\s*negative shape outline will be determined by Board Outline\b/i;
  return negative.length > 0 && negative.every((film) => warning.test(film));
}

type Index = Map<number, number>;

// 同一父对象下键冲突时保留无效标记，不能按文件顺序取第一条。
function put(index: Index, key: number, at: number): void {
  index.set(key, index.has(key) ? -1 : at);
}

export function boardFilm16(
  data: Buffer, start: number,
  board: Pick<AllegroBoard, "units" | "photoplotOutline" | "plotNegByLayer" | "comps" | "fpDefKeys">,
): AllegroPt[] | undefined {
  if (board.photoplotOutline?.length || !board.plotNegByLayer.some(Boolean) || data.length < 100) return;
  const root = u32(data, 0x5c);
  if (!root) return;
  const heads: Index = new Map([[root, u32(data, 0x60)]]);
  const members = new Map<number, Index>([[root, new Map()]]);
  for (const comp of board.comps) members.set(comp.key, new Map());
  const outlines = new Map<number, Index>();
  const owners = new Set<number>();
  // 放置后的 LINE 已在板坐标系中。定义侧 FDEF 不能参与投影。
  for (let i = start; i + 16 <= data.length; i += 4) {
    const h = u32(data, i);
    if (h === 0xfd070028 || h === 0xfd070024) return;
    const kind = h & 255;
    const key = u32(data, i + 4);
    if (kind === 0x2d && ((h >>> 8) & 255) <= 2 && members.has(key) && i + 40 <= data.length) {
      put(heads, key, u32(data, i + 36));
    }
    const owner = u32(data, i + 12);
    const group = members.get(owner);
    if (kind === 0x14 && group) put(group, key, i);
    if ((h >>> 16) !== 0xfd01 && (h >>> 16) !== 0xea01) continue;
    if (board.fpDefKeys.has(owner)) continue;
    if (kind === 0x28 || kind === 0x24 || kind === 0x0e) return;
    if (kind !== 0x14) continue;
    if (!group || !key || outlines.has(key) || (h & 0xff00) || i + 24 > data.length) return;
    outlines.set(key, new Map());
    owners.add(owner);
  }
  if (!outlines.size) return;
  // 先核对板级/实例 LINE 表，拒绝脱链的同类记录。
  const lines: Index = new Map();
  for (const owner of owners) {
    const group = members.get(owner)!;
    let key = heads.get(owner);
    const seen = new Set<number>();
    while (key !== owner) {
      if (!key || seen.has(key)) return;
      seen.add(key);
      const i = group.get(key);
      if (i === undefined || i < 0) return;
      if (outlines.has(key)) lines.set(key, i);
      key = u32(data, i + 8);
    }
  }
  if (lines.size !== outlines.size) return;
  // 只索引所需的直线段，圆弧或缺段不能用端点范围代替。
  for (let i = start; i + 40 <= data.length; i += 4) {
    const h = u32(data, i);
    if (h < 0x15 || h > 0x17) continue;
    const group = outlines.get(u32(data, i + 12));
    if (group) put(group, u32(data, i + 4), i);
  }
  let left = Infinity, bottom = Infinity, right = -Infinity, top = -Infinity;
  const zero: number[][] = [];
  for (const [line, i] of lines) {
    let key = u32(data, i + 20);
    const group = outlines.get(line)!;
    if (key === line) return;
    let endX: number | undefined, endY: number | undefined;
    while (key !== line) {
      const at = group.get(key);
      if (!key || at === undefined || at < 0) return;
      group.delete(key);
      const width = i32(data, at + 20);
      const x = i32(data, at + 24), y = i32(data, at + 28);
      if (endX !== undefined && (x !== endX || y !== endY)) return;
      endX = i32(data, at + 32);
      endY = i32(data, at + 36);
      if (width < 0 || (x === endX && y === endY)) return;
      // 二倍原始单位保留奇数线宽的半格。零宽线不指定光圈。
      if (!width) zero.push([x, y], [endX, endY]);
      else {
        left = Math.min(left, 2 * Math.min(x, endX) - width);
        bottom = Math.min(bottom, 2 * Math.min(y, endY) - width);
        right = Math.max(right, 2 * Math.max(x, endX) + width);
        top = Math.max(top, 2 * Math.max(y, endY) + width);
      }
      key = u32(data, at + 8);
    }
    if (group.size) return;
  }
  if (!Number.isFinite(left)) return;
  for (const [x, y] of zero) {
    if (2 * x < left || 2 * x > right || 2 * y < bottom || 2 * y > top) return;
  }
  const point = (x: number, y: number) => ({
    ...emptyPt(), xMm: board.units.rawToMm(x) / 2, yMm: board.units.rawToMm(y) / 2,
  });
  return [point(left, bottom), point(right, bottom), point(right, top), point(left, top), point(left, bottom)];
}
