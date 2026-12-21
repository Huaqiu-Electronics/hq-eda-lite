/** Normalize redundant ACTUAL rectangles in independent, same-net islands. */
import { mmToStore } from "./layers.js";
import type { AllegroBoard, AllegroPoly, AllegroPt } from "./types.js";

type Pt = { x: number; y: number };
type Box = { left: number; bottom: number; right: number; top: number };
type Material = { key: number; outer: Pt[]; box: Box; holes: Box[] };

function bounds(pts: readonly Pt[]): Box {
  const first = pts[0]!;
  const b = { left: first.x, bottom: first.y, right: first.x, top: first.y };
  for (const { x, y } of pts) {
    b.left = Math.min(b.left, x);
    b.bottom = Math.min(b.bottom, y);
    b.right = Math.max(b.right, x);
    b.top = Math.max(b.top, y);
  }
  return b;
}

function intersects(a: Box, b: Box): boolean {
  return a.left <= b.right && b.left <= a.right && a.bottom <= b.top && b.bottom <= a.top;
}

function straightRing(ring: readonly AllegroPt[]): Pt[] {
  if (ring.length < 3 || ring.some((p) => p.isArc)) return [];
  const pts = ring.map((p) => ({ x: mmToStore(p.xMm), y: mmToStore(p.yMm) }));
  // The same range permits exact signed 64-bit determinants in the native path.
  if (pts.some((p) => Math.abs(p.x) > 1e9 || Math.abs(p.y) > 1e9)) return [];
  if (pts[0]!.x === pts.at(-1)!.x && pts[0]!.y === pts.at(-1)!.y) pts.pop();
  return pts;
}

function rectangle(ring: readonly AllegroPt[]): Box | undefined {
  const pts = straightRing(ring);
  if (pts.length !== 4) return;
  const b = bounds(pts);
  if (b.left === b.right || b.bottom === b.top) return;
  if (new Set(pts.map((p) => `${p.x}:${p.y}`)).size !== 4) return;
  for (let i = 0; i < 4; i++) {
    const p = pts[i]!, q = pts[(i + 1) % 4]!;
    if ((p.x !== b.left && p.x !== b.right) || (p.y !== b.bottom && p.y !== b.top) ||
        (p.x !== q.x && p.y !== q.y)) return;
  }
  return b;
}

/** A curved hole is bounded by all vertices and the full circles of its arcs. */
function holeBounds(hole: readonly AllegroPt[]): Box | undefined {
  if (hole.length < 3) return;
  const pts: Pt[] = [];
  for (const p of hole) {
    pts.push({ x: mmToStore(p.xMm), y: mmToStore(p.yMm) });
    if (!p.isArc) continue;
    if (!(p.radiusMm > 0)) return;
    pts.push(
      { x: Math.floor((p.cxMm - p.radiusMm) * 1e6), y: Math.floor((p.cyMm - p.radiusMm) * 1e6) },
      { x: Math.ceil((p.cxMm + p.radiusMm) * 1e6), y: Math.ceil((p.cyMm + p.radiusMm) * 1e6) },
    );
  }
  return bounds(pts);
}

function covers(cover: Material, target: Box): boolean {
  const b = cover.box;
  if (target.left <= b.left || target.right >= b.right || target.bottom <= b.bottom ||
      target.top >= b.top || cover.holes.some((hole) => intersects(hole, target))) return false;
  let inside = false;
  // No boundary can intersect the rectangle. One interior corner proves full coverage.
  for (let i = 0; i < cover.outer.length; i++) {
    const p = cover.outer[i]!, q = cover.outer[(i + 1) % cover.outer.length]!;
    if (intersects(bounds([p, q]), target)) return false;
    if ((p.y > target.bottom) === (q.y > target.bottom)) continue;
    const det = BigInt(q.x - p.x) * BigInt(target.bottom - p.y)
      - BigInt(target.left - p.x) * BigInt(q.y - p.y);
    if ((det > 0n && q.y > p.y) || (det < 0n && q.y < p.y)) inside = !inside;
  }
  return inside;
}

function materialFor(p: AllegroPoly): Material | undefined {
  if (!p.sourceKey) return;
  const outer = straightRing(p.pts);
  const holes = p.holes.map(holeBounds);
  if (outer.length < 3 || holes.some((h) => h === undefined)) return;
  return { key: p.sourceKey, outer, box: bounds(outer), holes: holes as Box[] };
}

export function normalizeCoveredAllegroVoids(board: AllegroBoard): void {
  const groups = new Map<string, Material[]>();
  for (const p of board.pours) {
    if (!p.netName || board.plotNegByLayer[p.layerIndex]) continue;
    const material = materialFor(p);
    if (!material) continue;
    const key = `${p.layerIndex}:${p.netName}`;
    const group = groups.get(key);
    if (group) group.push(material);
    else groups.set(key, [material]);
  }
  let removed = 0;
  for (const p of board.pours) {
    if (!p.sourceKey || !p.netName || board.plotNegByLayer[p.layerIndex]) continue;
    const group = groups.get(`${p.layerIndex}:${p.netName}`);
    if (!group) continue;
    const normalized = p.holes.filter((hole) => {
      const rect = rectangle(hole);
      const redundant = rect && group.some((s) => s.key !== p.sourceKey && covers(s, rect));
      if (redundant) removed++;
      return !redundant;
    });
    // The editable boundary keeps its original holes; only plotted ACTUAL is normalized.
    if (normalized.length !== p.holes.length) {
      p.sourceHoles ??= p.holes;
      p.holes = normalized;
    }
  }
  if (removed) board.notes.push(`ACTUAL 同网实铜完整覆盖的矩形 VOID：${removed}`);
}
