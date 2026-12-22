/** Read the native 16.x Photoplot Outline rectangle and preserve its source vertex order. */
import { i32, u32 } from "./buf.js";
import { kShapeFirstOff16, kShapeSize } from "./scanLimits.js";
import { emptyPt, type AllegroPt } from "./types.js";
import type { AllegroUnits } from "./units.js";

type RawPoint = { x: number; y: number };

// This SHAPE belongs to the artwork definition, separate from BOARD GEOMETRY's outline.
const kPhotoplotShape = 0xfd070028;

function samePoint(a: RawPoint, b: RawPoint): boolean {
  return a.x === b.x && a.y === b.y;
}

export function readPhotoplotOutline(
  data: Buffer,
  units: AllegroUnits,
  objectStart: number,
): AllegroPt[] | undefined {
  // A unique source definition is required because there is no per-film shape selection here.
  let shape = -1;
  for (let at = objectStart; at + kShapeSize <= data.length; at += 4) {
    if (u32(data, at) !== kPhotoplotShape) continue;
    if (shape >= 0) return;
    shape = at;
  }
  if (shape < 0) return;
  const owner = u32(data, shape + 4);
  if (!owner) return;
  // The segment index covers only children which explicitly reference the source SHAPE.
  const byKey = new Map<number, number>();
  for (let at = objectStart; at + 40 <= data.length; at += 4) {
    const head = u32(data, at);
    if (head < 0x15 || head > 0x17 || u32(data, at + 12) !== owner) continue;
    const key = u32(data, at + 4);
    if (!key || byKey.has(key)) return;
    byKey.set(key, at);
  }

  // Four straight edges must meet exactly and the last link must return to the SHAPE.
  if (byKey.size !== 4) return;
  let key = u32(data, shape + kShapeFirstOff16);
  const points: RawPoint[] = [];
  let previous: RawPoint | undefined;
  for (let i = 0; i < 4; i++) {
    const at = byKey.get(key);
    if (at === undefined) return;
    const start = { x: i32(data, at + 24), y: i32(data, at + 28) };
    const end = { x: i32(data, at + 32), y: i32(data, at + 36) };
    if ((start.x === end.x) === (start.y === end.y)) return;
    if ((previous && !samePoint(previous, start)) || points.some((p) => samePoint(p, start))) return;
    points.push(start);
    previous = end;
    key = u32(data, at + 8);
  }
  if (key !== owner || !samePoint(previous!, points[0]!)) return;
  // Opposite corners must differ on both axes to reject closed collinear chains.
  if (points[0]!.x === points[2]!.x || points[0]!.y === points[2]!.y) return;
  points.push(points[0]!);
  return points.map(({ x, y }) => ({ ...emptyPt(), xMm: units.rawToMm(x), yMm: units.rawToMm(y) }));
}
