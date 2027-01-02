import { LEGACY_OUTLINE_MAX, type PadContourEdge, type PtDbu } from "../board/padContour";
import type { GerbvImage } from "./gerbvNative";
import { segsToLpcCmds } from "./gerbvShapeGeometry";

/** 校验导入时保存的四条同向四分之一圆弧，半径和接缝均按整数 DBU 精确比较。 */
function circleRadius(edges: readonly PadContourEdge[]): number {
  const first = edges[0];
  if (!first || edges.length !== 4 || !(first.rad > 0)) return 0;
  const r = first.rad;
  const sign = first.cw ? -1 : 1;
  return edges.every((e, i) => {
    const next = edges[(i + 1) % edges.length]!;
    return e.seq === i && e.st === 2 && e.rad === r && e.cw === first.cw &&
      e.cx === 0 && e.cy === 0 && e.x2 === next.x1 && e.y2 === next.y1 &&
      ((e.x1 === 0 && Math.abs(e.y1) === r) || (e.y1 === 0 && Math.abs(e.x1) === r)) &&
      e.x2 === -sign * e.y1 && e.y2 === sign * e.x1;
  }) ? r : 0;
}

/** 宏内的透明孔只作用于本次闪光，不能向整层写负曝光。 */
export function emitAnnularPad(img: GerbvImage, pad: ContourPad) {
  const outer = circleRadius(pad.customSegments ?? []);
  const inner = circleRadius(pad.customHoleSegments ?? []);
  if (!(inner > 0 && inner < outer)) throw new Error("圆环焊盘轮廓无效");
  if (!img.addFlashAnnulus) throw new Error("js-gerbv 缺少圆环光圈支持");
  img.addFlashAnnulus(pad.x / 1e6, pad.y / 1e6, 2 * outer / 1e6, 2 * inner / 1e6);
}

type ContourPad = {
  x: number;
  y: number;
  angle: number;
  mirrored: boolean;
  customPts?: readonly PtDbu[];
  customSegments?: readonly PadContourEdge[];
  customHoleSegments?: readonly PadContourEdge[];
};

/**
 * Use the source line/arc chain when the polygon cannot fit a legacy outline macro.
 * Points are local DBU. The projected pin centre already includes the padstack offset.
 */
export function emitLargePadRegion(img: GerbvImage, pad: ContourPad, preserveEdges = false): boolean {
  const edges = pad.customSegments;
  if (!edges?.length || !pad.customPts || (!preserveEdges && pad.customPts.length <= LEGACY_OUTLINE_MAX)) return false;
  if (!img.appendRegionLpc) return false;
  img.appendRegionLpc(segsToLpcCmds(projectPadEdges(pad, edges)), [], { collapseNearCircle: false });
  return true;
}

/** 去盘接触和出片共享同一条有向曲线链。 */
export function projectPadEdges(pad: Omit<ContourPad, "mirrored"> & { mirrored?: boolean }, edges: readonly PadContourEdge[]) {
  const angle = pad.angle * Math.PI / 180;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const world = (x: number, y: number) => {
    const u = pad.mirrored ? -x : x;
    return {
      x: Math.round(pad.x + u * cos - y * sin),
      y: Math.round(pad.y + u * sin + y * cos),
    };
  };
  // Keep the contour integral. A partial chain must not be silently closed across a missing edge.
  const ring = edges.map((e, i) => {
    const next = edges[(i + 1) % edges.length]!;
    if (e.seq !== i || e.x2 !== next.x1 || e.y2 !== next.y1 ||
        !(e.st === 1 || (e.st === 2 && e.rad > 0))) {
      throw new Error("Invalid custom pad contour at segment " + i);
    }
    const a = world(e.x1, e.y1), b = world(e.x2, e.y2);
    const c = world(e.cx, e.cy);
    // Reflection reverses the sweep. Rotation and translation preserve it.
    return {
      st: e.st, x1: a.x, y1: a.y, x2: b.x, y2: b.y,
      cx: c.x, cy: c.y, rad: e.rad, cw: e.cw !== !!pad.mirrored,
    };
  });
  return ring;
}
