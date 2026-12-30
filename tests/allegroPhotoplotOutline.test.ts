import assert from "node:assert/strict";
import test from "node:test";
import { hasPhotoplotDefinition, readPhotoplotOutline } from "../src/allegro/photoplotOutline";
import { AllegroUnits } from "../src/allegro/units";

const shapeKey = 0x40;
// The standard 76-byte SHAPE record precedes the referenced SEGMENT records.
const first = 76;

/** Four straight native segments close back to the film's SHAPE record. */
function sourceRectangle(): Buffer {
  const source = Buffer.alloc(first + 4 * 40);
  source.writeUInt32LE(0xfd070028, 0);
  source.writeUInt32LE(shapeKey, 4);
  source.writeUInt32LE(0x101, 32);
  const vertices = [[-100, -200], [300, -200], [300, 400], [-100, 400]];
  for (let i = 0; i < 4; i++) {
    const at = first + i * 40;
    const start = vertices[i]!;
    const end = vertices[(i + 1) % 4]!;
    source.writeUInt32LE(0x15, at);
    source.writeUInt32LE(0x101 + i, at + 4);
    source.writeUInt32LE(i < 3 ? 0x102 + i : shapeKey, at + 8);
    source.writeUInt32LE(shapeKey, at + 12);
    source.writeInt32LE(start[0]!, at + 24);
    source.writeInt32LE(start[1]!, at + 28);
    source.writeInt32LE(end[0]!, at + 32);
    source.writeInt32LE(end[1]!, at + 36);
  }
  return source;
}

test("Allegro Photoplot Outline preserves the linked native rectangle", () => {
  const units = new AllegroUnits();
  const ring = readPhotoplotOutline(sourceRectangle(), units, 0);
  // Source vertex order and the repeated closing vertex both survive unit conversion.
  const expected = [[-100, -200], [300, -200], [300, 400], [-100, 400], [-100, -200]];
  assert.deepEqual(
    ring?.map((p) => [p.xMm, p.yMm]),
    expected.map(([x, y]) => [units.rawToMm(x!), units.rawToMm(y!)]),
  );
});

// 旧版 RECT 的四个有符号坐标紧跟保留字，不包含 SHAPE 的首段键。
function sourceRectRecord(): Buffer {
  const source = Buffer.alloc(36);
  source.writeUInt32LE(0xfd070024, 0);
  source.writeUInt32LE(0x40, 4);
  source.writeInt32LE(-170000, 20);
  source.writeInt32LE(-180000, 24);
  source.writeInt32LE(1130000, 28);
  source.writeInt32LE(760000, 32);
  return source;
}

test("Allegro Photoplot Outline reads a unique native RECT definition", () => {
  const units = new AllegroUnits();
  const ring = readPhotoplotOutline(sourceRectRecord(), units, 0);
  const expected = [[-170000, -180000], [-170000, 760000], [1130000, 760000], [1130000, -180000], [-170000, -180000]];
  assert.deepEqual(
    ring?.map((p) => [p.xMm, p.yMm]),
    expected.map(([x, y]) => [units.rawToMm(x!), units.rawToMm(y!)]),
  );
  assert.equal(hasPhotoplotDefinition(sourceRectRecord(), 0), true);
  const degenerate = sourceRectRecord();
  degenerate.writeInt32LE(-170000, 28);
  assert.equal(readPhotoplotOutline(degenerate, units, 0), undefined);
  assert.equal(readPhotoplotOutline(Buffer.concat([sourceRectRecord(), sourceRectRecord()]), units, 0), undefined);
});

