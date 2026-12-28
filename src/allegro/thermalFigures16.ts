import { u32 } from "./buf.js";
import { readBoundaryRing } from "./ring16.js";
import type { AllegroPt } from "./types.js";
import type { AllegroUnits } from "./units.js";

/** 一次建立 FDEF、定义铜形及其子段索引。热符号的每个外环独立闭合。 */
export function readThermalFigures(data: Buffer, units: AllegroUnits, start: number, shift: 0 | 4 = 0) {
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
      // 17.2 SHAPE 首段键在 +40，段载荷整体后移一字。
      if (at + 44 > data.length) return;
      const pts = readBoundaryRing(data, units, edges, key, u32(data, at + (shift ? 40 : 32)), "outline", shift, false);
      if (!pts) return;
      rings.push(pts);
      key = u32(data, at + 8);
    }
    if (!rings.length) return;
    cache.set(first, rings);
    return rings;
  };
}
