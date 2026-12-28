import { i32, readArcTriple, u32 } from "./buf.js";
import type { AllegroBoard, AllegroPoly, AllegroSeg } from "./types.js";

/** Native16 ETCH SHAPE +40：已保存交叉填充笔画的铜形。 */
const kHatchFill = 0x102;

/**
 * 交叉填充铜形的外框、VOID 和 0x20 影线链都保存了带线宽的实际笔画。
 * 导入时按原链展开为铜线，不按间距重算影线。任一链不完整则保留原铜形。
 */
export function expandHatchStrokes16(data: Buffer, start: number,
                                     board: Pick<AllegroBoard, "units" | "pours" | "segs">): void {
  const shapes = new Map<number, number>();
  const wanted = new Set(board.pours.map((p) => p.sourceKey ?? 0));
  for (let i = start; i + 68 <= data.length; i += 4) {
    const tag = u32(data, i);
    if ((tag & 0xffff) !== 0x28 || ((tag >>> 16) & 0xff) !== 6 || u32(data, i + 40) !== kHatchFill) continue;
    const key = u32(data, i + 4);
    if (key && wanted.has(key)) shapes.set(key, shapes.has(key) ? -1 : i);
  }
  if (!shapes.size) return;
  const sets = new Map<number, number>(), voids = new Map<number, number>();
  const edges = new Map<number, Map<number, number>>();
  const put = (map: Map<number, number>, at: number) => {
    const key = u32(data, at + 4);
    if (key) map.set(key, map.has(key) ? -1 : at);
  };
  for (let i = start; i + 40 <= data.length; i += 4) {
    const tag = u32(data, i), type = tag & 0xffff;
    if (((tag >>> 16) & 0xff) === 6) {
      if (type === 0x20) put(sets, i);
      else if (type === 0x34) put(voids, i);
    }
    if (tag === 1 || tag === 0x40000001 || (tag >= 0x15 && tag <= 0x17)) {
      const parent = u32(data, i + 12);
      if (!parent) continue;
      let bucket = edges.get(parent);
      if (!bucket) edges.set(parent, bucket = new Map());
      put(bucket, i);
    }
  }
  const mm = (raw: number) => board.units.rawToMm(raw);
  function chain(owner: number, first: number, pour: AllegroPoly, closed: boolean, out: AllegroSeg[]) {
    const bucket = edges.get(owner);
    if (!bucket || !first) return false;
    const seen = new Set<number>();
    let begin: [number, number] | null = null, last: [number, number] | null = null;
    for (let k = first; k !== owner;) {
      const at = bucket.get(k) ?? -1;
      if (!k || at < 0 || seen.has(k)) return false;
      seen.add(k);
      const width = i32(data, at + 20);
      if (width <= 0) return false;
      const x1 = i32(data, at + 24), y1 = i32(data, at + 28), x2 = i32(data, at + 32), y2 = i32(data, at + 36);
      if (closed && last && (last[0] !== x1 || last[1] !== y1)) return false;
      begin ??= [x1, y1];
      last = [x2, y2];
      const seg: AllegroSeg = {
        x1Mm: mm(x1), y1Mm: mm(y1), x2Mm: mm(x2), y2Mm: mm(y2), widthMm: mm(width),
        layerIndex: pour.layerIndex, netName: pour.netName, isArc: false,
        cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false, sourceKey: k,
        sourcePathKey: closed ? owner : k,
      };
      const tag = u32(data, at);
      if ((tag & 0xff) === 1) {
        const arc = readArcTriple(data, at + 40);
        if (!arc) return false;
        if (Math.abs(Math.hypot(x1 - arc.x, y1 - arc.y) - arc.r) > 1 ||
            Math.abs(Math.hypot(x2 - arc.x, y2 - arc.y) - arc.r) > 1) return false;
        seg.isArc = true;
        seg.cxMm = mm(arc.x); seg.cyMm = mm(arc.y); seg.radiusMm = mm(arc.r);
        seg.clockwise = !!(tag & 0x40000000);
        if (x1 === x2 && y1 === y2) {
          // 同端点弧为整圆，拆成四段同向四分之一弧。
          const sign = seg.clockwise ? -1 : 1;
          let dx = x1 - arc.x, dy = y1 - arc.y, px = x1, py = y1;
          for (let q = 1; q <= 4; q++) {
            [dx, dy] = [-sign * dy, sign * dx];
            const qx = q === 4 ? x2 : arc.x + dx, qy = q === 4 ? y2 : arc.y + dy;
            out.push({ ...seg, x1Mm: mm(px), y1Mm: mm(py), x2Mm: mm(qx), y2Mm: mm(qy) });
            px = qx; py = qy;
          }
          k = u32(data, at + 8);
          continue;
        }
      }
      out.push(seg);
      k = u32(data, at + 8);
    }
    return !!begin && (!closed || (begin[0] === last![0] && begin[1] === last![1]));
  }
  function expand(at: number, pour: AllegroPoly) {
    const key = u32(data, at + 4), layer = u32(data, at) >>> 16;
    const out: AllegroSeg[] = [];
    if (!chain(key, u32(data, at + 32), pour, true, out)) return null;
    const seen = new Set<number>();
    for (let k = u32(data, at + 28); k && k !== key;) {
      const v = voids.get(k) ?? -1;
      if (v < 0 || seen.has(k) || u32(data, v + 12) !== key || u32(data, v) >>> 16 !== layer) return null;
      seen.add(k);
      if (!chain(k, u32(data, v + 20), pour, true, out)) return null;
      k = u32(data, v + 8);
      if (!k) return null;
    }
    let k = u32(data, at + 36);
    if (!k || k === key) return null;
    for (; k !== key;) {
      const s = sets.get(k) ?? -1;
      if (!k || s < 0 || seen.has(k) || u32(data, s) >>> 16 !== layer) return null;
      seen.add(k);
      if (!chain(k, u32(data, s + 12), pour, false, out)) return null;
      k = u32(data, s + 8);
    }
    return out;
  }
  board.pours = board.pours.filter((pour) => {
    const at = shapes.get(pour.sourceKey ?? 0) ?? -1;
    if (at < 0) return true;
    const strokes = expand(at, pour);
    if (!strokes) return true;
    for (const s of strokes) board.segs.push(s);
    return false;
  });
}
