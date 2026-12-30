/** Read the native 16.x Photoplot Outline rectangle and preserve its source vertex order. */
import { i32, u32 } from "./buf.js";
import { kShapeFirstOff16, kShapeFirstOff17, kShapeSize } from "./scanLimits.js";
import { emptyPt, type AllegroPt } from "./types.js";
import type { AllegroUnits } from "./units.js";

type RawPoint = { x: number; y: number };

// SHAPE (16.5/16.6) and RECT (16.0/16.3) both belong to the artwork definition.
const kPhotoplotShape = 0xfd070028;
const kPhotoplotRect = 0xfd070024;
const kRectSize = 36;

function layout17(data: Buffer): boolean {
  const magic = data.length >= 4 ? u32(data, 0) & 0xffffff00 : 0;
  return magic >= 0x00140400 && magic <= 0x00140700;
}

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
  margin: number,
): AllegroPt[] | undefined {
  let rect = -1;
  for (let at = objectStart; at + kRectSize <= data.length; at += 4) {
    if (u32(data, at) !== kPhotoplotRect) continue;
    if (rect >= 0) return;
    rect = at;
  }
  const shift = layout17(data) ? 4 : 0;
  if (rect < 0 || rect + 36 + shift > data.length || !u32(data, rect + 4) || u32(data, rect + 16)) return;
  let x = i32(data, rect + 20 + shift), y = i32(data, rect + 24 + shift);
  let u = i32(data, rect + 28 + shift), v = i32(data, rect + 32 + shift);
  if (x === u || y === v) return;
  // 保持原始起点和绕向。先检查四边的有符号范围，再整体应用。
  const dx = x < u ? margin : -margin, dy = y < v ? margin : -margin;
  if (margin > 0 && [x-dx,y-dy,u+dx,v+dy].every(n=>n>=-2147483648 && n<=2147483647)) {
    x -= dx; y -= dy; u += dx; v += dy;
  }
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
  const shift = layout17(data) ? 4 : 0;
  const byKey = new Map<number, number>();
  for (let at = objectStart; at + 40 + shift <= data.length; at += 4) {
    const head = u32(data, at);
    if (head < 0x15 || head > 0x17 || u32(data, at + 12) !== owner) continue;
    const key = u32(data, at + 4);
    if (!key || byKey.has(key)) return;
    byKey.set(key, at);
  }

  // Four straight edges must meet exactly and the last link must return to the SHAPE.
  if (byKey.size !== 4) return;
  let key = u32(data, shape + (shift ? kShapeFirstOff17 : kShapeFirstOff16));
  const points: RawPoint[] = [];
  let previous: RawPoint | undefined;
  for (let i = 0; i < 4; i++) {
    const at = byKey.get(key);
    if (at === undefined) return;
    const start = { x: i32(data, at + 24 + shift), y: i32(data, at + 28 + shift) };
    const end = { x: i32(data, at + 32 + shift), y: i32(data, at + 36 + shift) };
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
  margin = 0,
): AllegroPt[] | undefined {
  let shapes = 0, rects = 0;
  for (let at = objectStart; at + 4 <= data.length; at += 4) {
    const word = u32(data, at);
    if (word === kPhotoplotShape) shapes++;
    else if (word === kPhotoplotRect) rects++;
  }
  // Mixed or duplicate definitions cannot share one dark background.
  if (shapes && rects) return;
  if (rects) return readPhotoplotRect(data, units, objectStart, margin);
  if (shapes) return readPhotoplotShape(data, units, objectStart);
  return;
}
