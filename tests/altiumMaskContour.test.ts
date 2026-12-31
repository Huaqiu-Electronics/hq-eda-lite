import assert from "node:assert/strict";
import test from "node:test";
import { emptyAltiumBoard, type AltiumPt } from "../src/altium/types";
import { parseAltiumRegions } from "../src/altium/areaScan";
import { commitAsciiRegion } from "../src/altium/asciiRegion";
import { fillAltiumSheet } from "../src/altium/primScan";
import { maskEdgeSweep, offsetLinearMaskRegion, splitMaskBridge } from "../src/altium/write/regionMask";
import { maskContour } from "../src/altium/write/maskContour";
import { pushAltiumToBoard } from "../src/altium/write/push";
import { BoardEdit } from "../src/board/boardEdit";
import { buildEmptyHqpcbx } from "../src/kicad/skeleton";

test("board cutout vertices retain AU precision for both ASCII coordinate forms", () => {
  for (const [x, y] of [["VX", "VY"], ["LOCATION.X", "LOCATION.Y"]] as const) {
    const props = new Map([["ISBOARDCUTOUT", "TRUE"], ["LAYER", "KEEPOUT"], ["KEEPOUT", "TRUE"]]);
    for (const [index, [a, b]] of [["1.0001", "2.0002"], ["10", "2.0002"], ["10", "12"]].entries()) {
      props.set(x + index, a + "mil");
      props.set(y + index, b + "mil");
    }
    const { regions } = emptyAltiumBoard();
    assert.ok(commitAsciiRegion(props, [], regions, { maxMidIdx: 0, hasBottom: false }));
    const first = regions[0]!.pts[0]!;
    assert.equal(first.xMm, 1.0001 * 0.0254);
    assert.equal(first.yMm, 2.0002 * 0.0254);
  }
});

function point(xMm: number, yMm: number, radiusMm = 0, clockwise = false): AltiumPt {
  return {xMm, yMm, isArc: radiusMm > 0, cxMm: 0, cyMm: 0, radiusMm, clockwise};
}

test("mask arc resolution bounds tangent and inscribed error independently of winding", () => {
  const {sheet} = emptyAltiumBoard();
  // 该分辨率在四段圆弧的内接弓高与外切超高之间，凸侧需用下一组四段。
  const resolution = 0.0194;
  for (const cw of [true, false]) {
    const pts = cw ? [point(0, 1), point(1, 0, 1, true), point(0, 0)]
                   : [point(1, 0), point(0, 1, 1), point(0, 0)];
    const outer = maskContour(pts, resolution, sheet);
    const inner = maskContour(pts, resolution, sheet, true);
    assert.equal(outer.length, 3 + 8);
    assert.equal(inner.length, 3 + 4);
    const r = (p: AltiumPt) => Math.hypot(p.xMm, p.yMm);
    for (const p of outer.slice(1, -2)) assert.ok(Math.abs(r(p) - 1/Math.cos(Math.PI/32)) < 1e-12);
    for (const p of inner.slice(1, -2)) assert.ok(Math.abs(r(p) - 1) < 1e-12);
    assert.equal(pts[1]!.isArc, true);
    assert.equal(maskContour(pts, 0, sheet), pts);
  }
});

test("two semicircles have non-zero area with both implicit and explicit closure", () => {
  const {sheet} = emptyAltiumBoard();
  // 两个半圆的鞋带面积为零，只有弓形面积能确定材料侧。
  const implicit = [point(1, 0, 1), point(-1, 0, 1)];
  const explicit = [point(1, 0), ...implicit.slice(1), implicit[0]!];
  const ring = maskContour(implicit, 0.02, sheet);
  assert.equal(ring.length, 18);
  assert.ok(ring.every(p => !p.isArc));
  const closed = maskContour(explicit, 0.02, sheet);
  assert.deepEqual(closed.slice(1), [...ring.slice(9), ...ring.slice(0, 9)]);
});

