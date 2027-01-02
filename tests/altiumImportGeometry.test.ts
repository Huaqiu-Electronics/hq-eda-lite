import assert from "node:assert/strict";
import test from "node:test";
import { BoardEdit } from "../src/board/boardEdit";
import { buildEmptyHqpcbx } from "../src/kicad/skeleton";
import { emptyAltiumBoard, type AltiumBoard } from "../src/altium/types";
import { strokeSegs } from "../src/export/gerbvShapeGeometry";
import type { GerbvImage } from "../src/export/gerbvNative";
import { customPadMasks } from "../src/altium/padMaskLayers";
import { parseAltiumPads } from "../src/altium/primScan";
import { commitAsciiPad } from "../src/altium/asciiPrim";
import { boardOutlineFromProps } from "../src/altium/asciiRegion";
import { pushAltiumToBoard } from "../src/altium/write/push";

// 重新解析持久化结果，覆盖各表的默认值压缩和 ID 引用。
function roundTrip(src: AltiumBoard) {
  const board = new BoardEdit(buildEmptyHqpcbx(Math.max(2, src.copperCount || 2)));
  pushAltiumToBoard(src, board);
  return new BoardEdit(board.serialize());
}

test("via stacks retain distinct diameters on the same span in either input order", () => {
  for (const diameters of [[0.44999, 0.45], [0.45, 0.44999]]) {
    const src = emptyAltiumBoard();
    // 尺寸相同才可复用。再单独改变顶层盘径，检查分层尺寸也参与栈身份。
    for (const [sizeMm, top] of [[diameters[0]!, 0], [diameters[1]!, 0],
      [diameters[0]!, 0], [0.5, 0.40001], [0.5, 0.40002]] as const) {
      src.vias.push({ xMm: src.vias.length + 1, yMm: 1, drillMm: 0.2, sizeMm,
        layerSizeMm: top ? [top, sizeMm] : undefined, netName: "",
        tentTop: false, tentBot: false, solderExpMm: 0, solderFromRule: false });
    }
    const result = roundTrip(src);
    // 主键不同仍可能写出同一盘径，须同时检查顶层焊盘几何（纳米）。
    const values = result.rows("pad_geometry")
      .filter(r => r.layer_scope === "Begin" && r.pad_use_type === "1")
      .map(r => Number(r.diameter_mm)).sort((a, b) => a - b);
    assert.deepEqual(values, [400010, 400020, 449990, 450000]);
    const ids = result.rows("via").map(v => v.padstackdef_id);
    assert.equal(ids.length, 5);
    assert.equal(ids[0], ids[2]);
    assert.equal(new Set(ids).size, 4);
  }
});

test("Board VX retains the source semicircle sweep with no mechanical drawing", () => {
  // 入口在左，SA→EA 的逆序是上半圆。两个端点本身不足以恢复弧向。
  const outline = boardOutlineFromProps(new Map(Object.entries({
    KIND0: "0", VX0: "0mil", VY0: "0mil", KIND1: "1", VX1: "0mil", VY1: "100mil",
    CX1: "100mil", CY1: "100mil", R1: "100mil", SA1: "0", EA1: "180",
    KIND2: "0", VX2: "200mil", VY2: "100mil", KIND3: "0", VX3: "200mil", VY3: "0mil",
  })));
  assert.ok(outline);
  const arcs = outline.pts.filter(pt => pt.isArc);
  assert.equal(arcs.length, 1);
  assert.equal(arcs[0]!.clockwise, true);
  assert.equal(arcs[0]!.radiusMm, 2.54);
});

