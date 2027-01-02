import assert from "node:assert/strict";
import test from "node:test";
import { BoardEdit } from "../src/board/boardEdit";
import { buildEmptyHqpcbx } from "../src/kicad/skeleton";
import { emptyAltiumBoard, type AltiumPoly, type AltiumRegion } from "../src/altium/types";
import { buildNetMaps, emptyStats } from "../src/altium/write/context";
import { fillAltiumPolyFromProps, fillAltiumSheet } from "../src/altium/primScan";
import { auToMmRaw } from "../src/altium/util";
import { commitAsciiPolygon, commitAsciiRegion } from "../src/altium/asciiRegion";
import { plotIslandRing, writeCopper } from "../src/altium/write/copper";
import { CopperOptions } from "../src/service/copper/options";
import { writeKeepoutAreas } from "../src/altium/write/graphicAreas";
import { openHqpcbxText } from "../orm/openHqpcbxProject";
import { readBoardAreas } from "../src/service/copper/areaInput";
import { CopperCurveCodec } from "../src/board/copper/curveCodec";
import { ClipperRuntime } from "../src/geometry/clipperRuntime";
import { ClipRegionBool } from "../src/geometry/clipRegionBool";
import { CopperFillSvc } from "../src/service/copper/fillService";
import { createCopperInputCache } from "../src/service/copper/input";
import { writeNets } from "../src/altium/write/nets";

// 使用正式 BoardEdit 表和序列化回读，检查导入后几何关系与填充状态的一致性。
function square(x: number, size: number) {
  return [[x, 0], [x + size, 0], [x + size, size], [x, size]].map(([xMm, yMm]) => ({
    xMm: xMm!, yMm: yMm!, isArc: false, cxMm: 0, cyMm: 0, radiusMm: 0, clockwise: false,
  }));
}

test("未铺且明确失效的阻焊只采用实际岛，保留原下标和有效基准环", () => {
  for (const layer of ["TOPSOLDER","BOTTOMSOLDER"]) {
    const props = new Map([["LAYER",layer],["COPPERINVALIDATE","TRUE"],["POURINDEX","-1"],
      ["VX0","0mil"],["VY0","0mil"],["VX1","100mil"],["VY1","0mil"],["VX2","100mil"],["VY2","100mil"]]);
    const ascii: AltiumPoly[] = [];
    assert.ok(commitAsciiPolygon(props,[],ascii,{maxMidIdx:0,hasBottom:false}));
    const binary = {} as AltiumPoly;
    assert.ok(fillAltiumPolyFromProps(props,[],binary));
    for (const poly of [binary,ascii[0]!]) {
      assert.ok(poly.invalidMaskBase && poly.pts.length >= 3);
      const src = emptyAltiumBoard();
      const island = { pts:square(0,1), holes:[], name:"real" } as AltiumRegion;
      // 一条失效轮廓、一条仍有实际岛的轮廓和一条普通轮廓，最终只允许两处开窗。
      src.polys.push(poly,{...poly,islands:[island]}, {...poly,name:"base",invalidMaskBase:false});
      const edit = new BoardEdit(buildEmptyHqpcbx(2));
      writeKeepoutAreas({src,edit,board:edit,copper:2,nets:buildNetMaps(src),stats:emptyStats(),
        compNodeByIndex:new Map(),compIdByIndex:new Map(),fontIdByKey:new Map()},src);
      assert.deepEqual(edit.rows("area_figure").map(g=>g.figure_name),["real","base"]);
    }
    // 仅有负序号、有效铺面和普通铜层都不能触发阻焊排除条件。
    for (const [key,value] of [["COPPERINVALIDATE","FALSE"],["POURINDEX","1"],["LAYER","TOP"]] as const) {
      assert.ok(fillAltiumPolyFromProps(new Map(props).set(key,value),[],binary));
      assert.equal(binary.invalidMaskBase,false);
    }
  }
});

test("未铺网格丝印保留实际岛和独立图元，不实填设计外框", () => {
  for (const layer of ["TOPOVERLAY","BOTTOMOVERLAY"]) {
    const props=new Map([["LAYER",layer],["HATCHSTYLE","45Degree"],["POURINDEX","-1"],
      ["VX0","0mil"],["VY0","0mil"],["VX1","100mil"],["VY1","0mil"],["VX2","100mil"],["VY2","100mil"]]);
    const ascii:AltiumPoly[]=[];
    const binary={} as AltiumPoly;
    assert.ok(commitAsciiPolygon(props,[],ascii,{maxMidIdx:0,hasBottom:false}));
    assert.ok(fillAltiumPolyFromProps(props,[],binary));
    for (const poly of [binary,ascii[0]!]) {
      assert.ok(poly.hatchedOverlay && poly.pts.length>=3);
      const src=emptyAltiumBoard();
      const island={pts:square(0,1),holes:[],name:"ink"} as AltiumRegion;
      // 已铺岛仍有图形。普通实填丝印即使缺少岛，也必须保留原区域。
      src.polys.push(poly,{...poly,islands:[island]},{...poly,name:"solid",hatchedOverlay:false});
      const edit=new BoardEdit(buildEmptyHqpcbx(2));
      writeKeepoutAreas({src,edit,board:edit,copper:2,nets:buildNetMaps(src),stats:emptyStats(),
        compNodeByIndex:new Map(),compIdByIndex:new Map(),fontIdByKey:new Map()},src);
      assert.deepEqual(edit.rows("area_figure").map(g=>g.figure_name),["ink","solid"]);
    }
    // 正交网格采用同一规则。缺字段、其他层或有效的铺设序号沿用原路径。
    for (const [key,value] of [["HATCHSTYLE","90degree"],["HATCHSTYLE","Solid"],["HATCHSTYLE",""],
        ["LAYER","TOP"],["LAYER","TOPSOLDER"],["POURINDEX","2"]] as const) {
      assert.ok(fillAltiumPolyFromProps(new Map(props).set(key,value),[],binary));
      assert.equal(binary.hatchedOverlay,value==="90degree");
    }
  }
});

