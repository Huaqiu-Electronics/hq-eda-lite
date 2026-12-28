/** Read the native 16.x Photoplot Outline rectangle and preserve its source vertex order. */
import { i32, u32 } from "./buf.js";
import { kShapeFirstOff16, kShapeSize } from "./scanLimits.js";
import { emptyPt, type AllegroPt } from "./types.js";
import type { AllegroUnits } from "./units.js";

type RawPoint = { x: number; y: number };

// SHAPE (16.5/16.6) and RECT (16.0/16.3) both belong to the artwork definition.
const kPhotoplotShape = 0xfd070028;
const kPhotoplotRect = 0xfd070024;
const kRectSize = 36;

function samePoint(a: RawPoint, b: RawPoint): boolean {
  return a.x === b.x && a.y === b.y;
}

function ringFromRaw(points: RawPoint[], units: AllegroUnits): AllegroPt[] {
  return points.map(({ x, y }) => ({ ...emptyPt(), xMm: units.rawToMm(x), yMm: units.rawToMm(y) }));
}

/** True when the BRD contains any Photoplot Outline SHAPE or RECT record. */
export function hasPhotoplotDefinition(data: Buffer, objectStart: number): boolean {
  for (let at = objectStart; at + 4 <= data.length; at += 4) {
    const word = u32(data, at);
    if (word === kPhotoplotShape || word === kPhotoplotRect) return true;
  }
  return false;
}

function readPhotoplotRect(
  data: Buffer,
  units: AllegroUnits,
  objectStart: number,
): AllegroPt[] | undefined {
  let rect = -1;
  for (let at = objectStart; at + kRectSize <= data.length; at += 4) {
    if (u32(data, at) !== kPhotoplotRect) continue;
    if (rect >= 0) return;
    rect = at;
  }
  if (rect < 0 || !u32(data, rect + 4) || u32(data, rect + 16)) return;
  const x = i32(data, rect + 20), y = i32(data, rect + 24);
  const u = i32(data, rect + 28), v = i32(data, rect + 32);
  if (x === u || y === v) return;
  return ringFromRaw([{ x, y }, { x, y: v }, { x: u, y: v }, { x: u, y }, { x, y }], units);
}

function readPhotoplotShape(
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
  return ringFromRaw(points, units);
}

export function readPhotoplotOutline(
  data: Buffer,
  units: AllegroUnits,
  objectStart: number,
): AllegroPt[] | undefined {
  let shapes = 0, rects = 0;
  for (let at = objectStart; at + 4 <= data.length; at += 4) {
    const word = u32(data, at);
    if (word === kPhotoplotShape) shapes++;
    else if (word === kPhotoplotRect) rects++;
  }
  // Mixed or duplicate definitions cannot share one dark background.
  if (shapes && rects) return;
  if (rects) return readPhotoplotRect(data, units, objectStart);
  if (shapes) return readPhotoplotShape(data, units, objectStart);
  return;
}