test("free mask cutouts never add a solid opening or a synthetic board field", () => {
  const rect = (x: number, w: number) => [[x, 0], [x+w, 0], [x+w, w], [x, w]]
    .map(([xMm, yMm]) => ({xMm: xMm!, yMm: yMm!, isArc: false, clockwise: false,
      radiusMm: 0, cxMm: 0, cyMm: 0}));
  // 小挖空和大挖空共享同一语义，实际岛的孔仅属于相应的外环。
  for (const w of [1, 9]) {
    const src = emptyAltiumBoard();
    const free = {name: "cut", kind: 1, netName: "", boardCutout: false, keepout: false,
      polyIndex: -1, compIndex: -1, altiumLayer: 37, pts: rect(0, w), holes: []};
    src.regions.push(free, {...free, name: "BoardOutline", boardCutout: true,
      kind: 0, altiumLayer: 74, pts: rect(0, 10)});
    src.polys.push({name: "mask", netName: "", altiumLayer: 37, pts: rect(0, 10), holes: [],
      islands: [0, 6].map(x => ({...free, kind: 0, name: "island", polyIndex: 0,
        pts: rect(x, 4), holes: [rect(x+1, 1).map(p => ({...p, yMm: p.yMm+1}))]}))});
    const result = roundTrip(src);
    const areas = result.rows("area_figure");
    const islands = areas.filter(r => r.figure_name === "island");
    assert.equal(islands.length, 2);
    assert.ok(!areas.some(r => r.figure_name === "cut" || r.figure_name?.startsWith("altium_soldermask_edge")));
    // 单看全板的孔总数无法发现两个孔都挂到同一个岛上的错误。
    for (const island of islands) {
      const rings = result.rows("area_figure_contour").filter(c => c.area_figure_id === island.id);
      assert.deepEqual(rings.map(c => c.contour_type), ["1", "2"]);
    }
  }
});

test("direct, relief and isolated vias retain separate plane geometry after import", () => {
  const src = emptyAltiumBoard();
  src.copperCount = 4;
  // 第二内电层在物理栈里排在第一内电层之前。CPL 的最低位仍指 Plane1。
  src.stack.copper = [1, 40, 39, 32].map(altiumIndex => ({
    altiumIndex, name: String(altiumIndex), isPlane: altiumIndex >= 39,
  }));
  for (const style of ["direct", "relief", "noconnect"] as const) {
    src.vias.push({xMm: src.vias.length + 1, yMm: 1, drillMm: 0.2, sizeMm: 0.5,
      netName: "GND", tentTop: false, tentBot: false, solderFromRule: false, solderExpMm: 0,
      planeContact: {slots: 1, style, clearance: 0.15, expansion: 0.1, air: 0.1,
        width: 0.1, entries: 4}});
  }
  const result = roundTrip(src);
  assert.equal(new Set(result.rows("via").map(v => v.padstackdef_id)).size, 3);
  // Plane2 的连接位均为零。Plane1 依次得到直连、四辐热隔离和普通避空。
  const openings = result.rows("pad_geometry").filter(r => ["3", "4"].includes(r.pad_use_type));
  const widths = (scope: string) => openings.filter(r => r.layer_scope === scope)
    .map(r => Number(r.width_mm || 0)).sort((a,b) => a-b);
  assert.deepEqual(widths("Inner_1"), [500000, 500000, 500000]);
  assert.deepEqual(widths("Inner_2"), [0, 500000, 600000]);
  const thermal = openings.find(r => r.pad_use_type === "4");
  assert.ok(thermal);
  const rings = result.rows("pad_geometry_contour").filter(c => c.pad_geometry_id === thermal.id);
  assert.equal(rings.length, 4);
  // 每瓣由一对反向圆弧和两条径向边闭合，绝不能把相邻瓣连成整圆。
  for (const ring of rings) {
    const edges = result.rows("pad_geometry_contour_segment").filter(s => s.contour_id === ring.id);
    assert.deepEqual(edges.map(s => s.segment_type), ["2", "1", "2", "1"]);
    assert.deepEqual(edges.filter(s => s.segment_type === "2").map(s => Number(s.clockwise || 0)), [0, 1]);
    edges.forEach((edge, i) => {
      const next = edges[(i+1) % edges.length]!;
      assert.deepEqual([edge.x2, edge.y2], [next.x1, next.y1]);
    });
  }
});

test("explicit board arc loops survive storage as one directed edge", () => {
  for (const reverse of [false, true]) {
    const props = new Map(Object.entries({
      VX0: "0mil", VY0: "0mil", VX1: "100mil", VY1: "100mil", KIND1: "1",
      CX1: "0mil", CY1: "100mil", R1: "100mil", SA1: reverse ? "90" : "0",
      EA1: reverse ? "0" : "90", VX2: "100mil", VY2: "100mil", VX3: "200mil", VY3: "0mil",
    }));
    const src = emptyAltiumBoard();
    src.regions.push(boardOutlineFromProps(props)!);
    const arcs = roundTrip(src).rows("area_figure_segment").filter(r => r.segment_type === "2");
    assert.equal(arcs.length, 1);
    const arc = arcs[0]!;
    assert.equal(arc.x1, arc.x2);
    assert.equal(arc.y1, arc.y2);
    assert.equal(arc.radius, "2540000");
    assert.equal(Number(arc.clockwise || 0), Number(reverse));
    // 源坐标只差一个 AU 仍是两点，不能因接缝容差而闭成整圆。
    props.set("VX2", "100.0001mil");
    const open = boardOutlineFromProps(props)!.pts;
    assert.notEqual(open.find(pt => pt.isArc)!.xMm, open[1]!.xMm);
  }
});