// 三层叠构中的第二层为分割平面，首尾均为普通信号层。
function write(layer: number, islands: AltiumRegion[], props?: Map<string, string>, pourIndex?: number,
  neckWidthMm?: number, minPolygonArea?: number) {
  const src = emptyAltiumBoard();
  if (props) fillAltiumSheet(props, src.sheet);
  src.stack.copper = [1, 39, 32].map((altiumIndex) => ({
    altiumIndex, name: String(altiumIndex), isPlane: altiumIndex === 39,
    hasCopper: true, copperMm: 0.035, hasDiel: false, dielMm: 0,
    dielMaterial: "", dielConst: 0, dielType: 0,
  }));
  src.polys.push({ name: "pour", netName: "GND", altiumLayer: layer, pourIndex, neckWidthMm, minPolygonArea,
    pts: square(0, 10), holes: [], islands });
  const edit = new BoardEdit(buildEmptyHqpcbx(3));
  writeCopper({ src, edit, board: edit, copper: 3, nets: buildNetMaps(src), stats: emptyStats(),
    compNodeByIndex: new Map(), compIdByIndex: new Map(), fontIdByKey: new Map() });
  return new BoardEdit(edit.serialize());
}

test("AD binary and ASCII polygons preserve POURINDEX through HQPCBX reload", () => {
  const props = new Map([["LAYER", "TOP"], ["NET", "0"], ["VX0","0mil"], ["VY0","0mil"],
    ["VX1","100mil"], ["VY1","0mil"], ["VX2","100mil"], ["VY2","100mil"]]);
  const binary: AltiumPoly = { name: "", netName: "", altiumLayer: 1, pts: [], holes: [], islands: [] };
  for (const [raw, expected] of [["143",143], [" 75 ",75], ["0",0], ["-1",undefined],
    ["12x",undefined], ["9007199254740992",undefined], [undefined,undefined]] as const) {
    if (raw === undefined) props.delete("POURINDEX");
    else props.set("POURINDEX", raw);
    const ascii: AltiumPoly[] = [];
    assert.ok(commitAsciiPolygon(props, ["GND"], ascii, { maxMidIdx: 0, hasBottom: false }));
    assert.ok(fillAltiumPolyFromProps(props, ["GND"], binary));
    assert.equal(ascii[0]!.pourIndex, expected);
    assert.equal(binary.pourIndex, expected);
    const row = write(1, [], undefined, binary.pourIndex).rows("copper_pour")[0]!;
    assert.equal(JSON.parse(row.properties_json || "{}").pour_order, expected ?? 0);
    assert.equal(new CopperOptions().read(row.properties_json).order, expected ?? 0);
  }
});

test("AD neck removal is parsed at import without embedding a new fill recipe", () => {
  const binary: AltiumPoly = { name: "", netName: "", altiumLayer: 1, pts: [], holes: [], islands: [] };
  for (const [enabled, width, expected] of [
    ["TRUE", "5mil", 0.127], ["true", " 0.15 mm ", 0.15], ["TRUE", "0.005in", 0.127],
    ["FALSE", "5mil", undefined], ["", "5mil", undefined], ["TRUE", "", undefined],
    ["TRUE", "5bad", undefined], ["TRUE", "-5mil", undefined], ["TRUE", "0mil", undefined],
    ["TRUE", "1e20mm", undefined],
  ] as const) {
    const props = new Map([["LAYER","TOP"], ["VX0","0mil"], ["VY0","0mil"], ["VX1","100mil"],
      ["VY1","0mil"], ["VX2","100mil"], ["VY2","100mil"], ["POURINDEX","25"],
      ["REMOVENECKS",enabled], ["NECKWIDTHTHRESHOLD",width]]);
    const ascii: AltiumPoly[] = [];
    assert.ok(commitAsciiPolygon(props, [], ascii, { maxMidIdx: 0, hasBottom: false }));
    assert.ok(fillAltiumPolyFromProps(props, [], binary));
    for (const poly of [binary, ascii[0]!]) {
      assert.equal(poly.neckWidthMm, expected);
      const row = write(1, [], undefined, poly.pourIndex, poly.neckWidthMm).rows("copper_pour")[0]!;
      const rules = new CopperOptions().read(row.properties_json);
      assert.equal(rules.order, 25);
      // 源成面规则不再带到导出或触发二次重铺。编辑器使用自身默认值。
      assert.deepEqual(JSON.parse(row.properties_json), {
        version: 1, source_kind: 5, fill_mode: 1, update_mode: 0, priority: 0, pour_order: 25, rule_keys: "",
      });
      assert.equal(rules.values.altium_remove_necks, undefined);
      assert.equal(rules.minWidth, 200000);
    }
  }
  // 信号层和分割平面均不应把源阈值当成后续编辑的最小铜宽。
  const readWidth = (layer: number) => new CopperOptions().read(
    write(layer, [], undefined, undefined, 0.127).rows("copper_pour")[0]!.properties_json).minWidth;
  assert.equal(readWidth(1), 200000);
  assert.equal(readWidth(39), 200000);
});