test("ASCII mask regions retain one-AU seams and the final arc back to vertex zero", () => {
  const src = emptyAltiumBoard();
  // 以短接缝结束直边，闭合弧从顶端顺时针回到右端。
  const props = new Map(Object.entries({
    LAYER: "TOPPASTE", KIND: "0", ISSHAPEBASED: "TRUE", ARCRESOLUTION: "0.5mil",
    MAINCONTOURVERTEXCOUNT: "4", KIND0: "0", VX0: "40mil", VY0: "0mil",
    KIND1: "0", VX1: "0mil", VY1: "0mil", KIND2: "0", VX2: "0mil", VY2: "39.9999mil",
    KIND3: "1", VX3: "0mil", VY3: "40mil", CX3: "0mil", CY3: "0mil",
    R3: "40mil", SA3: "0", EA3: "90",
  }));
  assert.ok(commitAsciiRegion(props, [], src.regions, {maxMidIdx: 0, hasBottom: false}));
  const pts = src.regions[0]!.pts;
  assert.equal(pts.length, 4);
  assert.ok(pts[0]!.isArc && pts[0]!.clockwise);
  assert.ok(Math.abs(pts[3]!.yMm - pts[2]!.yMm - 0.00000254) < 1e-12);
  // 实际制造轮廓仅通过结构化区域边落库。
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(src, edit);
  const board = new BoardEdit(edit.serialize());
  const edges = board.rows("area_figure_segment");
  assert.equal(edges.length, 12);
  assert.ok(edges.every(e => e.segment_type === "1"));
  assert.equal(board.rows("copper_pour").length, 0);
});

test("straight mask regions and their holes use the same relative plot grid as arc endpoints", () => {
  const {sheet} = emptyAltiumBoard();
  sheet.xMm = sheet.yMm = 30;
  sheet.originAu = {x:11811024,y:11811024};
  // 以 AU 表达原点，毫米表示会多出纳米级余量。不能按轮廓是否含弧切换精度。
  const x = 41840552 * 0.0254 / 10000, y = 35295276 * 0.0254 / 10000;
  const ring = [point(x,y),point(x+1,y),point(x+1,y+1)];
  for (const hole of [false,true]) {
    const out = maskContour(ring,0,sheet,hole);
    assert.equal(out.length,3);
    assert.equal(out[0]!.xMm,106.275);
    assert.equal(out[0]!.yMm,89.65);
    assert.equal(ring[0]!.xMm,x);
  }
});

test("ASCII straight mask vertices retain AU precision until the origin is subtracted", () => {
  const src = emptyAltiumBoard();
  src.sheet = {valid: true, xMm: 25.4, yMm: 25.4, widthMm: 100, heightMm: 70,
    originAu: {x: 10000000, y: 10000000}};
  // 无弧的 ShapeBased 主环也需要保留源精度，否则平移会保留微小的边界偏移。
  const props = new Map(Object.entries({
    LAYER: "TOPSOLDER", KIND: "0", ISSHAPEBASED: "TRUE", MAINCONTOURVERTEXCOUNT: "3",
    KIND0: "0", VX0: "2075.7872mil", VY0: "4261.1738mil",
    KIND1: "0", VX1: "2075.7872mil", VY1: "4400mil",
    KIND2: "0", VX2: "2100mil", VY2: "4261.1738mil",
  }));
  assert.ok(commitAsciiRegion(props, [], src.regions, {maxMidIdx: 0, hasBottom: false}));
  const pts = src.regions[0]!.pts;
  const original = structuredClone(pts);
  const result = maskContour(pts, 0, src.sheet);
  assert.deepEqual(pts, original);
  assert.equal(Math.round(pts[0]!.xMm / 0.00000254), 20757872);
  assert.equal(Math.round(pts[0]!.yMm / 0.00000254), 42611738);
  assert.deepEqual(result[0], point(25.4 + 27.32499, 25.4 + 82.83381));
  assert.equal(result[2]!.yMm, result[0]!.yMm);
  // 缺失设计原点的文档不做位置推断。
  assert.equal(maskContour(pts, 0, emptyAltiumBoard().sheet), pts);
});

