import type { PadContourEdge, PtDbu } from "../board/padContour";
import type { GerbvImage } from "./gerbvNative";
import { segsToLpcCmds } from "./gerbvShapeGeometry";

// RS-274X Rev. D, AM primitive 4: up to 50 subsequent points including closure.
// Cadence artwork uses the legacy outline format. Newer Gerber profiles have different limits.
const LEGACY_OUTLINE_MAX = 50;

type CopperPad = {
  x: number;
  y: number;
  angle: number;
  mirrored: boolean;
  customPts?: readonly PtDbu[];
  customSegments?: readonly PadContourEdge[];
};

/**
 * Use the source line/arc chain when the polygon cannot fit a legacy outline macro.
 * Points are local DBU. The projected pin centre already includes the padstack offset.
 */
export function emitLargePadRegion(img: GerbvImage, pad: CopperPad): boolean {
  const edges = pad.customSegments;
  if (!edges?.length || !pad.customPts || pad.customPts.length <= LEGACY_OUTLINE_MAX) return false;
  if (!img.appendRegionLpc) return false;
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
      throw new Error("Invalid custom copper pad contour at segment " + i);
    }
    const a = world(e.x1, e.y1), b = world(e.x2, e.y2);
    const c = world(e.cx, e.cy);
    // Reflection reverses the sweep. Rotation and translation preserve it.
    return {
      st: e.st, x1: a.x, y1: a.y, x2: b.x, y2: b.y,
      cx: c.x, cy: c.y, rad: e.rad, cw: e.cw !== pad.mirrored,
    };
  });
  img.appendRegionLpc(segsToLpcCmds(ring), [], { collapseNearCircle: false });
  return true;
}