const island: AltiumRegion = {
  name: "", altiumLayer: 1, netName: "", polyIndex: 0, kind: 0,
  boardCutout: false, keepout: false, pts: square(1, 3), holes: [],
};

// 无连接和面积过小是独立的输入属性，解码时不能互相覆盖。
test("AD REMOVEDEAD is independent of area filtering in binary and ASCII polygons", () => {
  const binary: AltiumPoly = { name: "", netName: "", altiumLayer: 1, pts: [], holes: [], islands: [] };
  for (const value of ["TRUE", "FALSE", ""]) {
    const props = new Map([["LAYER","TOP"], ["VX0","0mil"], ["VY0","0mil"], ["VX1","100mil"],
      ["VY1","0mil"], ["VX2","100mil"], ["VY2","100mil"], ["REMOVEDEAD",value]]);
    const ascii: AltiumPoly[] = [];
    assert.ok(commitAsciiPolygon(props, [], ascii, { maxMidIdx: 0, hasBottom: false }));
    assert.ok(fillAltiumPolyFromProps(props, [], binary));
    for (const p of [binary, ascii[0]!]) {
      assert.equal(p.removeDead, value === "TRUE");
      assert.equal(p.minPolygonArea, undefined);
    }
  }
});

test("AD region and fill keepouts retain their physical layers and a global keepout spans the stack", () => {
  const src = emptyAltiumBoard();
  src.stack.copper = [1, 7, 32].map(altiumIndex => ({
    altiumIndex, name: String(altiumIndex), isPlane: false, hasCopper: true, copperMm: 0.035,
    hasDiel: false, dielMm: 0, dielMaterial: "", dielConst: 0, dielType: 0,
  }));
  for (const altiumLayer of [1, 7, 56]) src.regions.push({ ...island, altiumLayer, polyIndex: -1, keepout: true });
  src.fills.push({ altiumLayer: 32, netName: "", keepout: true, angleDeg: 0, x1Mm: 1, y1Mm: 2, x2Mm: 3, y2Mm: 4 });
  const edit = new BoardEdit(buildEmptyHqpcbx(3));
  writeKeepoutAreas({ src, edit, board: edit, copper: 3, nets: buildNetMaps(src), stats: emptyStats(),
    compNodeByIndex: new Map(), compIdByIndex: new Map(), fontIdByKey: new Map() }, src);
  const db = openHqpcbxText(edit.serialize()).database!;
  try {
    const layers = ["F.Cu", "In1.Cu", "B.Cu"];
    const rows = db.prepare("SELECT CAST(id AS TEXT) id,usage_raw FROM area_figure ORDER BY id").all();
    assert.deepEqual(rows.map(r => r.usage_raw || ""), ["F.Cu", "In1.Cu", "", "B.Cu"]);
    for (const i of [0, 1, 2]) assert.deepEqual(readBoardAreas(db, i, layers).keepouts.map(k => k.id),
      rows.filter(r => !r.usage_raw || r.usage_raw === layers[i]).map(r => r.id));
  } finally { db.close(); }
});

test("AD rotated Fill uses its own net and layer, blocks foreign and floating copper and anchors REMOVEDEAD", async () => {
  await ClipperRuntime.load();
  const src = emptyAltiumBoard();
  const fill = { altiumLayer: 1, netName: "GND", keepout: false, angleDeg: 37,
    x1Mm: 2, y1Mm: 3, x2Mm: 4, y2Mm: 4 };
  src.fills.push(fill, { ...fill, altiumLayer: 32 }, { ...fill, altiumLayer: 37 },
    { ...fill, netName: "", x1Mm: 7, x2Mm: 8 });
  for (const netName of ["GND", "VCC", ""]) src.polys.push({ name: "zone", netName, altiumLayer: 1,
    removeDead: true, pts: square(0, 10), holes: [], islands: [] });
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  const ctx = { src, edit, board: edit, copper: 2, nets: buildNetMaps(src), stats: emptyStats(),
    compNodeByIndex: new Map(), compIdByIndex: new Map(), fontIdByKey: new Map() };
  writeNets(ctx);
  writeKeepoutAreas(ctx, src);
  writeCopper(ctx);
  const db = openHqpcbxText(edit.serialize()).database;
  try {
    const cache = createCopperInputCache(db), svc = new CopperFillSvc(), clip = new ClipRegionBool();
    const fills = readBoardAreas(db, 0, ["0", "1"]).fixedFills;
    assert.deepEqual(fills.map(f => f.netId), [ctx.nets.netIdByName.get("GND"), 0]);
    assert.equal(readBoardAreas(db, 1, ["0", "1"]).fixedFills.length, 1);
    const body = new CopperCurveCodec().regions([fills[0].rings]);
    const [same, foreign, floating] = edit.rows("copper_pour").map(r => svc.prepare(db, r.id, undefined, cache));
    for (const row of edit.rows("area_figure")) assert.ok(!row.raw_geom_json);
    for (const row of edit.rows("copper_pour")) assert.ok(!("fill_options_json" in JSON.parse(row.properties_json)));
    assert.equal(same.plan.islandMinArea, undefined);
    // 重铺引擎仍可显式选择清除孤岛；导入的 ACTUAL 不继承这项重铺策略。
    assert.equal(same.plan.obstacles.length, 1);
    assert.equal(foreign.plan.obstacles.length, 2);
    assert.equal(floating.plan.islandMinArea, undefined);
    assert.equal(floating.plan.obstacles.length, 2);
    assert.ok(clip.run("intersection", svc.fill({ ...same, plan: { ...same.plan, islandMinArea: 0 } }).curves, body).length);
    // 单独计算三个铜区，排除彼此的动态优先级影响。
    const standalone = { ...foreign, higher: [], plan: { ...foreign.plan, islandMinArea: 0 } };
    assert.equal(svc.fill(standalone).curves.length, 0);
    for (const item of [foreign, floating]) {
      const result = svc.fill({ ...item, higher: [], plan: { ...item.plan, islandMinArea: undefined } });
      assert.ok(result.curves.length);
      assert.equal(clip.run("intersection", result.curves, body).length, 0);
    }
  } finally { db.close(); }
});