test("binary and ASCII use SA/EA independently of a one-AU seam offset", () => {
  const board = emptyAltiumBoard();
  // 入口比理想圆上的零度点高一个 AU，圆心和半径仍是精确整数。
  const props = new Map(Object.entries({
    LAYER: "TOPPASTE", KIND: "0", ISSHAPEBASED: "TRUE", MAINCONTOURVERTEXCOUNT: "3",
    ARCRESOLUTION: "0.5mil", KIND0: "1", CX0: "100mil", CY0: "100mil", R0: "40mil",
    SA0: "0", EA0: "90", VX0: "140mil", VY0: "100.0001mil",
    KIND1: "0", VX1: "100mil", VY1: "140mil", KIND2: "0", VX2: "100mil", VY2: "100mil",
  }));
  assert.ok(commitAsciiRegion(props, [], board.regions, {maxMidIdx: 0, hasBottom: false}));
  // ShapeBasedRegions6 主环另带一个闭点。角度以小端 double 表示。
  const attrs = Buffer.from("|KIND=0|ARCRESOLUTION=0.5mil|ISSHAPEBASED=TRUE|\0");
  const buf = Buffer.alloc(5 + 22 + attrs.length + 4 + 4 * 37);
  buf[0] = 11;
  buf.writeUInt32LE(buf.length - 5, 1);
  const body = buf.subarray(5);
  body[0] = 35;
  body.fill(0xff, 3, 9);
  body.writeUInt32LE(attrs.length, 18);
  attrs.copy(body, 22);
  body.writeUInt32LE(3, 22 + attrs.length);
  const vertices = body.subarray(26 + attrs.length);
  vertices[0] = 1;
  vertices.writeInt32LE(1000000, 9);
  vertices.writeInt32LE(1000000, 13);
  vertices.writeInt32LE(400000, 17);
  vertices.writeDoubleLE(90, 29);
  const xy = [[1400000, 1000001], [1000000, 1400000], [1000000, 1000000], [1400000, 1000001]];
  xy.forEach(([x,y], i) => {
    vertices.writeInt32LE(x!, 37*i + 1);
    vertices.writeInt32LE(y!, 37*i + 5);
  });
  parseAltiumRegions(buf, [], true, true, board.regions, []);
  assert.equal(board.regions.length, 2);
  // 八个半步点按外切半径求出，再对绝对坐标截断到 AU。入口保持原样。
  for (const region of board.regions) {
    const ring = maskContour(region.pts, region.arcResolutionMm!, board.sheet);
    const raw = ring.slice(0, 9).map(p => [p.xMm, p.yMm].map(x => Math.round(x / 0.00000254)));
    assert.deepEqual(raw, [
      [1400000, 1000001], [1400000, 1039396], [1384628, 1116675], [1354475, 1189471],
      [1310700, 1254985], [1254985, 1310700], [1189471, 1354475], [1116675, 1384628], [1039396, 1400000],
    ]);
  }
});

test("zero expansion uses the copper boundary, with native copper arcs and plotted mask segments", () => {
  const src = emptyAltiumBoard();
  // 原点与圆心相差半格。先量化绝对坐标会把圆心和两个端点一起移到错误的格点。
  fillAltiumSheet(new Map([["ORIGINX","500.0001mil"],["ORIGINY","700.0001mil"]]),src.sheet);
  const props = new Map(Object.entries({
    LAYER: "TOP", KIND: "0", ISSHAPEBASED: "TRUE", MAINCONTOURVERTEXCOUNT: "3",
    ARCRESOLUTION: "0.1mil", KIND0: "1", CX0: "500.0251mil", CY0: "700.0251mil", R0: "40mil",
    SA0: "0", EA0: "90", VX0: "540.0251mil", VY0: "700.0251mil",
    KIND1: "0", VX1: "500.0251mil", VY1: "740.0251mil",
    KIND2: "0", VX2: "500.0251mil", VY2: "700.0251mil",
    SOLDERMASKEXPANSIONMODE: "Manual", SOLDERMASKEXPANSION_MANUAL: "0mil",
  }));
  assert.ok(commitAsciiRegion(props, [], src.regions, {maxMidIdx: 0, hasBottom: false}));
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(src, edit);
  const board = new BoardEdit(edit.serialize());
  const arcs = board.rows("copper_pour_segment").filter(s => s.segment_type === "2");
  assert.equal(arcs.length, 2);
  assert.deepEqual(arcs.map(a => [a.cx, a.cy, a.radius]), [
    ["12700638", "17780638", "1016000"], ["12700640", "17780640", "1016000"],
  ]);
  // 90 度弧按 0.1mil 弓高分为 12 段，保留三个源接缝且不在阻焊层重复绘弧。
  const mask = board.rows("area_figure_segment");
  assert.equal(mask.length, 15);
  assert.ok(mask.every(e => e.segment_type === "1"));
});