test("Allegro Photoplot Outline requires a unique rectangle and exact reciprocal links", () => {
  const units = new AllegroUnits();
  // A missing backlink or a slightly displaced endpoint must not create a production dark background.
  const wrongOwner = sourceRectangle();
  wrongOwner.writeUInt32LE(0x41, first + 12);
  const openEnd = sourceRectangle();
  openEnd.writeInt32LE(-199, first + 3 * 40 + 36);
  const wrongTerminal = sourceRectangle();
  wrongTerminal.writeUInt32LE(0x101, first + 3 * 40 + 8);
  const duplicate = Buffer.concat([sourceRectangle(), sourceRectangle()]);
  for (const source of [wrongOwner, openEnd, wrongTerminal, duplicate]) {
    assert.equal(readPhotoplotOutline(source, units, 0), undefined);
  }
});

test("17.2 Photoplot Outline uses the shifted SHAPE first-segment and RECT corners", () => {
  const units = new AllegroUnits();
  const shape = Buffer.alloc(0x200);
  shape.writeUInt32LE(0x00140400, 0);
  shape.writeUInt32LE(0xfd070028, 0x100);
  shape.writeUInt32LE(shapeKey, 0x104);
  shape.writeUInt32LE(0x101, 0x128);
  const vertices = [[-100, -200], [300, -200], [300, 400], [-100, 400]];
  for (let i = 0; i < 4; i++) {
    const at = 0x150 + i * 44;
    const start = vertices[i]!;
    const end = vertices[(i + 1) % 4]!;
    shape.writeUInt32LE(0x15, at);
    shape.writeUInt32LE(0x101 + i, at + 4);
    shape.writeUInt32LE(i < 3 ? 0x102 + i : shapeKey, at + 8);
    shape.writeUInt32LE(shapeKey, at + 12);
    shape.writeInt32LE(start[0]!, at + 28);
    shape.writeInt32LE(start[1]!, at + 32);
    shape.writeInt32LE(end[0]!, at + 36);
    shape.writeInt32LE(end[1]!, at + 40);
  }
  const expected = [[-100, -200], [300, -200], [300, 400], [-100, 400], [-100, -200]];
  assert.deepEqual(
    readPhotoplotOutline(shape, units, 0x100)?.map((p) => [p.xMm, p.yMm]),
    expected.map(([x, y]) => [units.rawToMm(x!), units.rawToMm(y!)]),
  );

  const rect = Buffer.alloc(0x140);
  rect.writeUInt32LE(0x00140400, 0);
  rect.writeUInt32LE(0xfd070024, 0x100);
  rect.writeUInt32LE(0x40, 0x104);
  rect.writeInt32LE(-11804000, 0x118);
  rect.writeInt32LE(-6355000, 0x11c);
  rect.writeInt32LE(24705000, 0x120);
  rect.writeInt32LE(19754000, 0x124);
  assert.deepEqual(
    readPhotoplotOutline(rect, units, 0x100)?.map((p) => [p.xMm, p.yMm]),
    [[-11804000, -6355000], [-11804000, 19754000], [24705000, 19754000], [24705000, -6355000], [-11804000, -6355000]]
      .map(([x, y]) => [units.rawToMm(x!), units.rawToMm(y!)]),
  );
});

test("负片组外扩保持 RECT 原方向，溢出或 SHAPE 不调整", () => {
  const units = new AllegroUnits(), rect = sourceRectRecord();
  // 反向对角线用于检查扩边方向与闭合点，不依赖某一块板的实际边距。
  rect.writeInt32LE(120,20);
  rect.writeInt32LE(-80,28);
  const points = (b:Buffer,m:number) => readPhotoplotOutline(b,units,0,m)?.map(q=>[q.xMm,q.yMm]);
  assert.deepEqual(points(rect,17),[[137,-180017],[137,760017],[-97,760017],[-97,-180017],[137,-180017]]
    .map(([x,y])=>[units.rawToMm(x!),units.rawToMm(y!)]));
  // 任意一边越界，四边一起保留原坐标。
  assert.deepEqual(points(rect,2147483647),points(rect,0));
  // 由边链构成的 SHAPE 不采用 RECT 的外扩参数。
  assert.deepEqual(points(sourceRectangle(),17),points(sourceRectangle(),0));
});