// 长度换算比例必须平方后才能用于面积。
test("AD binary and ASCII area thresholds use squared AU, independently of REMOVEDEAD", () => {
  const binary: AltiumPoly = { name: "", netName: "", altiumLayer: 1, pts: [], holes: [], islands: [] };
  for (const [enabled, raw, expected] of [
    ["TRUE", "250000000000.000000", 1612900000000], ["true", "465000930001.861440", 3000000000000],
    ["FALSE", "250000000000", undefined], ["TRUE", "0", undefined], ["TRUE", "-1", undefined],
    ["TRUE", "1e99", undefined], ["TRUE", "bad", undefined],
  ] as const) {
    const props = new Map([["LAYER","TOP"], ["VX0","0mil"], ["VY0","0mil"], ["VX1","100mil"],
      ["VY1","0mil"], ["VX2","100mil"], ["VY2","100mil"], ["REMOVEDEAD","FALSE"],
      ["REMOVEISLANDSBYAREA",enabled], ["AREATHRESHOLD",raw]]);
    const ascii: AltiumPoly[] = [];
    assert.ok(commitAsciiPolygon(props, [], ascii, { maxMidIdx: 0, hasBottom: false }));
    assert.ok(fillAltiumPolyFromProps(props, [], binary));
    for (const p of [binary, ascii[0]!]) {
      assert.equal(p.minPolygonArea, expected);
      const edit = write(1, [island], undefined, 1, 0.127, p.minPolygonArea);
      const rules = new CopperOptions().read(edit.rows("copper_pour")[0]!.properties_json);
      assert.equal(rules.minPolygonArea, undefined);
      assert.ok(!("fill_options_json" in rules.raw));
      assert.equal(rules.islandMinArea, undefined);
      assert.equal(rules.minWidth, 200000);
      assert.equal(edit.rows("copper_pour_region").length, 2);
    }
  }
  const plane = write(39, [], undefined, 1, 0.1, 1612900000000);
  assert.equal(new CopperOptions().read(plane.rows("copper_pour")[0]!.properties_json).minPolygonArea, undefined);
  assert.throws(() => new CopperOptions().read({ version: 1, fill_options_json: '{"min_polygon_area_dbu2":-1}' }), /面积/);
});

// 重新打开才会从持久化的图形父子关系恢复禁铺作用域。
test("AD Polygon Cutout survives reload as a pour-only exclusion on its physical layer", () => {
  const src = emptyAltiumBoard();
  src.stack.copper = [1, 39, 7, 32].map(altiumIndex => ({
    altiumIndex, name: String(altiumIndex), isPlane: altiumIndex === 39, hasCopper: true,
    copperMm: 0.035, hasDiel: false, dielMm: 0, dielMaterial: "", dielConst: 0, dielType: 0,
  }));
  const cut = { ...island, kind: 1, polyIndex: -1, pts: square(0, 10),
    holes: [square(2, 1).map(p => ({ ...p, yMm: p.yMm + 2 }))] };
  src.regions.push(cut, { ...cut, altiumLayer: 7 }, { ...cut, altiumLayer: 32 },
    { ...cut, altiumLayer: 39 }, { ...cut, polyIndex: 0 }, { ...cut, boardCutout: true }, island);
  const edit = new BoardEdit(buildEmptyHqpcbx(4));
  writeKeepoutAreas({ src, edit, board: edit, copper: 4, nets: buildNetMaps(src), stats: emptyStats(),
    compNodeByIndex: new Map(), compIdByIndex: new Map(), fontIdByKey: new Map() }, src);
  const db = openHqpcbxText(edit.serialize()).database;
  try {
    assert.equal(edit.rows("area_figure").filter(a => Number(a.figure_type) === 2).length, 0);
    const layers = ["0", "1", "2", "3"];
    for (const i of [0, 1, 2, 3]) {
      const areas = readBoardAreas(db, i, layers);
      assert.equal(areas.routeOut.length, 0);
      assert.equal(areas.keepouts.length, i === 1 ? 0 : 1);
      if (i !== 1) assert.deepEqual(areas.keepouts[0].rings.map(r => r.role), [1, 2]);
    }
  } finally { db.close(); }
});