test("linear mask offsets intersect the two incident edges at a reflex vertex", () => {
  // L 形外环有五个凸角和一个凹角，重复闭合点不能产生额外圆角。
  const ring = [point(0,0), point(4,0), point(4,1), point(1,1), point(1,3), point(0,3), point(0,0)];
  const gap = 0.1;
  const radius = gap / Math.cos(Math.PI / 16);
  for (const input of [ring, [...ring].reverse()]) {
    const outline = offsetLinearMaskRegion(input, gap, 0.04)!;
    assert.equal(outline.length, 5 * 5 + 1);
    assert.equal(outline.filter(p => Math.abs(p.xMm - 1 - radius) < 1e-12 &&
      Math.abs(p.yMm - 1 - radius) < 1e-12).length, 1);
  }
  // 外扩已经封闭槽口，不能写入自相交的单环。
  const slot = [point(0,0), point(3,0), point(3,3), point(2,3), point(2,1),
    point(1.9,1), point(1.9,3), point(0,3)];
  assert.equal(offsetLinearMaskRegion(slot, gap, 0.04), undefined);
});

test("closed slots retain both tangent caps and every edge on the native mask layer", () => {
  const gap = 0.1, resolution = 0.04;
  const slot = [point(0,0), point(3,0), point(3,3), point(2,3), point(2,1),
    point(1.9,1), point(1.9,3), point(0,3)];
  const cap = maskEdgeSweep(slot[0]!, slot[1]!, gap, resolution)!;
  // 每个半圆八段，弦的中点到端点的距离恰为外扩量。
  assert.equal(cap.length, 18);
  for (let i = 0; i < 8; i++) {
    const a = cap[i]!, b = cap[i + 1]!;
    assert.ok(Math.abs(Math.hypot(a.xMm + b.xMm, a.yMm + b.yMm) / 2 - gap) < 1e-12);
  }
  assert.equal(maskEdgeSweep(slot[0]!, slot[0]!, gap, resolution), undefined);
  assert.equal(maskEdgeSweep(slot[0]!, slot[1]!, gap, 0), undefined);
  const src = emptyAltiumBoard();
  src.regions.push({
    name: "", netName: "", altiumLayer: 32, kind: 0, polyIndex: -1, keepout: false,
    boardCutout: false, pts: slot, holes: [], arcResolutionMm: resolution,
    solderMaskExpMode: 2, solderMaskExpMm: gap, pasteMaskExpMode: 0,
  });
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(src, edit);
  const saved = new BoardEdit(edit.serialize());
  const faces = saved.rows("area_figure").filter(r => r.figure_name?.startsWith("altium_mask_edge_"));
  assert.equal(faces.length, slot.length);
  assert.ok(faces.every(r => r.is_filled === "1" && !r.raw_geom_json));
});

