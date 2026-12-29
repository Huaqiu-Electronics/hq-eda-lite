import assert from "node:assert/strict";
import test from "node:test";
import { BoardEdit } from "../src/board/boardEdit.js";
import { buildEmptyHqpcbx } from "../src/kicad/skeleton.js";
import { emptyPt, type AllegroGfx } from "../src/allegro/types.js";
import { emptyStats, type WriteCtx } from "../src/allegro/write/context.js";
import { writeGfx } from "../src/allegro/write/gfx.js";
import { AllegroUnits, kAlgUnitMils, kAlgUnitMm } from "../src/allegro/units";
import { mmToStore } from "../src/allegro/layers";
import { readBoundaryRing, voidCircle } from "../src/allegro/ring16";
import { arcCenterDbu, padContourDbu, positionDbu } from "../src/allegro/write/position";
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

/** 经正式路径表核验独立制片的直线、闭合边与圆心，避免只测坐标函数。 */
function plotPaths(units: AllegroUnits, gfx: AllegroGfx[]) {
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  const src = { units, gfx } as WriteCtx["src"];
  writeGfx({edit,board:edit,src,copper:2,nets:{netIdByName:new Map()},stats:emptyStats()});
  return {paths:edit.rows("graphic_path"), segments:edit.rows("graphic_path_segment")};
}

test("独立制片的坐标保留微英寸半格方向，路径原点、首尾段与弧心一致", () => {
  const units = new AllegroUnits(kAlgUnitMils, 10000);
  const mm = (v: number) => units.rawToMm(v);
  // 2.5 和 7.5 微英寸在六位坐标字上分别取 2 和 8。互换符号仍保持相同规则。
  for (const onBottom of [false,true]) {
    const p = (x:number,y:number) => ({...emptyPt(),xMm:mm(x),yMm:mm(y)});
    const half = mm(25);
    const common = { layerIndex:0, use:"assembly" as const, onBottom, filmMember16:true,
      placedLine:true, widthMm:half, filled:false, closed:true };
    const {paths,segments} = plotPaths(units,[
      {...common,pts:[p(-75,-25),p(25,-25),
        {...p(75,25),isArc:true,cxMm:mm(25),cyMm:mm(25),radiusMm:mm(50)}]},
      {...common,pts:[p(-25,75)],radiusMm:half},
    ]);
    assert.equal(paths.length,2);
    assert.equal(segments.length,3);
    const [a,b,c] = segments;
    assert.deepEqual([paths[0]!.origin_x_mm,paths[0]!.origin_y_mm],["-191","-63"]);
    assert.deepEqual([a!.x1_mm,a!.y1_mm,a!.x2_mm,a!.y2_mm],["-191","-63","63","-63"]);
    assert.deepEqual([b!.x1_mm,b!.y1_mm,b!.cx_mm,b!.cy_mm,b!.radius_mm],["63","-63","63","63","127"]);
    assert.deepEqual([c!.x1_mm,c!.y1_mm,c!.x2_mm,c!.y2_mm],["191","63","-191","-63"]);
    // 线宽与圆径是尺寸，即使数值恰落在同一半格也不能走位置换算。
    assert.equal(paths[0]!.line_width_mm,String(mmToStore(half)));
    assert.deepEqual([paths[1]!.origin_x_mm,paths[1]!.origin_y_mm,paths[1]!.width_mm],["-63","191","127"]);
  }
});

test("普通路径、离网点与公制独立制片保持纳米舍入", () => {
  const mils = new AllegroUnits(kAlgUnitMils,10000);
  const metric = new AllegroUnits(kAlgUnitMm,10000);
  for (const [units,filmMember16,x] of [[mils,false,mils.rawToMm(25)],
    [mils,true,mils.rawToMm(25)+1e-8],[metric,true,metric.rawToMm(75)]] as const) {
    const {segments}=plotPaths(units,[{use:"assembly",layerIndex:0,placedLine:true,filmMember16,
      closed:false,filled:false,widthMm:0.15,pts:[{...emptyPt(),xMm:x},{...emptyPt(),yMm:1}]}]);
    assert.equal(segments.length,1);
    assert.equal(segments[0]!.x1_mm,String(mmToStore(x)));
  }
});

test("一微英寸源格的铜区圆心按 I/J 相对偏移量化，同一圆心可从两侧起弧", () => {
  const u = new AllegroUnits(kAlgUnitMils, 1000);
  // 半格时必须先换算两个英寸坐标再相减。只对绝对圆心取偶会丢失其中一条弧。
  for (const [start, center, word] of [
    [805553, 802699.5, 802700], [799846, 802699.5, 802699],
    [2314988, 2317810.5, 2317811], [2320633, 2317810.5, 2317811],
    [2163280, 2161874.5, 2161874],
    [3339824, 3339824.507282, 3339825], [1530000, 1537000.4985895, 1537000],
  ] as const) {
    for (const sign of [-1, 1]) {
      const from = u.rawToMm(sign * start);
      for (const mm of [u.rawToMm(sign * center), sign * center * u.rawToMm(1)]) {
        const nm = arcCenterDbu(u, from, mm);
        assert.equal(Math.round(nm / 25.4), sign * word);
        assert.ok(Math.abs(mm * 1e6 - nm) < 1);
      }
    }
  }
});

test("铜区相对圆心只消除一微英寸网格的二次舍入，离网起点、其他单位和整格保留原值", () => {
  for (const u of [new AllegroUnits(kAlgUnitMils, 1000), new AllegroUnits(kAlgUnitMils, 10000),
    new AllegroUnits(kAlgUnitMils, 100), new AllegroUnits(kAlgUnitMm, 1000)]) {
    for (const center of [0, 1234, -54321, 802699.5, 3339824.507282]) {
      const mm = u.rawToMm(center);
      const from = u.rawToMm(805553);
      // 非原生段（如整圆分段产生的辅助端点）不能被当作板上整格起点。
      assert.equal(arcCenterDbu(u, from + u.rawToMm(0.25), mm), positionDbu(u, mm));
      if (u.boardUnits !== kAlgUnitMils || u.unitsDiv !== 1000 || Number.isInteger(center)) {
        assert.equal(arcCenterDbu(u, from, mm), positionDbu(u, mm));
      }
    }
  }
});