test("stroke filtering keeps full arcs and drops zero-length placeholders", () => {
  const draws: unknown[][] = [];
  const img = { addArc: (...args: unknown[]) => draws.push(args),
    addLine: () => assert.fail("zero-length line") } as unknown as GerbvImage;
  const edge = { x1: 1000000, y1: 0, x2: 1000000, y2: 0, cx: 0, cy: 0, rad: 1000000 };
  strokeSegs(img, [{...edge, st: 1}, {...edge, st: 2, rad: 0},
    {...edge, st: 2, cx: edge.x1}, {...edge, st: 2, cw: true}], 0.1);
  // 最后一位为明确的曝光极性，暗绘整圆和清除整圆的方向相同。
  assert.deepEqual(draws, [[0, 0, 1, 0, 1, 0, 0.1, true, false]]);
  strokeSegs(img, [{...edge, st: 2, cw: true}], 0.1, undefined, false, true);
  assert.deepEqual(draws[1], [0, 0, 1, 0, 1, 0, 0.1, true, true]);
  // 连续描边后端同样需要逐段保留自环，并在原来的起点继续绘制下一条直线。
  const path: unknown[][] = [];
  const continuous = { createPolyline: (...start: unknown[]) => {
    path.push(start);
    return {
      addPolylineArc: (...arc: unknown[]) => path.push(arc),
      addPolylineLine: (...line: unknown[]) => path.push(line),
      endPolyline: () => path.push([]),
    };
  } } as unknown as GerbvImage;
  strokeSegs(continuous, [{...edge, st: 2}, {...edge, st: 1, x2: 2000000}], 0.1);
  assert.deepEqual(path, [[1, 0, 0.1, false], [0, 0, 1, 0, false], [2, 0], []]);
});

test("through-hole pads retain direct, thermal and isolated connections on the same plane", () => {
  const src = emptyAltiumBoard();
  src.copperCount = 4;
  src.stack.copper = [1, 39, 2, 32].map(altiumIndex => ({
    altiumIndex, name: String(altiumIndex), isPlane: altiumIndex === 39,
  }));
  // 相同孔径和外径，只有连接方式不同。重复热焊盘应复用同一套正式轮廓。
  for (const CCS of ["Direct", "Relief", "NoConnect", "Relief"]) {
    const attrs = new Map(Object.entries({
      X: (100 * src.pads.length) + "mil", Y: "0mil", LAYER: "MULTILAYER", NET: "0",
      XSIZE: "40mil", YSIZE: "40mil", HOLESIZE: "10mil", PLATED: "TRUE",
      CCS, CPL: "1", CPC: "8mil", CPR: "5mil", CAG: "10mil", CEN: "4", CCW: "5mil",
    }));
    assert.ok(commitAsciiPad(attrs, ["GND"], src.pads, {maxMidIdx: 0, hasBottom: false}));
  }
  const saved = roundTrip(src);
  const openings = saved.rows("pad_geometry").filter(g => ["3", "4"].includes(g.pad_use_type));
  // 直连不开窗，隔离外径 26 mil，热隔离外径 40 mil。只允许目标内电层产生开窗。
  assert.deepEqual(openings.map(g => Number(g.width_mm || 0)).sort((a,b) => a-b), [0, 660400, 1016000]);
  assert.ok(openings.every(g => g.layer_scope === "Inner_1"));
  const relief = openings.find(g => g.pad_use_type === "4")!;
  assert.equal(saved.rows("pad_geometry_contour").filter(c => c.pad_geometry_id === relief.id).length, 4);
});