test("a scoped ordinary exclusion needs no graphics parent or geometry payload", () => {
  // 仅保留 V5 导入接口提供的实心面、轮廓、孔和物理层作用域。
  const src = emptyAltiumBoard();
  src.regions.push({ ...island, kind: 1, polyIndex: -1, altiumLayer: 1,
    pts: square(0, 10), holes: [square(2, 1).map(p => ({ ...p, yMm: p.yMm + 2 }))] });
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  writeKeepoutAreas({ src, edit, board: edit, copper: 2, nets: buildNetMaps(src), stats: emptyStats(),
    compNodeByIndex: new Map(), compIdByIndex: new Map(), fontIdByKey: new Map() }, src);
  const db = openHqpcbxText(edit.serialize()).database;
  try {
    // 名称和父节点不参与判定。区域用途由正式图层、区域类型及显式作用层决定。
    db.exec("UPDATE object_node SET parent_node_id=0 WHERE object_id IN (SELECT id FROM area_figure)");
    db.exec("UPDATE area_figure SET figure_name=''");
    const layers = ["F.Cu", "B.Cu"];
    const top = readBoardAreas(db, 0, layers);
    assert.equal(top.routeOut.length, 0);
    assert.deepEqual(top.keepouts.map(k => k.rings.map(r => r.role)), [[1, 2]]);
    assert.equal(readBoardAreas(db, 1, layers).keepouts.length, 0);
    // 同一轮廓显式声明为布线禁区时仍须约束走线。
    db.exec("UPDATE area_figure SET figure_type=2");
    assert.equal(readBoardAreas(db, 0, layers).routeOut.length, 1);
  } finally { db.close(); }
});

test("AD cutouts preserve a 2 DBU strip and insert the missing line to an arc entrance", () => {
  const src = emptyAltiumBoard();
  const strip = square(0, 1).map(p => ({ ...p, yMm: p.yMm * 0.000002 }));
  const arc = square(2, 2).map((p, i) => i === 2 ? { ...p, isArc: true, cxMm: 4, cyMm: 1.5,
    radiusMm: 0.5, entryDeg: -90, sweepDeg: 180 } : p);
  for (const pts of [strip, arc]) src.regions.push({ ...island, kind: 1, polyIndex: -1, pts });
  const edit = new BoardEdit(buildEmptyHqpcbx(2));
  writeKeepoutAreas({ src, edit, board: edit, copper: 2, nets: buildNetMaps(src), stats: emptyStats(),
    compNodeByIndex: new Map(), compIdByIndex: new Map(), fontIdByKey: new Map() }, src);
  const db = openHqpcbxText(edit.serialize()).database;
  try {
    const areas = readBoardAreas(db, 0, ["0", "1"]);
    const codec = new CopperCurveCodec();
    const [thin, rounded] = areas.keepouts.map(a => codec.regions([a.rings])[0]!.outer);
    assert.equal(thin.length, 4);
    assert.deepEqual([...new Set(thin.map(e => e.a.y))].sort(), [0, 2]);
    assert.equal(rounded.length, 5);
    assert.deepEqual(rounded.find(e => e.center)?.a, { x: 4000000, y: 1000000 });
  } finally { db.close(); }
});

test("AD 严格嵌套且有源铜面的异网内区先铺，保留源序号与岛归属", () => {
  const inside = square(2, 3).map(p => ({ ...p, yMm: p.yMm + 2 }));
  const outer = square(0, 10);
  function orders(opts: { net?: string; filled?: boolean; holes?: typeof outer[]; boundary?: typeof outer;
    child?: typeof outer; layer?: number; order?: number } = {}) {
    const src = emptyAltiumBoard();
    const layer = opts.layer ?? 1;
    src.stack.copper = [1, 32].map(altiumIndex => ({
      altiumIndex, name: String(altiumIndex), isPlane: false, hasCopper: true, copperMm: 0.035,
      hasDiel: false, dielMm: 0, dielMaterial: "", dielConst: 0, dielType: 0,
    }));
    src.polys.push({ name: "outer", altiumLayer: 1, netName: "GND", pourIndex: 3,
      pts: opts.boundary ?? outer, holes: opts.holes ?? [], islands: [island] },
    { name: "inner", altiumLayer: layer, netName: opts.net ?? "VCC", pourIndex: opts.order ?? 9,
      pts: opts.child ?? inside, holes: [], islands: opts.filled === false ? [] :
        [{ ...island, pts: opts.child ?? inside, altiumLayer: layer, polyIndex: 1 }] });
    const edit = new BoardEdit(buildEmptyHqpcbx(2));
    writeCopper({ src, edit, board: edit, copper: 2, nets: buildNetMaps(src), stats: emptyStats(),
      compNodeByIndex: new Map(), compIdByIndex: new Map(), fontIdByKey: new Map() });
    return new BoardEdit(edit.serialize()).rows("copper_pour").map(row => {
      const raw = JSON.parse(row.properties_json);
      return [row.figure_name, raw.pour_order, raw.source_pour_index];
    });
  }
  assert.deepEqual(orders(), [["outer", 9, 3], ["inner", 3, 9]]);
  const notch = [[0,0],[10,0],[10,10],[4,10],[4,1],[3,1],[3,10],[0,10]]
    .map(([xMm, yMm]) => ({ ...outer[0], xMm, yMm }));
  for (const opts of [{ net: "GND" }, { net: "" }, { filled: false }, { layer: 32 },
    { holes: [inside] }, { child: square(2, 3) }, { boundary: notch }])
    assert.deepEqual(orders(opts), [["outer", 3, undefined], ["inner", 9, undefined]]);
  assert.deepEqual(orders({ order: 3 }), [["outer", 3, undefined], ["inner", 3, undefined]]);
});

