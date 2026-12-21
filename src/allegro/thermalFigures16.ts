import { i32, readArcTriple, u32 } from "./buf.js";
import { emptyPt, type AllegroPt } from "./types.js";
import type { AllegroUnits } from "./units.js";

/** 一次建立 FDEF、定义铜形及其子段索引。热符号的每个外环独立闭合。 */
export function readThermalFigures(data: Buffer, units: AllegroUnits, start: number) {
  const shapes = new Map<number, number>(), defs = new Map<number, number>();
  const edges = new Map<number, number>(), cache = new Map<number, AllegroPt[][]>();
  let indexed = false;
  function insert(map: Map<number, number>, at: number) {
    const key = u32(data, at + 4);
    if (key) map.set(key, map.has(key) ? -1 : at);
  }
  function index() {
    indexed = true;
    for (let i = start; i + 40 <= data.length; i += 4) {
      const h = u32(data, i);
      if (h === 0x60028 || h === 0x60228) insert(shapes, i);
      else if ((h & 65535) === 0x2b) insert(defs, i);
    }
    // 同一段键不得在定义的不同子环之间复用。
    for (let i = start; i + 40 <= data.length; i += 4) {
      const h = u32(data, i) & ~0x40000000;
      if ((h === 1 || h === 21 || h === 22 || h === 23) &&
          shapes.has(u32(data, i + 12))) insert(edges, i);
    }
  }
  function ring(parent: number, key: number) {
    const points: AllegroPt[] = [], seen = new Set<number>();
    while (key !== parent) {
      const at = edges.get(key) ?? -1;
      if (at < 0 || seen.has(key) || u32(data, at + 12) !== parent) return;
      seen.add(key);
      const xMm = units.rawToMm(i32(data, at + 24)), yMm = units.rawToMm(i32(data, at + 28));
      if (!points.length) points.push({ ...emptyPt(), xMm, yMm });
      if (points.at(-1)!.xMm !== xMm || points.at(-1)!.yMm !== yMm) return;
      const end = emptyPt();
      end.xMm = units.rawToMm(i32(data, at + 32));
      end.yMm = units.rawToMm(i32(data, at + 36));
      if (data[at] === 1) {
        const arc = readArcTriple(data, at + 40);
        if (!arc) return;
        // 源端点按整数 DBU 量化，圆心和半径保留浮点精度。
        for (const j of [24, 32]) {
          const r = Math.hypot(i32(data, at + j) - arc.x, i32(data, at + j + 4) - arc.y);
          if (Math.abs(r - arc.r) > 1) return;
        }
        end.isArc = true;
        end.cxMm = units.rawToMm(arc.x);
        end.cyMm = units.rawToMm(arc.y);
        end.radiusMm = units.rawToMm(arc.r);
        end.clockwise = !!(u32(data, at) & 0x40000000);
      }
      points.push(end);
      key = u32(data, at + 8);
    }
    // 单条同端点 ARC 表示整圆。四个有向四分之一弧保持同一圆心、半径及方向。
    if (points.length === 2 && points[1]!.isArc && points[0]!.xMm === points[1]!.xMm &&
        points[0]!.yMm === points[1]!.yMm) {
      const e = points.pop()!, sign = e.clockwise ? -1 : 1;
      let x = e.xMm - e.cxMm, y = e.yMm - e.cyMm;
      for (let i = 1; i < 4; i++) {
        [x, y] = [-sign * y, sign * x];
        points.push({ ...e, xMm: e.cxMm + x, yMm: e.cyMm + y });
      }
      points.push(e);
    }
    if (points.length < 4 || points[0]!.xMm !== points.at(-1)!.xMm ||
        points[0]!.yMm !== points.at(-1)!.yMm) return;
    return points;
  }
  return (first: number, name: number): AllegroPt[][] | undefined => {
    if (!first || !name) return;
    if (!indexed) index();
    const head = shapes.get(first) ?? -1;
    if (head < 0) return;
    const owner = u32(data, head + 12), def = defs.get(owner) ?? -1;
    // 即使共用几何缓存，每次也必须核对热槽和 FDEF 的字符串键。
    if (def < 0 || u32(data, def + 8) !== name) return;
    if (cache.has(first)) return cache.get(first);
    const rings: AllegroPt[][] = [], seen = new Set<number>();
    for (let key = first; key !== owner;) {
      const at = shapes.get(key) ?? -1;
      if (at < 0 || seen.has(key) || u32(data, at + 12) !== owner) return;
      seen.add(key);
      const pts = ring(key, u32(data, at + 32));
      if (!pts) return;
      rings.push(pts);
      key = u32(data, at + 8);
    }
    if (!rings.length) return;
    cache.set(first, rings);
    return rings;
  };
}