test("an open reflex arc stays part of one contour after solder expansion", () => {
  const src = emptyAltiumBoard();
  const x = Math.sqrt(3);
  // 300 度内凹弧两端各连一条直边，右侧有开口。源图形没有内环。
  const pts = [point(-3,3), point(3,3), point(3,1), point(x,1),
    point(x,-1,2), point(3,-1), point(3,-3), point(-3,-3), point(-3,3)];
  src.regions.push({
    name: "", netName: "", altiumLayer: 1, kind: 0, polyIndex: -1, keepout: false,
    boardCutout: false, pts, holes: [], arcResolutionMm: 0.0127,
    solderMaskExpMode: 2, solderMaskExpMm: 0.05,
  });
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(src, edit);
  const saved = new BoardEdit(edit.serialize());
  assert.deepEqual(saved.rows("area_figure_contour").map(c => c.contour_type), ["1"]);
  const edges = saved.rows("area_figure_segment");
  // 穿过圆心的水平线只与左边框和凹弧交叉，右边没有封闭开口的边。
  const crossings = edges.filter(e => (Number(e.y1) > 0) !== (Number(e.y2) > 0));
  assert.equal(crossings.length, 2);
  assert.ok(crossings.every(e => Number(e.x1) < 0 && Number(e.x2) < 0));
  assert.ok(crossings.some(e => Number(e.x1) < -3000000));
  assert.ok(crossings.some(e => Number(e.x1) > -2000000));
});

test("a manual mask exposure cannot suppress a partially overlapping copper fill opening", () => {
  const src = emptyAltiumBoard();
  const fill = { x1Mm: 1, y1Mm: 2, x2Mm: 3, y2Mm: 4, angleDeg: 0, keepout: false, netName: "" };
  // 手画阻焊窗只盖住左下角。自动开窗仍保留整条右边界及手动外扩。
  src.fills.push({ ...fill, altiumLayer: 37, x2Mm: 1.5, y2Mm: 2.5 });
  src.fills.push({ ...fill, altiumLayer: 1, solderMaskExpMode: 2, solderMaskExpMm: 0.1 });
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  pushAltiumToBoard(src, edit);
  const saved = new BoardEdit(edit.serialize());
  const xs = saved.rows("area_figure_segment").map(e => Number(e.x1));
  assert.ok(xs.includes(1500000));
  assert.ok(xs.includes(3100000));
});

test("both overlays put independent region outlines and holes on the sheet-relative plot grid", () => {
  for (const altiumLayer of [33, 34]) {
    const src = emptyAltiumBoard();
    // 25.4 mm 图纸原点。距目标网格一个 AU 的边界应落在同一刻度。
    src.sheet = { ...src.sheet, valid: true, xMm: 25.4, yMm: 25.4, originAu: { x: 10000000, y: 10000000 } };
    const box = (lo: number, hi: number) => [
      point(lo,lo), point(hi,lo), point(hi,hi), point(lo,hi),
    ];
    src.regions.push({
      name: "", netName: "", altiumLayer, kind: 0, polyIndex: -1, keepout: false, boardCutout: false,
      pts: box(26.89999954, 29.000002), holes: [box(27.09999914, 28.799998)],
    });
    const edit = new BoardEdit(buildEmptyHqpcbx(2));
    pushAltiumToBoard(src, edit);
    const saved = new BoardEdit(edit.serialize());
    assert.equal(saved.rows("area_figure_contour").length, 2);
    const edges = saved.rows("area_figure_segment");
    for (const axis of ["x1", "y1"]) {
      assert.deepEqual(new Set(edges.map(e => Number(e[axis]))), new Set([26900000, 27100000, 28800000, 29000000]));
    }
  }
});

