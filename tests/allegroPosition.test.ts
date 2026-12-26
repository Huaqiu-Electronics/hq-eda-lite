import assert from "node:assert/strict";
import test from "node:test";
import { AllegroUnits, kAlgUnitMils, kAlgUnitMm } from "../src/allegro/units";
import { mmToStore } from "../src/allegro/layers";
import { readBoundaryRing, voidCircle } from "../src/allegro/ring16";
import { padContourDbu, positionDbu } from "../src/allegro/write/position";
import { allegroRectHole } from "../src/export/gerbvPourApertures";

test("整圆两个非轴向端点在半格处共享横坐标，保留圆心、半径和描边", () => {
  for (const cx of [1.838503,-10.167442]) {
    const pts = voidCircle(cx,0,0.265151,0.0254);
    assert.equal(pts[1]!.xMm, cx-0.265151/2);
    assert.equal(pts[1]!.xMm, pts[2]!.xMm);
    assert.equal(pts[1]!.yMm, -pts[2]!.yMm);
    assert.deepEqual(pts[3],pts[0]);
    assert.ok(pts.every(p => p.isArc && p.cxMm === cx && p.radiusMm === 0.265151 && p.widthMm === 0.0254));
  }
});

test("永久整圆与 ACTUAL 的同一源圆心在半 DBU 处得到相同的三弧端点", () => {
  const units = new AllegroUnits(kAlgUnitMils,1000);
  const b = Buffer.alloc(96);
  const x = 2672900, y = 3658400, r = 13865;
  [1,11,12,12,0,0,x+r,y,x+r,y].forEach((v,i) => b.writeUInt32LE(v,4*i));
  // Native16 的双精度字段按高字在前、字内小端保存。
  [x,y,r].forEach((v,i) => {
    const pair = Buffer.alloc(8);
    pair.writeDoubleLE(v);
    b.writeUInt32LE(pair.readUInt32LE(4),40+i*8);
    b.writeUInt32LE(pair.readUInt32LE(0),44+i*8);
  });
  const base = readBoundaryRing(b,units,new Map([[11,0]]),12,11,"void",0);
  const actual = voidCircle(x*units.rawToMm(1),y*units.rawToMm(1),units.rawToMm(r),0);
  assert.deepEqual(base, actual);
});

test("local pad contour coordinates round half DBU away from zero", () => {
  // 镜像前后的局部端点应完全对称。半 DBU 两侧不能被容差吸到同一边。
  for (const sign of [-1,1]) {
    assert.equal(padContourDbu(sign * 0.3769995), sign * 377000);
    assert.equal(padContourDbu(sign * (0.3769995 - Number.EPSILON)), sign * 376999);
    assert.equal(padContourDbu(sign * (0.3769995 + Number.EPSILON)), sign * 377000);
    assert.equal(padContourDbu(sign * 0.0000005), sign);
  }
  assert.equal(padContourDbu(-0.0000004), 0);
});

test("mil positions round-trip through integer nm and retain the original six-place inch word", () => {
  const units = new AllegroUnits(kAlgUnitMils, 10000);
  for (let raw = -1000; raw <= 1000; raw++) {
    const x = positionDbu(units, units.rawToMm(raw));
    assert.equal(units.mmToRaw(x / 1e6), raw);
    // Only an exact half word can need the other adjacent nm (at most 0.9 nm away).
    const residual = Math.abs(50 * x - raw * 127);
    assert.ok(residual <= (Math.abs(raw % 10) === 5 ? 45 : 25));
    const word = raw / units.unitsDiv * 0.001 * 1e6;
    const lower = Math.floor(word);
    const expected = word - lower === 0.5 && lower % 2 === 0 ? lower : Math.round(word);
    assert.ok(Math.round(x / 25.4) === expected);
  }
});

test("pin, trace and void centres agree for both native coordinate conversion orders", () => {
  const units = new AllegroUnits(kAlgUnitMils, 10000);
  // Include both ties to even and a mil-to-inch conversion just above a tie.
  for (const [raw, nm] of [[25, 63], [75, 191], [28759095, 73048102],
    [11814565, 30008996], [20001575, 50804001], [6107875, 15514003]] as const) {
    for (const sign of [-1, 1]) {
      assert.equal(positionDbu(units, units.rawToMm(sign * raw)), sign * nm);
      assert.equal(positionDbu(units, sign * raw * units.rawToMm(1)), sign * nm);
    }
  }
});

test("off-grid positions and metric snapshots retain their ordinary DBU rounding", () => {
  const mils = new AllegroUnits(kAlgUnitMils, 10000);
  const metric = new AllegroUnits(kAlgUnitMm, 10000);
  const half = mils.rawToMm(25);
  // A quarter-turn can leave a floating-point residual, while its exact source sum remains integral.
  assert.equal(positionDbu(mils, half + Number.EPSILON, true), 63);
  for (const delta of [-1e-8, 1e-8]) {
    assert.equal(positionDbu(mils, half + delta), mmToStore(half + delta));
  }
  for (let raw = 1; raw < 1000; raw++) {
    assert.equal(positionDbu(metric, metric.rawToMm(raw)), raw * 100);
  }
});

test("a rectangular VOID requires four connected perpendicular sides, independent of size", () => {
  // Neither the aperture width nor the aspect ratio identifies a rectangle.
  for (const w of [30000, 24500000]) {
    const points = [[0,0],[w,0],[w,2000000],[0,2000000]];
    const edges = points.map(([x1,y1],i) => {
      const [x2,y2] = points[(i + 1) % points.length]!;
      return { st: 1, x1,y1,x2,y2 };
    });
    assert.deepEqual(allegroRectHole(edges), { shape: "rect", x: w/2e6, y: 1, w: w/1e6, h: 2 });
    const gap = edges.map(s => ({...s}));
    gap[2]!.y2++;
    assert.equal(allegroRectHole(gap), null);
    // Even a one-DBU slope is a different source shape.
    gap[3]!.y1++;
    assert.equal(allegroRectHole(gap), null);
  }
});