test("component body projections on manufacturing layers stay on the assembly side", () => {
  const src = emptyAltiumBoard();
  const pts = [[0,0],[2,0],[1,1]].map(([x,y]) => ({xMm:x!, yMm:y!, isArc:false,
    cxMm:0, cyMm:0, radiusMm:0, clockwise:false}));
  src.comps.push({refdes:"J1", pattern:"connector", libRef:"", sourceDesc:"", fpDesc:"",
    xMm:0, yMm:0, angleDeg:0, onBottom:true, nameOn:false, commentOn:false});
  // 父器件优先。无父对象时按明确的底面层号选择安装面，机械层保留原归属。
  for (const altiumLayer of [2,33,36,37,38,39,57]) {
    src.bodies.push({name:"projection"+altiumLayer, altiumLayer,
      compIndex:altiumLayer === 37 ? 0 : -1, pts, modelId:"", modelName:"", heightMm:1.2,
      standoffMm:0, rotXDeg:0, rotYDeg:0, rotZDeg:0, dzMm:0, x2dMm:0, y2dMm:0, rot2dDeg:0});
  }
  const areas = roundTrip(src).rows("area_figure").filter(r => r.figure_type === "5");
  assert.equal(areas.length, 7);
  const byName = new Map(areas.map(r => [r.figure_name, Number(r.layer_id)]));
  for (const key of [2,33,39]) assert.equal(byName.get("projection"+key), 2002);
  for (const key of [36,37,38]) assert.equal(byName.get("projection"+key), 2003);
  assert.ok(![2002,2003].includes(byName.get("projection57")!));
  assert.ok(areas.every(r => Number(r.diameter_mm) === 1200000));
});

test("SPM layers own only their declared process flash and use the original Pads6 index", () => {
  const src = emptyAltiumBoard();
  const record = (s: Buffer) => {
    const size = Buffer.alloc(4);
    size.writeUInt32LE(s.length);
    return Buffer.concat([size, s]);
  };
  const props = (layer: string) => record(Buffer.from("|PRIMITIVEINDEX=1|SPM3.LAYER=" +
    layer + "|SPM3.SHAPE=ROUND|SPM3.XSIZE=680000|SPM3.YSIZE=680000"));
  const masks = customPadMasks(Buffer.concat([props("BOTTOMSOLDER"), props("TOPPASTE"),
    record(Buffer.from("|PRIMITIVEINDEX=0|SPM1.LAYER=TOPSOLDER"))]));
  // 损坏的首条记录不能让后续的自定义工艺层错位。
  const padRecord = (body: Buffer) => Buffer.concat([Buffer.from([2]), ...Array.from(
    {length: 6}, (_, n) => record(n === 4 ? body : Buffer.alloc(0)))]);
  const body = Buffer.alloc(120);
  body[0] = 1;
  for (const offset of [21,25,29,33,37,41]) body.writeInt32LE(400000, offset);
  parseAltiumPads(Buffer.concat([padRecord(Buffer.alloc(0)), padRecord(body)]), [], src.pads, [], false, masks);
  assert.equal(src.pads.length, 1);
  assert.deepEqual(src.pads[0]!.customMaskLayers, new Set([38, 35]));
  assert.equal(masks.size, 1);

  // 同尺寸的普通焊盘和独立开窗焊盘必须分栈。零尺寸的自定义钢网不取消顶阻焊。
  src.pads.length = 0;
  for (const layer of ["", "TOPSOLDER", "TOPPASTE", "BOTTOMSOLDER"]) {
    const attrs = new Map(Object.entries({LAYER:"TOP", X: src.pads.length * 100 + "mil",
      Y:"0mil", XSIZE:"40mil", YSIZE:"40mil", SHAPE:"ROUND"}));
    if (layer) for (const [k, v] of Object.entries({LAYER:layer, SHAPE:"ROUND", XSIZE:"0", YSIZE:"0"})) {
      attrs.set("SPM2." + k, v);
    }
    assert.ok(commitAsciiPad(attrs, [], src.pads, {maxMidIdx: 0, hasBottom: false}));
  }
  const geom = roundTrip(src).rows("pad_geometry");
  const count = (kind: string) => geom.filter(g => g.layer_scope === kind).length;
  assert.equal(count("Begin"), 4);
  assert.equal(count("Solder_Top"), 3);
  assert.equal(count("Paste_Top"), 3);
  assert.equal(count("Solder_Bottom"), 0);
});
