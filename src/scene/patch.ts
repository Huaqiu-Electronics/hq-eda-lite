import { isDeepStrictEqual } from "node:util";
import { boardToCloud } from "./fromProject";

export type CloudScene = ReturnType<typeof boardToCloud>;
type Splice = { at: number; remove: number; items: unknown[] };

const collections = ["layers", "components", "vias", "pads", "traces", "paths", "outlines", "coppers", "texts", "barcodes"] as const;

// Scene order is part of drawing and picking. Indices refer to one exact base revision.
function changedRanges(before: unknown[], after: unknown[]): Splice[] {
  const changes: Splice[] = [];
  if (before.length !== after.length) {
    let first = 0, tail = 0;
    const common = Math.min(before.length, after.length);
    while (first < common && isDeepStrictEqual(before[first], after[first])) first++;
    while (tail < common - first && isDeepStrictEqual(before[before.length - tail - 1], after[after.length - tail - 1])) tail++;
    changes.push({ at: first, remove: before.length - first - tail, items: after.slice(first, after.length - tail) });
  } else {
    let start = -1;
    for (let i = 0; i <= before.length; i++) {
      if (i < before.length && !isDeepStrictEqual(before[i], after[i])) {
        if (start < 0) start = i;
      } else if (start >= 0) {
        changes.push({ at: start, remove: i - start, items: after.slice(start, i) });
        start = -1;
      }
    }
  }
  return changes;
}

export function diffScene(before: CloudScene, after: CloudScene) {
  const changes: Record<string, Splice[]> = {};
  const fields: Record<string, unknown> = {};
  for (const key of collections) {
    const ranges = changedRanges(before[key], after[key]);
    if (ranges.length) changes[key] = ranges;
  }
  for (const key of ["bounds", "stats", "browser"] as const) {
    if (!isDeepStrictEqual(before[key], after[key])) fields[key] = after[key];
  }
  return { changes, fields };
}

// An isolated via strictly inside the existing bounds cannot change layers, nets or extents.
export function moveInteriorVia(scene: CloudScene, id: string, x: number, y: number) {
  const index = scene.vias.findIndex(via => via.id === id);
  if (index < 0) return;
  const old = scene.vias[index], bounds = scene.bounds;
  const inside = (px: number, py: number) => px > bounds.min_x + 2 && px < bounds.max_x - 2 &&
    py > bounds.min_y + 2 && py < bounds.max_y - 2;
  if (!inside(old.x, old.y) || !inside(x, y)) return;
  const via = { ...old, x, y };
  const vias = scene.vias.slice();
  vias[index] = via;
  return { scene: { ...scene, vias }, patch: { changes: { vias: [{ at: index, remove: 1, items: [via] }] }, fields: {} } };
}
