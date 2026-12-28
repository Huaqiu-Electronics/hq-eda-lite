import { assembleRingsMm } from "../kicad/fillRings";
import { fractureIsland } from "../kicad/fractureRing";
import { padUnionMm, type Pt2 } from "../kicad/kicadClipperSync";
import { mmToStore } from "../kicad/layers";
import type { KicadPt } from "../kicad/types";

type GlyphIsland = { outer: Pt2[]; holes: Pt2[][] };

/** Gerber 世界坐标为毫米、Y 向上。KiCad 在板坐标系中对同一个带孔字形求并后切孔。 */
export function kicadGlyphRegions(islands: GlyphIsland[]): Pt2[][] {
  const board = (ring: Pt2[]) => ring.map(({ x, y }) => ({ x, y: -y }));
  const holes = new Map<Pt2[], Pt2[][]>();
  const outers = islands.map(island => {
    const outer = board(island.outer);
    holes.set(outer, island.holes.map(board));
    return outer;
  });
  // 非零绕数并集可能分裂成多个面。只在各自的直接外环内连接孔，避免跨字符清层。
  const rings = padUnionMm(outers, holes);
  const parts = assembleRingsMm(rings.map(ring => ring.map(p => ({ xMm: p.x, yMm: p.y }))));
  if (!parts) throw new Error("KiCad 字形的外环与孔无法分组");
  const nm = (ring: KicadPt[]) => ring.map(p => ({ x: mmToStore(p.xMm), y: mmToStore(p.yMm) }));
  return parts.map(part => {
    const ring = fractureIsland(nm(part.outer), part.holes.map(nm));
    if (!ring) throw new Error("KiCad 字形的孔无法连接到所属外环");
    return ring.map(({ x, y }) => ({ x: x / 1e6, y: -y / 1e6 }));
  });
}