// 分割平面的边界定义分区，未成面的正片 Polygon 只有编辑范围。
test("only a split plane can publish its boundary without cached islands", () => {
  const plane = write(39, []);
  assert.equal(plane.rows("copper_pour_geometry").find(g => g.geom_role === "ACTUAL")?.fill_state, "2");
  assert.deepEqual(plane.rows("copper_pour_geometry").map(g => [g.geom_role, g.fill_state]),
    [["BASE", "1"], ["ACTUAL", "2"]]);
  const empty = write(1, [{ ...island, pts: [] }, { ...island, netName: "OTHER" },
    { ...island, altiumLayer: 32 }]);
  assert.equal(empty.rows("copper_pour_geometry").find(g => g.geom_role === "ACTUAL")?.fill_state, "0");
  assert.deepEqual(empty.rows("copper_pour_geometry").map(g => [g.geom_role, g.fill_state]),
    [["BASE", "1"], ["ACTUAL", "0"]]);
});

// 同一版次下孔归各自的岛，不能按整个铜区合并。
test("one ACTUAL retains independent islands and their hole ownership", () => {
  const hole = square(2, 1).map(p => ({ ...p, yMm: p.yMm + 1 }));
  const edit = write(1, [{ ...island, holes: [hole] }, { ...island, netName: "GND", pts: square(6, 3) }]);
  const actual = edit.rows("copper_pour_geometry").filter(g => g.geom_role === "ACTUAL");
  assert.equal(actual.length, 1);
  const regions = edit.rows("copper_pour_region").filter(r => r.geometry_id === actual[0]!.id);
  const contours = edit.rows("copper_pour_contour");
  assert.deepEqual(regions.map(r => contours.filter(c => c.region_id === r.id).map(c => c.contour_type)),
    [["1", "2"], ["1"]]);
  assert.equal(edit.rows("copper_pour_segment").length, 16);
});

test("a collapsed line ring has no area while an arc and its chord enclose copper", () => {
  const [a, b] = square(1, 2);
  // 闭合点重复不能把两点往返误计为有效岛。
  const empty = write(1, [{ ...island, pts: [a!, b!, b!, a!] }]);
  assert.equal(empty.rows("copper_pour_geometry").find(g => g.geom_role === "ACTUAL")?.fill_state, "0");
  const actual = empty.rows("copper_pour_geometry").find(g => g.geom_role === "ACTUAL");
  assert.equal(actual?.fill_state, "0");
  assert.ok(empty.rows("copper_pour_region").every(r => r.geometry_id !== actual?.id));
  // 斜线往返有多个不同坐标，但不能生成虚假的铜岛。
  const line = [0, 2, 3, 4, 2, 0].map(x => ({ ...a!, xMm: x, yMm: 1 + 2 * x }));
  assert.equal(write(1, [{ ...island, pts: line }]).rows("copper_pour_geometry").find(g => g.geom_role === "ACTUAL")?.fill_state, "0");
  // 两瓣面积相消的交叉轮廓仍有非共线顶点，须保留。
  const pts = square(1, 2);
  assert.equal(write(1, [{ ...island, pts: [pts[0]!, pts[2]!, pts[1]!, pts[3]!] }])
    .rows("copper_pour_geometry").find(g => g.geom_role === "ACTUAL")?.fill_state, "2");
  // 半圆保留原生弧，细分闭合弦只为满足下游三顶点约束。
  const arc = { ...b!, isArc: true, cxMm: 2, cyMm: 0, radiusMm: 1 };
  const filled = write(1, [{ ...island, pts: [a!, arc], arcResolutionMm: 0.001 }]);
  assert.equal(filled.rows("copper_pour_geometry").find(g => g.geom_role === "ACTUAL")?.fill_state, "2");
  assert.equal(filled.rows("copper_pour_segment").filter(s => s.segment_type === "2").length, 1);
});

test("fractional island vertices round ties to even in design AU before origin subtraction", () => {
  // 原点为奇数 AU 时，先减原点再取偶会跨过 X45 分界。两轴使用相反符号。
  for (const lower of [2, 3, 5000002, 5000003]) {
    const origin = lower - 1;
    const sheet = emptyAltiumBoard().sheet;
    fillAltiumSheet(new Map([["ORIGINX", origin / 10000 + "mil"],
      ["ORIGINY", -origin / 10000 + "mil"]]), sheet);
    const half = auToMmRaw(lower + 0.5);
    // 半格两侧均无吸附区间。相邻可表示值也须服从所在一侧的取整方向。
    const step = 2 ** (Math.floor(Math.log2(half)) - 52);
    const pts = [half - step, half, half + step].map(xMm => ({
      ...island.pts[0]!, xMm, yMm: -xMm,
    }));
    const ring = plotIslandRing(pts, sheet);
    const dbu = ring.map(p => [Math.round((p.xMm - sheet.xMm) * 1e6) || 0,
      Math.round((p.yMm - sheet.yMm) * 1e6) || 0]);
    assert.deepEqual(dbu, [[0, 0], lower % 2 ? [10, -10] : [0, 0], [10, -10]]);
    assert.equal(pts[1]!.xMm, half);
  }
});