test("mask islands on both faces share the ACTUAL grid without sharing holes", () => {
  for (const altiumLayer of [37, 38]) {
    const src = emptyAltiumBoard();
    src.sheet = { ...src.sheet, valid: true, xMm: 25.4, yMm: 25.4, originAu: { x: 10000000, y: 10000000 } };
    const box = (lo: number, hi: number) => [point(lo,lo), point(hi,lo), point(hi,hi), point(lo,hi)];
    const base = { altiumLayer, netName: "", name: "", holes: [], pts: box(25.4, 40) };
    const common = { ...base, kind: 0, polyIndex: 0, keepout: false, boardCutout: false };
    // 设计边界不能覆盖实际岛。第一个岛的内孔不能落到第二个岛上。
    src.polys.push({ ...base, islands: [
      { ...common, pts: box(26.89999954, 29.000002), holes: [box(27.09999914, 28.799998)] },
      { ...common, pts: box(31.499999, 32.000002) },
    ] });
    const edit = new BoardEdit(buildEmptyHqpcbx(2));
    pushAltiumToBoard(src, edit);
    const saved = new BoardEdit(edit.serialize());
    assert.equal(saved.rows("area_figure").length, 2);
    const contours = saved.rows("area_figure_contour");
    assert.deepEqual(contours.map(c => c.contour_type), ["1","2","1"]);
    assert.equal(contours[0]!.area_figure_id, contours[1]!.area_figure_id);
    assert.notEqual(contours[0]!.area_figure_id, contours[2]!.area_figure_id);
    const xs = saved.rows("area_figure_segment").map(e => Number(e.x1));
    assert.deepEqual(new Set(xs), new Set([26900000,27100000,28800000,29000000,31500000,32000000]));
  }
});

test("only an exact retraced connector to an enclosed opposite ring makes a mask hole", () => {
  const outer = [point(0,0), point(10,0), point(10,10), point(0,10)];
  const hole = [point(2,2), point(2,4), point(4,4), point(4,2)];
  // 旋转起始点后切口可能跨过闭合接缝，两种记录方向表示同一组环。
  const ring = [...outer, outer[0]!, ...hole, hole[0]!];
  for (const pts of [ring, [...ring].reverse()]) {
    for (let i = 0; i < pts.length; ++i) {
      const rotated = pts.slice(i).concat(pts.slice(0,i));
      const split = splitMaskBridge(rotated, r => r);
      assert.equal(split?.boundary.length, 4);
      assert.equal(split?.hole.length, 4);
    }
  }
  // 相差一个 AU 的槽口、同向环和外部的另一个岛都不能按孔扣除。
  assert.equal(splitMaskBridge([...ring.slice(0,-1), point(2,2.00000254)], r => r), undefined);
  for (const other of [[...hole].reverse(), hole.map(p => point(p.xMm+20, p.yMm))]) {
    assert.equal(splitMaskBridge([...outer,outer[0]!,...other,other[0]!], r => r), undefined);
  }
});

test("a two-edge ShapeBased contour keeps both the outgoing and closing arcs", () => {
  for (const kinds of ["10", "01", "11", "00"]) {
    const board = emptyAltiumBoard();
    const props = new Map(Object.entries({
      LAYER: "TOPPASTE", KIND: "0", ISSHAPEBASED: "TRUE", MAINCONTOURVERTEXCOUNT: "2",
      VX0: "-40mil", VY0: "0mil", KIND0: kinds[0]!, CX0: "0mil", CY0: "0mil",
      R0: "40mil", SA0: "180", EA0: "360",
      VX1: "40mil", VY1: "0mil", KIND1: kinds[1]!, CX1: "0mil", CY1: "0mil",
      R1: "40mil", SA1: "0", EA1: "180", ARCRESOLUTION: "0.5mil",
    }));
    const ok = commitAsciiRegion(props, [], board.regions, {maxMidIdx: 0, hasBottom: false});
    assert.equal(ok, kinds !== "00");
    if (!ok) continue;
    const pts = board.regions[0]!.pts;
    assert.deepEqual(pts.map(p => p.isArc), [false, kinds[0] === "1", kinds[1] === "1"]);
    assert.equal(pts[0]!.xMm, pts[2]!.xMm);
    const edit = new BoardEdit(buildEmptyHqpcbx(2));
    pushAltiumToBoard(board, edit);
    const saved = new BoardEdit(edit.serialize());
    // 只有弧覆盖的半面应有非零纵坐标，闭合边不能退化成两条重合直线。
    const ys = saved.rows("area_figure_segment").map(s => Number(s.y1));
    assert.equal(ys.some(y => y < 0), kinds[0] === "1");
    assert.equal(ys.some(y => y > 0), kinds[1] === "1");
  }
});
