import assert from "node:assert/strict";
import test from "node:test";
import { drawingExtents16, drawingExtents17 } from "../src/allegro/drawingExtents16";
import { AllegroUnits, kAlgUnitMm } from "../src/allegro/units";

const start = 0;
const board = {
  units: new AllegroUnits(kAlgUnitMm, 1),
  plotNegByLayer: [false, true],
  fpDefKeys: new Set<number>(),
};

function source(): Buffer {
  const b = Buffer.alloc(0x700);
  const put = (at: number, ...words: number[]) =>
    words.forEach((v, i) => b.writeUInt32LE(v >>> 0, at + 4 * i));
  b.writeInt32LE(10, 0x684);
  b.writeInt32LE(10, 0x688);
  put(0, 0xfd010028, 0x40, 0, 0x90, 0, 0, 0, 0, 0x101);
  const vertices = [[-100, -200], [300, -200], [300, 400], [-100, 400]];
  for (let i = 0; i < 4; i++) {
    const at = 76 + i * 40;
    const a = vertices[i]!, c = vertices[(i + 1) % 4]!;
    put(at, 0x15, 0x101 + i, i < 3 ? 0x102 + i : 0x40, 0x40, 0);
    b.writeInt32LE(a[0]!, at + 24);
    b.writeInt32LE(a[1]!, at + 28);
    b.writeInt32LE(c[0]!, at + 32);
    b.writeInt32LE(c[1]!, at + 36);
  }
  return b;
}

test("drawing extents expands the unique outline SHAPE by the equal header margin", () => {
  const ring = drawingExtents16(source(), start, board);
  assert.deepEqual(ring?.map((p) => [p.xMm, p.yMm]), [
    [-110, -210], [310, -210], [310, 410], [-110, 410], [-110, -210],
  ]);
});

function putDouble(b: Buffer, at: number, value: number) {
  const bits = Buffer.alloc(8);
  bits.writeDoubleLE(value);
  b.writeUInt32LE(bits.readUInt32LE(4), at);
  b.writeUInt32LE(bits.readUInt32LE(0), at + 4);
}

test("drawing extents walks a leading Native16 arc and keeps circle extrema", () => {
  const b = Buffer.alloc(0x700);
  const put = (at: number, ...words: number[]) =>
    words.forEach((v, i) => b.writeUInt32LE(v >>> 0, at + 4 * i));
  b.writeInt32LE(10, 0x684);
  b.writeInt32LE(10, 0x688);
  put(0, 0xfd010028, 0x40, 0, 0x90, 0, 0, 0, 0, 0x101);
  // Arc (300,-200)->(300,400) bulges to x=600; remaining sides close the ring.
  put(76, 1, 0x101, 0x102, 0x40, 0);
  b.writeInt32LE(300, 76 + 24);
  b.writeInt32LE(-200, 76 + 28);
  b.writeInt32LE(300, 76 + 32);
  b.writeInt32LE(400, 76 + 36);
  putDouble(b, 76 + 40, 300);
  putDouble(b, 76 + 48, 100);
  putDouble(b, 76 + 56, 300);
  const lines = [
    [0x102, 0x103, [300, 400], [-100, 400]],
    [0x103, 0x104, [-100, 400], [-100, -200]],
    [0x104, 0x40, [-100, -200], [300, -200]],
  ] as const;
  for (let i = 0; i < lines.length; i++) {
    const at = 156 + i * 40;
    const [key, next, a, c] = lines[i]!;
    put(at, 0x15, key, next, 0x40, 0);
    b.writeInt32LE(a[0], at + 24);
    b.writeInt32LE(a[1], at + 28);
    b.writeInt32LE(c[0], at + 32);
    b.writeInt32LE(c[1], at + 36);
  }
  const ring = drawingExtents16(b, start, board);
  assert.deepEqual(ring?.map((p) => [p.xMm, p.yMm]), [
    [-110, -210], [610, -210], [610, 410], [-110, 410], [-110, -210],
  ]);
});

test("drawing extents rejects missing negatives, unequal margins and duplicate outlines", () => {
  assert.equal(drawingExtents16(source(), start, { ...board, plotNegByLayer: [false] }), undefined);
  const unequal = source();
  unequal.writeInt32LE(11, 0x688);
  assert.equal(drawingExtents16(unequal, start, board), undefined);
  const dup = Buffer.concat([source(), source().subarray(0, 76 + 160)]);
  // Second SHAPE starts after the first record block; keep header margin.
  const two = source();
  const extra = source().subarray(0, 76 + 160);
  extra.copy(two, 300);
  two.writeUInt32LE(0x41, 304);
  assert.equal(drawingExtents16(two, start, board), undefined);
  void dup;
});

test("17.2 drawing extents falls back to the unique board DESIGN_OUTLINE when the chain has no outline", () => {
  const b = Buffer.alloc(0x700);
  const put = (at: number, ...words: number[]) =>
    words.forEach((v, i) => b.writeUInt32LE(v >>> 0, at + 4 * i));
  b.writeInt32LE(10, 0x684);
  b.writeInt32LE(10, 0x688);
  put(0x74, 0x90);
  put(0x78, 0x50);
  // Drawing chain member is a non-outline RECT, so the unique board shape must be used.
  put(0x100, 0xf6010024, 0x50, 0x90, 0x90);
  put(0x140, 0xea010028, 0x40, 0, 0x91, 0, 0, 0, 0, 0, 0, 0x101);
  const vertices = [[-100, -200], [300, -200], [300, 400], [-100, 400]];
  for (let i = 0; i < 4; i++) {
    const at = 0x1a0 + i * 44;
    const a = vertices[i]!, c = vertices[(i + 1) % 4]!;
    put(at, 0x15, 0x101 + i, i < 3 ? 0x102 + i : 0x40, 0x40, 0);
    b.writeInt32LE(a[0]!, at + 28);
    b.writeInt32LE(a[1]!, at + 32);
    b.writeInt32LE(c[0]!, at + 36);
    b.writeInt32LE(c[1]!, at + 40);
  }
  const ring = drawingExtents17(b, start, board);
  assert.deepEqual(ring?.map((p) => [p.xMm, p.yMm]), [
    [-110, -210], [310, -210], [310, 410], [-110, 410], [-110, -210],
  ]);
});
