import { assembleRingsMm, type FillRingIsland } from "../kicad/fillRings";
import { fractureIsland } from "../kicad/fractureRing";
import { kicadSimplifyMm, kicadUnionMm, padUnionMm, type Pt2 } from "../kicad/kicadClipperSync";
import { mmToStore } from "../kicad/layers";
import type { KicadPt } from "../kicad/types";

type GlyphIsland = { outer: Pt2[]; holes: Pt2[][] };

// Gerber 世界坐标 Y 向上。求并、相减及寻找切口均在 KiCad 的 Y 向下板坐标中执行。
const board = (ring: Pt2[]) => ring.map(({ x, y }) => ({ x, y: -y }));

/** 整数布尔可能分裂出新岛。恢复直接内孔，保留重访点和共线边的原有次序。 */
function groupRings(rings: Pt2[][]): FillRingIsland[] {
  const parts = assembleRingsMm(rings.map(ring => ring.map(p => ({ xMm: p.x, yMm: p.y }))));
  if (!parts) throw new Error("KiCad 字形的外环与孔无法分组");
  return parts;
}

/** 按岛各自切孔，返回 Gerber 毫米坐标的实心轮廓，避免用清层指令破坏已有铜面。 */
function fracture(parts: FillRingIsland[]): Pt2[][] {
  const nm = (ring: KicadPt[]) => ring.map(p => ({ x: mmToStore(p.xMm), y: mmToStore(p.yMm) }));
  return parts.map(part => {
    const ring = fractureIsland(nm(part.outer), part.holes.map(nm));
    if (!ring) throw new Error("KiCad 字形的孔无法连接到所属外环");
    return ring.map(({ x, y }) => ({ x: x / 1e6, y: -y / 1e6 }));
  });
}

/** 只将同一个字形的实心笔画合并，内孔归属于各自的原始外环。 */
export function kicadGlyphRegions(islands: GlyphIsland[]): Pt2[][] {
  const holes = new Map<Pt2[], Pt2[][]>();
  const outers = islands.map(island => {
    const outer = board(island.outer);
    holes.set(outer, island.holes.map(board));
    return outer;
  });
  return fracture(groupRings(padUnionMm(outers, holes)));
}

/** 反白框与各字形均为已排版的 Gerber 毫米坐标，返回框减去文字后的全部实心岛。 */
export function kicadKnockoutRegions(hull: Pt2[], glyphs: GlyphIsland[][]): Pt2[][] {
  // 字形的切孔交点会留在布尔边界上。先逐字保留交点，再合并为整段文字的挖空区域。
  const ink = glyphs.flatMap(glyph => glyph.some(part => part.holes.length)
    ? kicadGlyphRegions(glyph) : glyph.map(part => part.outer));
  const cut = groupRings(kicadUnionMm(board(hull), ink.map(board)));

  // 对应 finalPoly.Fracture() 的 Simplify。共线点可能是孔的首个最左顶点，
  // 不能套用焊盘的共线点清理，否则后续桥线会落在另一条边上。
  const points = (ring: KicadPt[]) => ring.map(({ xMm, yMm }) => ({ x: xMm, y: yMm }));
  const simplified = kicadSimplifyMm(cut.map(part => ({
    outer: points(part.outer), holes: part.holes.map(points),
  })));
  return fracture(groupRings(simplified));
}
