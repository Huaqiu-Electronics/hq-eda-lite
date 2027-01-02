import { plotLine16 } from "./filmShapes16.js";
import { isLayout25, isNative16Family, listShift } from "./layout25.js";
import type { OutlineFilm16 } from "./silkFilm16.js";
import { i32, readArcTriple, u32 } from "./buf.js";
import { emptyPt, type AllegroBoard, type AllegroGfx } from "./types.js";

/** Native16 board and placed PACKAGE silk. Definitions share layer codes but have no placed LINE chain. */
export function silkLines16(data: Buffer, board: Pick<AllegroBoard, "units"> & Partial<Pick<AllegroBoard, "filmOutlineByLayer">>, start: number,
                            owners: ReadonlySet<number>,
                            widths: ReadonlyMap<string, number>,
                            outlineFilms: readonly OutlineFilm16[] = [],
                            films: ReadonlyMap<number, OutlineFilm16> = new Map(),
                            view?: OutlineFilm16, compKeys?: ReadonlyMap<number,number>): AllegroGfx[] {
  if (start < 0 || data.length < 0x64) return [];
  // 17.2 inserts two words before instance lists and one before LINE/edge payloads.
  const header = listShift(u32(data,0));
  const v17 = (u32(data,0) >>> 16) === 0x14 || isLayout25(u32(data,0));
  if (v17 ? !view : !isNative16Family(u32(data,0))) return [];
  const shift = v17 ? 4 : 0;
  if (data.length < header + 0x64) return [];
  const root = u32(data, header + 0x5c);
  const heads = new Map<number, number>();
  const lines = new Map<number, number>(), edges = new Map<number, number>();
  // 同一段键可能出现在其他载荷中。仅冲突键按 LINE 回指分桶，同父重键仍拒绝。
  const lineOwners = new Map<number,Map<number,number>>();
  const byOwner = new Map<number,Map<number,number>>();
  const put = (map: Map<number, number>, key: number, at: number) => {
    if (key) map.set(key, map.has(key) ? -1 : at);
  };
  // A segment next key can look like a LINE tag followed by that LINE’s key.
  // Resolve collisions separately for each record type and exact parent at +12.
  const putOwned = (index: Map<number, number>, owners: Map<number, Map<number, number>>, id: number, at: number) => {
    if (!id) return;
    const previous = index.get(id);
    if (previous === undefined) {
      index.set(id, at);
      return;
    }
    if (previous >= 0) {
      owners.set(id, new Map([[u32(data, previous + 12), previous]]));
      index.set(id, -1);
    }
    put(owners.get(id)!, u32(data, at + 12), at);
  };
  if (root) heads.set(root, u32(data, header + 0x60));
  for (let i = start; i + 24 + shift <= data.length; i += 4) {
    const h = u32(data, i), id = u32(data, i + 4);
    if ((h & 0xffff) === 0x2d && owners.has(id) && (!compKeys?.has(id) || compKeys.get(id) === u32(data,i+12)) &&
        i + 40 + shift*2 <= data.length) put(heads, id, u32(data, i + 36 + shift*2));
    if ((h & 0xffff) === 0x14) putOwned(lines, lineOwners, id, i);
    if ((h >= 0x15 && h <= 0x17) || h === 1 || h === 0x40000001) putOwned(edges, byOwner, id, i);
  }
  const mm = (v: number) => board.units.rawToMm(v);
  const point = (at: number) => ({ ...emptyPt(), xMm: mm(i32(data, at)), yMm: mm(i32(data, at+4)) });
  // Each segment owns its width. Preserve ARC parameters on its endpoint, including full turns.
  function path(at: number, onBottom: boolean, pkg: boolean, film?: OutlineFilm16): AllegroGfx[] {
    // Every edge must point back to this LINE. Buffer the complete path
    // so a broken tail cannot leave open artwork in the output.
    const id = u32(data, at + 4), seen = new Set<number>(), result: AllegroGfx[] = [];
    let key = u32(data, at + 20 + shift);
    while (key !== id) {
      const i = byOwner.get(key)?.get(id) ?? edges.get(key) ?? -1;
      if (i < 0 || i + 40 + shift > data.length || seen.has(key) || u32(data, i + 12) !== id) return [];
      seen.add(key);
      const raw = i32(data, i + 20 + shift);
      if (raw < 0) return [];
      const widthMm = raw ? mm(raw) : film?.widthMm ?? (widths.get(onBottom ? "SILK_BOTTOM" : "SILK_TOP") ?? 0) * board.units.unitToMm();
      const a = point(i + 24 + shift), b = point(i + 32 + shift);
      const h = u32(data, i);
      if ((h & 255) === 1) {
        const arc = readArcTriple(data, i + 40 + shift);
        if (!arc) return [];
        b.isArc = true;
        b.cxMm = mm(arc.x);
        b.cyMm = mm(arc.y);
        b.radiusMm = mm(arc.r);
        b.clockwise = h === 0x40000001;
      }
      // 过滤图签的框外线段，但仍将整条父链走完，不能绕过断链校验。
      const outside = film?.plot && data[at+2] === 4 && !plotLine16(film.plot,a,b,widthMm);
      if (widthMm > 0 && !outside) result.push({ layerIndex: film?.copperLayer ?? 0, use: film?.use ?? "silk", onBottom, widthMm,
        closed: false, filled: false, placedLine: true, pts: [a, b], placeWith: film?.use === "assembly" ? "film" : pkg ? "side+all" : undefined });
      key = u32(data, i + 8);
    }
    if (result.length && result.length === seen.size && result.every((g, j) => {
      if (!j) return true;
      const prev = result[(j + result.length - 1) % result.length]!.pts[1]!;
      return g.widthMm === result[0]!.widthMm &&
        prev.xMm === g.pts[0]!.xMm && prev.yMm === g.pts[0]!.yMm;
    })) {
      const first = result[0]!, end = first.pts[1]!;
      const tail = result.at(-1)!.pts[1]!;
      const closed = first.pts[0]!.xMm === tail.xMm && first.pts[0]!.yMm === tail.yMm;
      if (closed && result.length === 1 && end.isArc) {
        // 同端点圆弧保留起笔位置和方向。只保存圆心与半径会丢失这两项。
        if (film?.process || film?.use === "etch" || film?.use === "outline") return result;
        return [{ ...first, closed: true, radiusMm: end.radiusMm,
          pts: [{ ...emptyPt(), xMm: end.cxMm, yMm: end.cyMm }] }];
      }
      if (result.length >= (closed ? 3 : 2) && result.every(g => !g.pts[1]!.isArc)) {
        const pts = result.map(g => g.pts[0]!);
        if (!closed) pts.push(tail);
        return [{ ...first, closed, pts }];
      }
    }
    return result;
  }
  const out: AllegroGfx[] = [];
  for (const [owner, first] of heads) {
    const seen = new Set<number>(), pending: AllegroGfx[] = [];
    let key = first;
    while (key && key !== owner) {
      const at = lineOwners.get(key)?.get(owner) ?? lines.get(key) ?? -1;
      if (at < 0 || seen.has(key) || u32(data, at+12) !== owner) break;
      seen.add(key);
      const h = u32(data, at), pkg = owner !== root;
      // A placed symbol may own BOARD GEOMETRY. Only PACKAGE lines share placement layers.
      if (view) {
        if (view.boardLayers?.has(h >>> 16)) {
          for (const g of path(at,view.onBottom,false,view)) pending.push(g);
        }
      } else if (h === 0xf7090014 || h === 0xf6090014) {
        // 板级 LINE 也能使用 PACKAGE 丝印子类。仅同面制片选中时投影，不能赋予实例放置用途。
        if (pkg || films.has(h >>> 16)) {
          for (const g of path(at, h === 0xf6090014, pkg)) pending.push(g);
        }
      } else if (h === 0xf0010014 || h === 0xf1010014) {
        const bottom = h === 0xf0010014;
        if (!films.has(bottom ? 0xf609 : 0xf709) || films.has(h >>> 16)) {
          for (const g of path(at, bottom, false)) pending.push(g);
        }
      } else if (pkg && (h === 0xfd090014 || h === 0xfc090014)) {
        const film = films.get(h >>> 16);
        if (film) for (const g of path(at, film.onBottom, true, film)) pending.push(g);
      } else if (h === 0xee010014 || h === 0xed010014) {
        const film = films.get(h >>> 16);
        if (film) for (const g of path(at, film.onBottom, false, film)) pending.push(g);
        // A BOARD line may also be a member of an assembly film.
        // Its layer, face and default width then come from that film.
        for (const target of outlineFilms) {
          if (!target.boardLayers?.has(h >>> 16)) continue;
          for (const g of path(at, target.onBottom, false, target)) pending.push(g);
        }
      } else if (h === 0xfd010014) {
        for (const film of outlineFilms) {
          // SHAPE 按本层笔宽展开后，共享轮廓整层关闭。此时同片的板级 LINE 也必须展开。
          // 仍引用共享轮廓的层只补放置实例，避免同一源线曝光两次。
          if (film.use === "etch" && !pkg &&
              (film.copperLayer === undefined || board.filmOutlineByLayer?.[film.copperLayer] !== false)) continue;
          for (const g of path(at, film.onBottom, false, film)) pending.push(g);
        }
      }
      key = u32(data, at + 8);
    }
    // A broken parent list must not publish a partial prefix.
    if (key === owner) for (const g of pending) out.push(g);
  }
  return out;
}
