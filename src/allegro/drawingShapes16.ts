import { i32, u32 } from "./buf.js";
import { readRing16 } from "./ring16.js";
import { rectangle } from "./filmShapes16.js";
import { emptyPt, type AllegroBoard, type AllegroGfx } from "./types.js";

/** Native16 has separate unfilled and filled drawing lists.
 * SHAPE flags at +40 are independent of the width of the first segment. */
export function drawingShapes16(data: Buffer, start: number, board: Pick<AllegroBoard, "units">,
                                placed: ReadonlySet<number>, films: ReadonlyMap<number, import("./silkFilm16.js").OutlineFilm16>): AllegroGfx[] {
  const result: AllegroGfx[] = [];
  if (!films.size || start < 0 || data.length < 0x7c) return result;
  const voids = new Map<number, number>();
  const figures = new Map<number,Map<number,number>>();
  const edges = new Map<number,number>(), instances = new Map<number,number>();
  function put(map: Map<number,number>, at: number) {
    const key = u32(data,at+4);
    if (key) map.set(key,map.has(key) ? -1 : at);
  }
  for (let i = start; i + 16 <= data.length; i += 4) {
    const tag = u32(data,i), type = tag & 65535;
    if (type === 0x2d && placed.has(u32(data,i+4)) && i+56 <= data.length) put(instances,i);
    if (type === 0x34 && i+24 <= data.length) put(voids,i);
    // 0x0228 participates in the same list, but has a distinct payload.
    if (type === 0x28 || type === 0x24 || type === 0x0e || type === 0x228) {
      const parent = u32(data,i+12);
      if (placed.has(parent) || parent === u32(data,0x54) || parent === u32(data,0x74)) {
        if (!figures.has(parent)) figures.set(parent,new Map());
        put(figures.get(parent)!,i);
      }
    }
    if (tag === 1 || tag === 0x40000001 || (tag >= 21 && tag <= 23)) put(edges,i);
  }
  function list(owner: number, key: number, pkg: boolean, filled: boolean) {
    const seen = new Set<number>(), batch: AllegroGfx[] = [];
    if (!owner || !key) return;
    while (key !== owner) {
      const at = figures.get(owner)?.get(key) ?? -1;
      if (at < 0 || seen.has(key) || u32(data,at+12) !== owner) return;
      seen.add(key);
      const tag = u32(data,at), layer = tag >>> 16, type = tag & 65535;
      const id = key;
      key = u32(data,at+8);
      const film = films.get(layer), cls = layer & 255;
      if (!film || (cls !== 1 && cls !== 15 && (!pkg || (cls !== 9 && cls !== 13)))) continue;
      const { use, onBottom } = film;
      if (at + (type === 0x24 ? 52 : 44) > data.length) return;
      const widthMm = filled ? 0 : film.widthMm;
      const gfx: AllegroGfx = { layerIndex: 0, use, onBottom, widthMm, closed: true,
        filled, pts: [] };
      if (type === 0x0e && filled && use === "placement") {
        if (at + 60 > data.length) return;
        const mm = (off: number) => board.units.rawToMm(i32(data,at+off));
        const x = mm(28), y = mm(32), u = mm(36), v = mm(40);
        if (x === u || y === v) return;
        const rad = i32(data,at+56) * Math.PI / 180000;
        const c = Math.cos(rad), s = Math.sin(rad);
        const pt = (a: number, b: number) => ({ ...emptyPt(),
          xMm: x + (a-x)*c - (b-y)*s, yMm: y + (a-x)*s + (b-y)*c });
        gfx.pts = [pt(x,v),pt(u,v),pt(u,y),pt(x,y)];
        gfx.holes = [];
      } else if (type === 0x24 && !filled) {
        const rect = rectangle(data,at,board.units);
        if (!rect) return;
        // The stored diagonal is in the unrotated frame. Rotate around the first corner.
        const rad = i32(data,at+48) * Math.PI / 180000;
        const a = rect[0]!, c = Math.cos(rad), s = Math.sin(rad);
        gfx.pts = rect.slice(1).map(p => {
          const x = p.xMm - a.xMm, y = p.yMm - a.yMm;
          return { ...p, xMm: a.xMm + x*c - y*s, yMm: a.yMm + x*s + y*c };
        });
      } else if ((type === 0x28 || (use === "placement" && type === 0x228)) && u32(data,at+40) === Number(filled)) {
        const first = u32(data,at+32);
        const ring = readRing16(data,board.units,edges,id,first);
        if (!ring) return;
        // +28 is the VOID list, distinct from the outer segment key at +32.
        gfx.holes = [];
        const visited = new Set<number>();
        for (let k = u32(data,at+28); k && k !== id;) {
          const hole = voids.get(k) ?? -1;
          if (hole < 0 || visited.has(k) || u32(data,hole+12) !== id || (u32(data,hole) >>> 16) !== layer) return;
          visited.add(k);
          const inner = readRing16(data,board.units,edges,k,u32(data,hole+20));
          if (!inner) return;
          const firstHole = edges.get(u32(data,hole+20))!;
          gfx.holes.push(u32(data,firstHole+8) === k && inner[1]!.isArc ? inner.slice(-1) : inner.slice(1));
          k = u32(data,hole+8);
          if (!k) return;
        }
        // G36 uses the source start point for a full turn. A standalone
        // stroked circle instead uses the centre and the native radius.
        const edge = edges.get(first)!;
        if (filled && (use === "silk" || use === "placement") && u32(data,edge+8) === id && ring[1]!.isArc) {
          gfx.pts = ring.slice(-1);
        } else if (!gfx.holes.length && u32(data,edge+8) === id && ring[1]!.isArc) {
          const p = ring[1]!;
          gfx.pts = [{ ...emptyPt(), xMm: p.cxMm, yMm: p.cyMm }];
          gfx.radiusMm = p.radiusMm;
        } else gfx.pts = ring.slice(1);
      } else continue;
      if (filled || widthMm > 0) batch.push(gfx);
    }
    for (const item of batch) result.push(item);
  }
  list(u32(data,0x74),u32(data,0x78),false,false);
  list(u32(data,0x54),u32(data,0x58),false,true);
  for (const [id,at] of instances) {
    if (at < 0) continue;
    list(id,u32(data,at+48),true,false);
    list(id,u32(data,at+52),true,true);
  }
  return result;
}
