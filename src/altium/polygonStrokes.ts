import Clipper from "../kicadToVenus/vendor/clipper.cjs";
import type { AltiumArc, AltiumBoard, AltiumPt, AltiumSeg } from "./types.js";
import { altiumCopperIndex } from "./layers.js";

// Legacy AD hatched polygons store the plotted copper as owned Tracks6/Arcs6.
// Union their round strokes, never the BASE boundary (which contains clearances).
const units = 1e6;
const tolerance = 0.001; // mm
type Point = { X: number; Y: number };
const point = (x: number, y: number): Point => ({ X: Math.round(x * units), Y: Math.round(y * units) });

function centerline(s: AltiumArc | AltiumSeg): Point[] {
  if ("x1Mm" in s) return [point(s.x1Mm, s.y1Mm), point(s.x2Mm, s.y2Mm)];
  const span = s.fullCircle ? 360 : ((s.endDeg - s.startDeg) % 360 + 360) % 360;
  const step = 2 * Math.acos(Math.max(0, 1 - tolerance / s.radiusMm));
  const count = Math.max(1, Math.ceil(span * Math.PI / 180 / step));
  if (!Number.isFinite(count) || count > 65536) throw new Error("Invalid Altium polygon arc");
  return Array.from({ length: count + 1 }, (_, i) => {
    const rad = (s.startDeg + span * i / count) * Math.PI / 180;
    return point(s.cxMm + s.radiusMm * Math.cos(rad), s.cyMm + s.radiusMm * Math.sin(rad));
  });
}

function ring(points: Point[]): AltiumPt[] {
  return points.map(p => ({
    xMm: p.X / units, yMm: p.Y / units, isArc: false,
    cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false,
  }));
}

export function recoverPolygonStrokes(board: AltiumBoard): void {
  type Stroke = AltiumSeg | AltiumArc;
  const groups = new Map<number, Stroke[]>();
  for (const s of [...board.segs, ...board.arcs]) {
    if (s.polyIndex == null || s.polyIndex === 0xffff || s.keepout || !(s.widthMm > 0)) continue;
    if (!groups.has(s.polyIndex)) groups.set(s.polyIndex, []);
    groups.get(s.polyIndex)!.push(s);
  }
  const consumed = new Set<Stroke>();
  // Polygons6 preserves empty slots so the stream index stays valid.
  for (const [sourceIndex, poly] of board.polys.entries()) {
    if (poly.pts.length < 3 || poly.islands.length) continue;
    const strokes = groups.get(sourceIndex);
    if (!strokes?.length) continue;
    const layer = altiumCopperIndex(poly.altiumLayer, board.copperCount);
    if (strokes.some(s => ("layerIndex" in s ? s.layerIndex !== layer : s.altiumLayer !== poly.altiumLayer)
      || (s.netName && poly.netName && s.netName !== poly.netName))) continue;

    const byWidth = new Map<number, Point[][]>();
    for (const s of strokes) {
      if (!byWidth.has(s.widthMm)) byWidth.set(s.widthMm, []);
      byWidth.get(s.widthMm)!.push(centerline(s));
    }
    const union = new Clipper.Clipper();
    for (const [width, paths] of byWidth) {
      const offset = new Clipper.ClipperOffset(2, tolerance * units);
      offset.AddPaths(paths, Clipper.JoinType.jtRound, Clipper.EndType.etOpenRound);
      const outlines: Point[][] = [];
      offset.Execute(outlines, width * units / 2);
      union.AddPaths(outlines, Clipper.PolyType.ptSubject, true);
    }
    const tree = new Clipper.PolyTree();
    const rule = Clipper.PolyFillType.pftNonZero;
    if (!union.Execute(Clipper.ClipType.ctUnion, tree, rule, rule)) continue;
    for (let node = tree.GetFirst(); node; node = node.GetNext()) {
      if (node.IsHole() || node.Contour().length < 3) continue;
      poly.islands.push({
        name: poly.name, netName: poly.netName, altiumLayer: poly.altiumLayer,
        polyIndex: sourceIndex, boardCutout: false, keepout: false, kind: 0,
        pts: ring(node.Contour()), holes: node.Childs().map((h) => ring(h.Contour())),
      });
    }
    if (poly.islands.length) for (const s of strokes) consumed.add(s);
  }
  if (!consumed.size) return;
  board.segs = board.segs.filter(s => !consumed.has(s));
  board.arcs = board.arcs.filter(s => !consumed.has(s));
  board.notes.push(`Recovered ${consumed.size} legacy polygon strokes as copper islands.`);
}