test("ASCII fractional island and hole points survive formal table round-trip", () => {
  const regions: AltiumRegion[] = [];
  // 两岛同属一个 Polygon。首岛内孔的 Y 比精确半格多百万分之一 AU。
  for (const start of [500002.5, 1500002.5]) {
    const props = new Map([["LAYER", "TOP"], ["POLYGON", "0"], ["KIND", "0"]]);
    for (const [i, p] of square(0, 1).entries()) {
      props.set("MVX" + i, String(start + 500000 * p.xMm));
      props.set("MVY" + i, String(500002.5 + 500000 * p.yMm));
      if (!regions.length) {
        props.set("H0VX" + i, String(600002.5 + 100000 * p.xMm));
        props.set("H0VY" + i, String(600002.500001 + 100000 * p.yMm));
      }
    }
    assert.ok(commitAsciiRegion(props, [], regions, { maxMidIdx: 0, hasBottom: false }));
  }
  const origin = new Map([["ORIGINX", "0.0001mil"], ["ORIGINY", "0.0001mil"]]);
  const sheet = emptyAltiumBoard().sheet;
  fillAltiumSheet(origin, sheet);
  const edit = write(1, regions, origin);
  const actual = edit.rows("copper_pour_geometry").find(g => g.geom_role === "ACTUAL")!;
  const islands = edit.rows("copper_pour_region").filter(r => r.geometry_id === actual.id);
  const segments = edit.rows("copper_pour_segment");
  // 逐岛按正式外键回读，验证 X、Y 量化及孔归属，不依赖分配的主键值。
  const result = islands.map(r => edit.rows("copper_pour_contour").filter(c => c.region_id === r.id)
    .map(c => {
      const first = segments.find(s => s.contour_id === c.id && s.seq_no === "0")!;
      return [c.contour_type, Number(first.x1) - Math.round(sheet.xMm * 1e6),
        Number(first.y1) - Math.round(sheet.yMm * 1e6)];
    }));
  assert.deepEqual(result, [
    [["1", 1270000, 1270000], ["2", 1524000, 1524010]], [["1", 3810000, 1270000]],
  ]);
});

test("cached islands use single precision after relative plot conversion on both axes", () => {
  // 50393705 AU → 128.00001 mm → float32 128.000015258789… → 128.00002 mm。
  const offset = auToMmRaw(50393705);
  const pts = square(0, 0.25).map(p => ({ ...p, xMm: p.xMm + offset, yMm: p.yMm - offset }));
  const origin = new Map([["ORIGINX", "0mil"], ["ORIGINY", "0mil"]]);
  const first = write(1, [{ ...island, pts }], origin).rows("copper_pour_segment")[4]!;
  assert.deepEqual([first.x1, first.y1], ["128000020", "-128000020"]);
  // 缺少原点时不能把图纸位置当作零原点。
  const raw = write(1, [{ ...island, pts }]).rows("copper_pour_segment")[4]!;
  assert.deepEqual([raw.x1, raw.y1], [String(Math.round(offset * 1e6)), String(Math.round(-offset * 1e6))]);
});

test("cached copper and holes use the original AU origin on both axes", () => {
  // 绝对图纸坐标与原点分开舍入时会跨过半格。整体平移不得改变相对成面结果。
  for (const shift of [0, 1, -250, 16123456]) {
    const x = 5000000 + shift;
    const y = 7000000 - shift;
    const props = new Map([["ORIGINX", x / 10000 + "mil"], ["ORIGINY", y / 10000 + "mil"]]);
    const ring = (span: number) => square(0, span).map(p => ({
      ...p, xMm: auToMmRaw(x + 250 + p.xMm), yMm: auToMmRaw(y - 250 + p.yMm),
    }));
    // 孔相对外环偏移 0.254 mm，验证两环使用同一个图纸原点。
    const hole = ring(10000).map(p => ({ ...p, xMm: p.xMm + 0.254, yMm: p.yMm + 0.254 }));
    const edit = write(1, [{ ...island, pts: ring(500000), holes: [hole] }], props);
    const sheet = emptyAltiumBoard().sheet;
    fillAltiumSheet(props, sheet);
    const segs = edit.rows("copper_pour_segment");
    assert.equal(segs.length, 12);
    assert.deepEqual([segs[0]!.x1, segs[0]!.y1], ["0", "0"]);
    // Y 从 −0.000635 移至 +0.253365 mm，半格取整方向随相对坐标的符号改变。
    for (const [index, expectedX, expectedY] of [[4, 640, -640], [8, 254640, 253370]] as const) {
      const first = segs[index]!;
      assert.equal(Number(first.x1) - Math.round(sheet.xMm * 1e6), expectedX);
      assert.equal(Number(first.y1) - Math.round(sheet.yMm * 1e6), expectedY);
      assert.equal(segs[index + 3]!.x2, first.x1);
      assert.equal(segs[index + 3]!.y2, first.y1);
    }
    for (const table of ["copper_pour", "copper_pour_geometry"]) {
      for (const row of edit.rows(table)) {
        assert.ok(!row.raw_geom_json && !row.geom_json && !row.fill_options_json);
        if (row.properties_json) assert.ok(!("fill_options_json" in JSON.parse(row.properties_json)));
      }
    }
  }
});

test("standalone copper preserves BASE and plots the ACTUAL outer ring and hole from source AU", () => {
  for (const holeWidth of [10000, 1]) {
    const src = emptyAltiumBoard();
    const ox = 5000001, oy = 7000001;
    const mil = (n: number) => (n / 10000).toFixed(4) + "mil";
    fillAltiumSheet(new Map([["ORIGINX", mil(ox)], ["ORIGINY", mil(oy)]]), src.sheet);
    // VX/VY 是带单位的长度，H0VX/H0VY 是整数 AU。二者须使用相同的设计原点。
    const props = new Map([["LAYER", "TOP"], ["KIND", "0"], ["ISSHAPEBASED", "TRUE"],
      ["MAINCONTOURVERTEXCOUNT", "4"]]);
    for (const [i, p] of square(0, 1).entries()) {
      props.set("VX" + i, mil(ox + 250 + p.xMm * 500000));
      props.set("VY" + i, mil(oy - 250 + p.yMm * 500000));
      props.set("H0VX" + i, String(ox + 100250 + p.xMm * holeWidth));
      props.set("H0VY" + i, String(oy + 99750 + p.yMm * holeWidth));
    }
    assert.ok(commitAsciiRegion(props, [], src.regions, {maxMidIdx: 0, hasBottom: false}));
    const edit = new BoardEdit(buildEmptyHqpcbx(2));
    writeCopper({src, edit, board: edit, copper: 2, nets: buildNetMaps(src), stats: emptyStats(),
      compNodeByIndex: new Map(), compIdByIndex: new Map(), fontIdByKey: new Map()});
    const saved = new BoardEdit(edit.serialize());
    assert.equal(new CopperOptions().read(saved.rows("copper_pour")[0]!.properties_json, false).fixed, true);
    const segs = saved.rows("copper_pour_segment");
    assert.equal(segs.length, 16);
    assert.deepEqual(saved.rows("copper_pour_geometry").map(g => g.geom_role), ["BASE", "ACTUAL"]);
    const xy = (i: number) => [Number(segs[i]!.x1), Number(segs[i]!.y1)];
    assert.deepEqual(xy(0), [12700638, 17779368]);
    // 单 AU 孔落到同一绘图格点时，不得单独丢孔或让内外环落在两个网格。
    assert.deepEqual(xy(8), holeWidth === 1 ? xy(0) : [12700640, 17779360]);
    assert.deepEqual(xy(12), holeWidth === 1 ? xy(4) : [12954640, 18033370]);
  }
});

test("copper arc groups respect source resolution, sweep and hole ownership", () => {
  // 同一圆弧只改变源分辨率。首末半步不替换与直边共用的端点。
  for (const [error, count] of [[0.0127, 24], [0.0254, 20], [0.00635, 36]] as const) {
    for (const clockwise of [false, true]) {
      const [point] = square(0, 1);
      const y = clockwise ? -1 : 1;
      const start = { ...point!, xMm: 4 + Math.sqrt(3), yMm: 4 + y };
      const end = { ...start, isArc: true, yMm: 4 - y, cxMm: 4, cyMm: 4, radiusMm: 2, clockwise };
      const edit = write(1, [{ ...island, pts: square(0, 9), arcResolutionMm: error,
        holes: [[start, end, { ...point!, xMm: 6, yMm: 4 }]] }]);
      const hole = edit.rows("copper_pour_contour").find(c => c.contour_type === "2")!;
      const edges = edit.rows("copper_pour_segment").filter(s => s.contour_id === hole.id);
      assert.equal(edges.length, count + 3);
      const first = (30 + 150 / count) * Math.PI / 180;
      assert.equal(Number(edges[0]!.x2), Math.round((4 + 2 * Math.cos(first)) * 1e6));
      assert.equal(Number(edges[0]!.y2), Math.round((4 + y * 2 * Math.sin(first)) * 1e6));
      assert.equal(Number(edges[count]!.y2), (4 - y) * 1e6);
    }
  }
});

test("ASCII island reads every declared hole and respects zero counts and legacy keys", () => {
  const props = new Map([["LAYER", "TOP"], ["POLYGON", "0"], ["KIND", "0"],
    ["MAINCONTOURVERTEXCOUNT", "4"], ["HOLECOUNT", "4097"]]);
  for (const [i, [x, y]] of [[0, 0], [50000, 0], [50000, 100], [0, 100]].entries()) {
    props.set("MVX" + i, String(x));
    props.set("MVY" + i, String(y));
  }
  // 直接构造互不相交的三角孔，验证超过旧上限后仍然保留每个岛的内环。
  for (let h = 0; h < 4097; h++) {
    props.set(`HOLE${h}VERTEXCOUNT`, "3");
    for (const [i, [x, y]] of [[1, 1], [1, 8], [8, 1]].entries()) {
      props.set(`H${h}VX${i}`, String(h * 10 + x!));
      props.set(`H${h}VY${i}`, String(y));
    }
  }
  const decode = () => {
    const { regions } = emptyAltiumBoard();
    assert.ok(commitAsciiRegion(props, [], regions, { maxMidIdx: 0, hasBottom: false }));
    return regions[0]!.holes;
  };
  const holes = decode();
  assert.equal(holes.length, 4097);
  assert.equal(holes[4096]![2]!.xMm, auToMmRaw(40968));
  props.set("HOLECOUNT", "0");
  assert.equal(decode().length, 0);
  props.set("HOLECOUNT", "2");
  props.set("HOLE0VERTEXCOUNT", "0");
  assert.deepEqual(decode(), [holes[1]]);
  // 老格式无计数，使用本岛连续坐标，不把缺少 Y 的末点补成零。
  props.delete("HOLECOUNT");
  props.delete("HOLE0VERTEXCOUNT");
  props.delete("H0VY2");
  props.delete("H2VX0");
  props.delete("HOLE2VERTEXCOUNT");
  assert.deepEqual(decode(), [holes[1]]);
});
