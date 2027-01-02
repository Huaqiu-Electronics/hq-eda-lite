import { projectFilms172 } from "../src/allegro/films172.js";
import { drawingShapes16 } from "../src/allegro/drawingShapes16.js";
import { linkBases16 } from "../src/allegro/baseLinks16.js";
import { readPins } from "../src/allegro/padScan.js";
import { NativeIndex } from "../src/allegro/objects.js";
import { type AllegroBoard, emptyPt, type AllegroPoly } from "../src/allegro/types.js";
import test from "node:test";
import assert from "node:assert/strict";
import { silkFilm16 } from "../src/allegro/silkFilm16.js";
import { silkLines16 } from "../src/allegro/silkLines16.js";
import { readOutlineText16 } from "../src/allegro/outlineText16.js";
import { AllegroUnits } from "../src/allegro/units.js";

const units = new AllegroUnits(3, 1000);
function put(b: Buffer, at: number, ...words: number[]) {
  words.forEach((v, i) => b.writeUInt32LE(v >>> 0, at + i*4));
}

function run(b: Buffer) {
  const board = { units, comps: [], copperCount: 2, plotNegByLayer: [false, false], filmOutlineByLayer: [true, true] };
  const widths = new Map<string, number>();
  const { placed, outlines, silkFaces, outlineFilms, drawingFilms, processFilms } = silkFilm16(b, 192, board, widths);
  const lines = silkLines16(b, board, 192, placed, widths, outlineFilms, drawingFilms);
  const drawings = drawingShapes16(b, 192, board, placed, drawingFilms);
  // 与正式导入保持一致，独立工艺片使用本片的板级与实例链及笔宽。
  for (const target of processFilms?.values() ?? []) {
    if (!target?.boardLayers) continue;
    const members = new Map([...target.boardLayers].map(c => [c,target]));
    lines.unshift(...silkLines16(b,board,192,placed,widths,[],members,target));
    drawings.push(...drawingShapes16(b,192,board,placed,members));
  }
  return { drawings, lines, placed, outlines, board, widths, silkFaces };
}

function placedSource() {
  const b = Buffer.alloc(1024);
  put(b, 0, 0x131504);
  put(b, 0x84, 90, 91);
  // FDEF -> unnumbered placement -> one bottom silk LINE with a directed ARC.
  put(b, 192, 0x1002b, 91);
  put(b, 224, 90, 92);
  put(b, 256, 0x1002d, 92, 91);
  put(b, 292, 93);
  put(b, 336, 0xf6090014, 93, 92, 92, 0, 94);
  put(b, 392, 0x40000001, 94, 93, 93, 0, 25, -1000, 0, 0, 1000);
  [0, 0, 1000].forEach((n, i) => {
    const tmp = Buffer.alloc(8);
    tmp.writeDoubleLE(n);
    put(b, 432 + i*8, tmp.readUInt32LE(4), tmp.readUInt32LE());
  });
  return b;
}

test("已放置实例的 OUTLINE 只按显式铜层出片，不重复板级线", () => {
  const b = placedSource();
  put(b,336,0xfd010014);
  const read = () => silkLines16(b,{units},192,new Set([92]),new Map(),
    [{use:"etch",onBottom:false,copperLayer:3,widthMm:0.15}]);
  const g = read()[0]!;
  assert.deepEqual([g.use,g.layerIndex,g.widthMm,g.pts[1]!.clockwise],["etch",3,0.025,true]);
  put(b,412,0);
  assert.equal(read()[0]!.widthMm,0.15);
  // 将同一条 LINE 迁回板级链，不能再作为实例发布。
  put(b,292,92);
  put(b,0x5c,101,93);
  put(b,344,101,101);
  assert.deepEqual(read(),[]);
});

test("Native16 placed silk retains thin strokes, signed coordinates and the original directed arc", () => {
  const b = placedSource();
  const { lines } = run(b);
  assert.equal(lines.length, 1);
  const g = lines[0]!;
  assert.deepEqual([g.onBottom, g.widthMm, g.pts[0]!.xMm], [true, 0.025, -1]);
  const p = g.pts[1]!;
  assert.deepEqual([p.isArc,p.cxMm,p.cyMm,p.radiusMm,p.clockwise], [true,0,0,1,true]);
  // Truncated, ambiguous, broken or cross-owner chains cannot be drawn.
  for (const [at, value] of [[224,91], [264,0], [344,0], [348,91], [400,94], [404,91], [452,0]]) {
    const bad = Buffer.from(b);
    put(bad, at!, value!);
    if (at === 452) put(bad, 448, 0);
    assert.deepEqual(run(bad).lines, []);
  }
  b.copy(b, 560, 392, 456);
  assert.deepEqual(run(b).lines, []);
});

test("Native16 text is selected by placement and reciprocal references, even for an unnamed part", () => {
  const b = placedSource();
  put(b, 300, 95);
  put(b,0xd4,119,120);
  put(b,512,0x80036,120,119,1);
  put(b, 548, 500, 400, 100);
  put(b, 600, 0xfa0d0030, 95, 92, 96, 0, 0x01010001, -500, 300);
  put(b, 660, 0xfa0d0031, 96, 95, -500, 300, 3 << 16);
  b.write("C*", 684);
  // A payload word with the wrapper tag and a null string pointer is not a wrapper.
  put(b, 720, 0x0f000030, 95, 92, 0);
  const read = () => readOutlineText16(b,192,units,[],run(b).placed,new Map([["SILK_BOTTOM",0.12]]));
  assert.deepEqual(read().map(v => [v.text,v.strokeMm,v.onBottom]), [["C*",0.12,true]]);
  put(b, 668, 97);
  assert.deepEqual(read(), []);
});

function filmSource(codes: number[], width = 104) {
  const b = Buffer.alloc(1024);
  put(b, 0, 0x131504);
  put(b, 0x74, 90, 91);
  put(b, 192, 0xfd010024, 91, 90, 90, 0, -100, -400, 300, 900);
  put(b, 0xac, 60, 61);
  put(b, 256, 0x1000038, 61, 60, 62, 0, 0, width);
  put(b, 320, 0x39, 62, 61, 63);
  codes.forEach((c,i) => put(b, 384 + 16*i, (c << 16) | 0x3a, 63+i, i+1 === codes.length ? 62 : 64+i));
  return b;
}

test("独立板框的默认笔宽不得读取内嵌名称", () => {
  for (const magic of [0x130204,0x130c03,0x131003,0x131504]) {
    const data = filmSource([0xfd01],123);
    put(data,0,magic);
    put(data,292,345);
    const result = silkFilm16(data,192,run(data).board,new Map());
    assert.equal(result.outlineFilms[0]?.widthMm,magic===0x131504 ? 0.123 : 0.345);
  }
});

test("放置键相同时检查 COMP 回指，仍有两个合法候选时不发布", () => {
  const data=placedSource();
  put(data,268,201);
  put(data,640,0x2d,92,91,202);
  const read=()=>silkLines16(data,{units},192,new Set([92]),new Map(),[],new Map(),undefined,new Map([[92,201]]));
  assert.equal(read().length,1);
  put(data,652,201);
  assert.equal(read().length,0);
});

test("copper text uses only the unique same-layer film and its versioned pen slot", () => {
  for (const magic of [0x130204,0x130c03,0x131003,0x131504]) {
    const b = filmSource([0x106,0x10c,0x112,0x101],123);
    put(b,0,magic);
    put(b,292,345);
    // 内嵌命名时 +24 属于名称。16.6 的 +36 已是其它字段。
    assert.equal(run(b).widths.get("ETCH/1"),magic === 0x131504 ? 0.123 : 0.345);
    put(b,264,71);
    put(b,512,0x38,71,60,72,0,0,123,0,0,345);
    put(b,580,0x39,72,71,73);
    [0x106,0x10c,0x112].forEach((c,i) => put(b,640+16*i,(c<<16)|0x3a,73+i,i===2 ? 72 : 74+i));
    assert.equal(run(b).widths.has("ETCH/1"),false);
  }
  for (const codes of [[0x106,0x10c,0x12],[0x106,0x10c],[0x106,0x10c,0x112,0x06]]) {
    assert.equal(run(filmSource(codes)).widths.has("ETCH/1"),false);
  }
});

test("Native16 film membership selects separate outline paths and preserves zero-width exclusions", () => {
  const copper = [0xfd01,0x106,0x10c,0x112];
  const board = run(filmSource(copper));
  assert.deepEqual(board.outlines.map(g => [g.use,g.layerIndex,g.widthMm,g.pts.length]), [["etch",1,0.104,4]]);
  assert.deepEqual(board.board.filmOutlineByLayer, [true,false]);
  const zero = run(filmSource(copper,0));
  assert.deepEqual(zero.outlines, []);
  assert.deepEqual(zero.board.filmOutlineByLayer, [true,false]);
  assert.deepEqual(run(filmSource([...copper,0xf101])).outlines, []);
  assert.deepEqual(run(filmSource([0xfd01,0x106,0x10c,0x12])).outlines, []);
  const mask = run(filmSource([0xfd01,0xfc12,0xfc0c,0xf309,0xed01]));
  assert.deepEqual(mask.drawings.map(g=>[g.use,g.onBottom]), [["soldermask",true]]);
  assert.equal(run(filmSource([0xfd01,0xfb12,0xfb0c,0xed09])).drawings[0]!.use, "pastemask");
  const silk = filmSource([0xf001,0xf609,0xfd01,0xfa0d]);
  assert.equal(run(silk).widths.get("SILK_BOTTOM"),0.104);
  put(silk,328,90);
  assert.deepEqual(run(silk).outlines, []);
});

test("Native16 BASE follows the live slots of a single network and preserves actual cutouts", () => {
  const buf = Buffer.alloc(1600);
  put(buf, 0, 0x131504);
  put(buf, 256, 0x150028, 81);
  put(buf, 288, 101, 0, 0, 0, 82);
  put(buf, 320, 0xc002c, 82, 81, 0, 0, 83);
  put(buf, 368, 0x37, 83, 82, 0, 100, 5, 4, 71, 0, 11, 2, 12);
  put(buf, 816, 0x60028, 11);
  put(buf, 896, 0x60228, 12);
  [[0,0,120,0], [120,0,120,100], [120,100,0,100], [0,100,0,0]].forEach((v,i) =>
    put(buf, 980+40*i, 21, 101+i, i===3 ? 81 : 102+i, 81, 0, 0, ...v));
  function decode(data: Buffer) {
    const pours: AllegroPoly[] = [11,12].map(sourceKey => ({
      sourceKey, layerIndex: 0, netName: "GND", pts: [], holes: [[]],
    }));
    linkBases16(data, 256, { units, pours, copperCount: 2, nets: [{ key: 71, name: "GND" }] });
    return pours;
  }
  // A separate 0x26 object may occur between the boundary and the member table.
  const tableBridge = Buffer.from(buf);
  put(tableBridge,304,84);
  put(tableBridge,1200,0x26,84,82,99,0);
  assert.ok(decode(tableBridge).every(p => p.sourceOuter?.length === 5));
  // 多级 next 必须到达同一回指表。第二跳的断链、循环和键冲突全部拒绝。
  const chain = Buffer.from(tableBridge);
  put(chain,1208,85);
  put(chain,1220,0x26,85,82,91,0);
  assert.deepEqual(decode(chain), decode(buf));
  for (const next of [0,84,85,86]) {
    const bad = Buffer.from(chain);
    put(bad,1228,next);
    assert.ok(decode(bad).every(p => !p.sourceOuter));
  }
  for (const kind of [0x26,0xc002c]) {
    const bad = Buffer.from(chain);
    put(bad,1240,kind,85,82,0,0,83);
    assert.ok(decode(bad).every(p => !p.sourceOuter));
  }
  put(tableBridge,1208,83);
  assert.ok(decode(tableBridge).every(p => !p.sourceOuter));
  put(tableBridge,1208,82);
  put(tableBridge,328,84);
  assert.ok(decode(tableBridge).every(p => !p.sourceOuter));
  const pours = decode(buf);
  assert.equal(pours[0]!.sourceOuter?.length, 5);
  assert.equal(pours[0]!.sourceOuter, pours[1]!.sourceOuter);
  for (const p of pours) {
    assert.deepEqual(p.holes, [[]]);
    assert.deepEqual(p.sourceHoles, []);
  }
  // 前两页各一岛，只有末页持有 NET。空闲槽通过一基索引串联，不能当成对象。
  const pages = Buffer.alloc(2800);
  buf.copy(pages);
  put(pages,380,84,100,3,2,11,3,0);
  put(pages,1600,0x37,84,83,85,100,1,0,12);
  put(pages,2040,0x37,85,84,0,100,1,0,71);
  // 仅 BOUNDARY 直接引用的闭合内环进入 BASE。ACTUAL 的派生孔保持独立。
  put(pages,284,87);
  put(pages,1200,0x150034,87,81,81,0,111,0,0);
  [[20,20,20,40],[20,40,40,40],[40,40,40,20],[40,20,20,20]].forEach((v,i)=>
    put(pages,1240+40*i,21,111+i,i===3?87:112+i,87,0,0,...v));
  // 字节流里有段头及相同父键，但两条链都没有引用这些段。
  // 非零宽度不能从无关记录传播到同组所有岛。
  const detached = Buffer.from(pages);
  put(detached,2300,21,205,81,81,0,17,1,2,3,4);
  put(detached,2340,1,206,87,87,0,21,1,2,3,4);
  assert.ok(decode(detached).every(p => p.sourceOuter?.length===5 && p.sourceHoles?.length===1));
  // 外环和永久孔的真实段仍然逐一检查，不能只检查首段。
  for (const offset of [1040,1300]) {
    const stroked = Buffer.from(detached);
    put(stroked,offset,17);
    assert.ok(decode(stroked).every(p => !p.sourceOuter && !p.sourceHoles));
  }
  // 带位 30 的 0x15 仍为直线，永久孔中的一条合法短边不能使整组失联。
  const flagged = Buffer.from(pages);
  put(flagged,1280,0x40000015);
  assert.deepEqual(decode(flagged),decode(pages));
  for (const [at,value] of [[1280,0x20000015],[1292,81],[1300,1],[1304,21]] as const) {
    const invalid = Buffer.from(flagged);
    put(invalid,at,value);
    assert.ok(decode(invalid).every(p => !p.sourceOuter && !p.sourceHoles));
  }
  // 层号等于叠层数时无效。相同键落在另一有效层时仍须拒绝歧义。
  for (const [tag,key] of [[0x060028,11],[0x150028,81],[0x150034,87]] as const) {
    const duplicate = Buffer.from(pages);
    put(duplicate,2300,tag | (2 << 24),key,81,81);
    assert.deepEqual(decode(duplicate),decode(pages));
    put(duplicate,2300,tag | (1 << 24));
    assert.ok(decode(duplicate).every(p => !p.sourceOuter && !p.sourceHoles));
  }
  const multiPage=decode(pages);
  assert.equal(multiPage[0]!.sourceOuter,multiPage[1]!.sourceOuter);
  assert.equal(multiPage[0]!.sourceHoles,multiPage[1]!.sourceHoles);
  assert.equal(multiPage[0]!.sourceHoles?.length,1);
  assert.equal(multiPage[0]!.sourceHoles![0]!.length,5);
  assert.deepEqual(multiPage[0]!.holes,[[]]);
  // 单弧永久孔从下方起笔且顺时针，转为与 V5 相同的三段逆时针圆。
  const circle = Buffer.from(pages);
  put(circle,1220,201);
  put(circle,2500,0x40000001,201,87,87,0,0,30,20,30,20);
  [30,30,10].forEach((value,i) => {
    const bits = Buffer.alloc(8);
    bits.writeDoubleLE(value);
    put(circle,2540+i*8,bits.readUInt32LE(4),bits.readUInt32LE(0));
  });
  const hole = decode(circle)[0]!.sourceHoles![0]!;
  assert.equal(hole.length,4);
  assert.deepEqual(hole[0],hole[3]);
  assert.equal(hole[0]!.xMm,units.rawToMm(30)+units.rawToMm(10));
  assert.ok(hole.every(p => p.isArc && !p.clockwise && p.radiusMm===units.rawToMm(10)));
  // 错误前驱、页环、跨页重键、空闲环、异层孔、父键错误、段断裂均拒绝整个组。
  for (const [at,value] of [[1608,82],[2052,83],[1628,11],[1604,85],[400,2],
                             [1200,0x1150034],[1208,87],[1212,82],[1252,81],[1248,0],[284,0]]) {
    const bad=Buffer.from(pages);
    put(bad,at!,value!);
    assert.ok(decode(bad).every(p=>!p.sourceOuter && !p.sourceHoles));
  }
  // 缺失的永久孔和不完整的对象链同样不能发布部分来源。
  for (const [at, value] of [[400,4], [412,19], [328,84], [376,90], [896,0x1060028],
                              [392,6], [384,101], [992,19], [1000,10], [396,88]]) {
    const bad = Buffer.from(buf);
    put(bad, at!, value!);
    assert.ok(decode(bad).every(p => !p.sourceOuter && !p.sourceHoles));
  }
  put(buf,1200,0x150034,87,0,81);
  assert.ok(decode(buf).every(p => !p.sourceOuter));
});

test("Native16 keeps a full turn and contiguous constant-width lines intact", () => {
  const b = placedSource();
  put(b, 424, -1000, 0);
  const circle = run(b).lines[0]!;
  assert.deepEqual([circle.radiusMm, circle.pts.length, circle.closed], [1,1,true]);
  put(b, 392, 21, 94, 95, 93, 0, 25, 0,0,100,0);
  put(b, 480, 22, 95, 93, 93, 0, 25, 100,0,100,100);
  assert.equal(run(b).lines[0]!.pts.length, 3);
  put(b, 500, 26);
  assert.deepEqual(run(b).lines.map(g => g.widthMm), [0.025,0.026]);
});

test("Native16 resolves separate reference and silk films per side", () => {
  const bare = run(filmSource([0xf101,0xfd01,0xf709]));
  assert.deepEqual([...bare.silkFaces], [[false,false]]);
  assert.deepEqual([...run(filmSource([0xf001,0xfd01,0xf609,0xfa0d])).silkFaces], [[true,true]]);
  assert.equal(run(filmSource([0xfd01,0xf709,0xfb0d])).silkFaces.size, 0);
  assert.equal(run(filmSource([0xfd01,0xf709,0xf001])).silkFaces.size, 0);
  assert.equal(run(filmSource([0xfd01,0xf709,0xf101,0xf401])).silkFaces.size, 0);
  const b = filmSource([0xf101,0xfd01,0xf709]);
  put(b, 264, 81);
  put(b, 720, 0x38, 81, 60, 82, 0, 0, 50);
  put(b, 760, 0x39, 82, 81, 83);
  put(b, 800, 0xfd01003a, 83, 84);
  put(b, 816, 0xf709003a, 84, 85);
  put(b, 832, 0xf101003a, 85, 82);
  assert.equal(run(b).silkFaces.size, 0);
});

test("Native16 placed BOARD silk retains the source side without creating placement graphics", () => {
  const b = placedSource();
  put(b,336,0xf1010014);
  const [g] = run(b).lines;
  assert.deepEqual([g!.onBottom,g!.placeWith,g!.pts[1]!.isArc], [false,undefined,true]);
});

test("Native16 projects LINE on PIN-only mask and paste films using explicit width first", () => {
  for (const [use,codes] of [
    ["pastemask", [0xec09,0xfa0c,0xfd01]],
    ["soldermask", [0xfc0c,0xf309,0xed01,0xfd01]],
  ] as const) {
    const b = filmSource([...codes]);
    put(b,0x5c,110,111);
    put(b,560,0xfd010014,111,110,110,0,112);
    put(b,600,21,112,111,111,0,0,0,0,1000,0);
    const [g] = run(b).lines;
    assert.deepEqual([g!.use, g!.onBottom, g!.widthMm], [use,true,0.104]);
    put(b,620,77);
    assert.equal(run(b).lines[0]!.widthMm,0.077);
  }
});

test("Native16 board-owned PACKAGE text requires a resolved film and reciprocal string", () => {
  const b = filmSource([0xfd01,0xf101,0xf709]);
  put(b,0x8c,94,95);
  put(b,0xd4,119,120);
  put(b,512,0x80036,120,119,1);
  put(b,548,500,400,100);
  put(b,568,50);
  put(b,600,0xf7090030,95,94,96,0,0x10001,-500,300,0,225000);
  put(b,660,0xf7090031,96,95,-500,300,3<<16);
  b.write("AB",684);
  const read = (faces: Map<boolean,boolean>) =>
    readOutlineText16(b,192,units,[],new Set(),new Map(),0,faces);
  assert.deepEqual(read(new Map([[true,false]])), []);
  assert.deepEqual(read(run(b).silkFaces).map(t=>[t.text,t.angleDeg,t.strokeMm]), [["AB",225,0.05]]);
  put(b,668,97);
  assert.deepEqual(read(run(b).silkFaces), []);
});

test("Native16 inline FILM names do not supply width, rotated RECT keeps its first corner", () => {
  const b = filmSource([0xfd01,0xf101,0xf709,0xfb0d,0xfb02]);
  put(b,0,0x130204);
  b.write("SILKSCREEN",272);
  put(b,292,60);
  put(b,192,0xf1010024);
  put(b,240,90000);
  const [rect] = run(b).drawings;
  assert.deepEqual([rect!.widthMm,rect!.filled,rect!.pts.length], [0.06,false,4]);
  assert.ok(Math.abs(rect!.pts[0]!.xMm + 1.4) < 1e-12);
  assert.deepEqual([rect!.pts[3]!.xMm,rect!.pts[3]!.yMm], [-0.1,-0.4]);
  put(b,200,91);
  assert.deepEqual(run(b).drawings, []);
});

test("Native16 only emits declared board lines, including standalone OUTLINE and mask", () => {
  for (const [codes, layer, use] of [
    [[0xfd01], 0xfd01, "outline"],
    [[0xee01,0xfd0c,0xfd12], 0xee01, "soldermask"],
    [[0xfb11,0xfb0d,0xf709,0xfb03,0xfb02], 0xf101, undefined],
  ] as const) {
    const b = filmSource([...codes],0);
    put(b,0x5c,110,111);
    put(b,560,(layer << 16) | 0x14,111,110,110,0,112);
    put(b,600,21,112,111,111,0,10,0,0,1000,0);
    assert.deepEqual(run(b).lines.map(g => [g.use,g.widthMm]), use ? [[use,0.01]] : []);
    put(b,620,0);
    assert.deepEqual(run(b).lines, []);
  }
});

test("Native16 mask SHAPE requires a filled source chain, closed edges and matching owner", () => {
  const b = filmSource([0xed01,0xfc0c,0xfc12],0);
  put(b,0x54,110,111);
  put(b,512,0xed010028,111,110,110,0,0,0,0,112,0,1);
  put(b,600,21,112,113,111,0,0,0,0,1000,0);
  put(b,660,21,113,114,111,0,0,1000,0,0,1000);
  put(b,720,21,114,111,111,0,0,0,1000,0,0);
  assert.deepEqual(run(b).drawings.map(g => [g.use,g.onBottom,g.filled,g.pts.length]), [["soldermask",true,true,3]]);
  for (const [at,v] of [[552,0],[524,109],[728,112],[612,110],[756,15]] as const) {
    const bad = Buffer.from(b);
    put(bad,at,v);
    assert.deepEqual(run(bad).drawings, []);
  }
});

// ASSEMBLY_BOTTOM may include both OUTLINE and the top BOARD mask member.
// Project the same source LINE independently to the two declared films.
test("Native16 shared mask and outline members preserve their destination face", () => {
  const b = filmSource([0xfc0d,0xfc09,0xfd01,0xee01]);
  put(b,264,81);
  put(b,720,0x38,81,60,82,0,0,50);
  put(b,760,0x39,82,81,83);
  // This second group is an independent top soldermask, with no OUTLINE.
  put(b,800,0xfd12003a,83,84);
  put(b,816,0xfd0c003a,84,85);
  put(b,832,0xf409003a,85,86);
  put(b,848,0xee01003a,86,82);
  put(b,0x5c,110,111);
  put(b,560,0xee010014,111,110,110,0,112);
  put(b,600,21,112,111,111,0,0,0,0,1000,0);
  // A zero-width segment inherits the default for each separate destination.
  const lines = () => run(b).lines.map(g => [g.use,g.onBottom,g.widthMm]);
  assert.deepEqual(lines(), [["soldermask",false,0.05],["assembly",true,0.104]]);
  // Changing only the subclass leaves the standalone mask unaffected.
  put(b,560,0xfd010014);
  assert.deepEqual(lines(), [["assembly",true,0.104]]);
});

// A placed BOARD GEOMETRY SHAPE can share a list with a flagged record.
// Its holes use the SHAPE key, not the placement key, as their sentinel.
test("Native16 grouped figure holes retain their own parent and directed edges", () => {
  const b = filmSource([0xfb0d,0xf709,0xf101]);
  put(b,512,0xf1010028,111,121,110,0,0,0,115,112,0,1);
  put(b,560,0xfc0b0228,121,110,110);
  // Outer triangular ring.
  put(b,600,21,112,113,111,0,0,0,0,1000,0);
  put(b,660,21,113,114,111,0,0,1000,0,0,1000);
  put(b,720,21,114,111,111,0,0,0,1000,0,0);
  // The inner triangle is linked to VOID 115, on the same film as its parent.
  put(b,780,0xf1010034,115,111,111,0,116);
  put(b,820,21,116,117,115,0,0,100,100,100,200);
  put(b,872,21,117,118,115,0,0,100,200,200,100);
  put(b,920,21,118,115,115,0,0,200,100,100,100);
  // Placed instance 110 owns the entire list including the non-drawing tail.
  put(b,0x84,90,91);
  put(b,192,0x2b,91);
  put(b,224,90,110);
  put(b,960,0x2d,110,91,0);
  put(b,1012,111);
  const [shape] = run(b).drawings;
  assert.deepEqual([shape!.use,shape!.pts.length,shape!.holes?.[0]?.length], ["silk",3,3]);
  // A broken tail, cross-layer hole or foreign edge invalidates the whole figure.
  for (const [at,v] of [[568,121],[780,0xf0010034],[788,0],[792,110],[832,111]] as const) {
    const bad = Buffer.from(b);
    put(bad,at,v);
    assert.deepEqual(run(bad).drawings, []);
  }
});

test("Native16 placement film uses complete membership, rotated FRECT and source pen width", () => {
  const codes = [0xfd01,0xfd0f,0x000f,0xfd0d,0xfb0d,0x000c,0xfd09,0xfb09,0xf709,0xf209,0xf901,0xf101];
  const b = filmSource(codes,0);
  const { board, widths } = run(b);
  const resolve = (buf: Buffer) => silkFilm16(buf,192,board,widths).placementFilm;
  assert.equal(resolve(filmSource(codes.slice(1))), undefined);
  assert.equal(resolve(filmSource([...codes,0xfa02])), undefined);
  const view = resolve(b)!;
  const members = new Map([...view.boardLayers!].map(code => [code,view]));
  assert.equal(view.use,"placement");
  // FRECT has a distinct layout, with its local rotation at +56.
  put(b,0x54,101,102);
  put(b,600,0xfd0f000e,102,101,101);
  put(b,628,1000,2000,3000,3000);
  put(b,656,90000);
  const figures = () => drawingShapes16(b,192,board,new Set(),members);
  const pts = figures()[0]!.pts;
  assert.equal(pts.length,4);
  for (const [i,[x,y]] of ([[0,2],[0,4],[1,4],[1,2]] as const).entries()) {
    assert.ok(Math.abs(pts[i]!.xMm-x) < 1e-12 && Math.abs(pts[i]!.yMm-y) < 1e-12);
  }
  put(b,612,201);
  assert.deepEqual(figures(),[]);
  // An unrelated production film must never supply a default width.
  const fixture = placedSource();
  put(fixture,336,0xf2090014);
  put(fixture,412,1);
  const paths = silkLines16(fixture,board,192,run(fixture).placed,widths,[],members,view);
  assert.deepEqual(paths.map(g => g.widthMm),[0.001]);
  assert.ok(paths.every(g => g.use === "placement"));
});

// 17.2 uses the same reciprocal FILM groups as Native16 but different object offsets.
function filmBoard172(b: Buffer) {
  const board = { ...run(b).board, gfx:[], texts:[], vias:[{
    layerGeometries: [0,-1,-2,-3,-4].map(layerIndex => ({ layerIndex })),
  }] } as unknown as import("../src/allegro/types.js").AllegroBoard;
  projectFilms172(b,192,board);
  return board;
}

test("17.2 PIN mask excludes only that side's VIA slot and requires an intact group", () => {
  const mask = (codes: number[]) => {
    const b = filmSource(codes);
    put(b,0,0x140400);
    return b;
  };
  const members = [0xfd01,0xfc0c,0xf309];
  const b = mask(members);
  const slots = (data: Buffer) => filmBoard172(data).vias[0]!.layerGeometries.map(l => l.layerIndex);
  assert.deepEqual(slots(b),[0,-1,-3,-4]);
  assert.deepEqual(slots(mask([...members,0xfc12])),[0,-1,-2,-3,-4]);
  put(b,328,1001);
  assert.deepEqual(slots(b),[0,-1,-2,-3,-4]);
});

test("17.2 放置键重名时按 FDEF 验证，定义相同的冲突仍拒绝", () => {
  const b = filmSource([0xfd01,0xfb0d,0xf709],10);
  put(b,0,0x140400);
  put(b,496,0x2d,150,0,177);
  put(b,548,151);
  put(b,600,0xf7090030,151,150,150,0,0x30001,0,152,0,0,1500,-500,0,90000);
  put(b,660,0xf7090031,152,151,1500,-500,0x30000,0x3241);
  put(b,724,0x80036,170,0,0,1);
  put(b,764,700,500,200,0,0,100);
  put(b,852,0x2d,150,0,178);
  function labels() {
    const board = { ...run(b).board, gfx:[], texts:[], vias:[], comps:[{key:150,definitionKey:177}] } as unknown as import("../src/allegro/types.js").AllegroBoard;
    projectFilms172(b,192,board);
    return board.texts.map(t=>t.text);
  }
  assert.deepEqual(labels(),["A2"]);
  put(b,864,177);
  assert.deepEqual(labels(),[]);
});

test("17.2 outline uses LINE +24 and exact edge widths; STR_WRAP strips its terminator", () => {
  const b = filmSource([0xfd01,0xfb0d,0xf709],10);
  put(b,0,0x140400);
  put(b,0x5c,120,121);
  put(b,496,0xfd010014,121,120,120,0,0,122);
  put(b,536,0x15,122,121,121,0,0,0,-2000,3000,4000,3000);
  put(b,0x8c,150,151);
  put(b,600,0xf7090030,151,150,150,0,0x30001,0,152,0,0,1500,-500,0,90000);
  put(b,660,0xf7090031,152,151,1500,-500,0x30000,0x3241);
  put(b,724,0x80036,170,0,0,1);
  put(b,764,700,500,200,0,0,100);
  const board = filmBoard172(b);
  assert.deepEqual(board.gfx.map(g => [g.use,g.widthMm,g.pts[0]!.xMm]),[["silk",0.01,-2]]);
  assert.deepEqual(board.texts.map(t => [t.text,t.align,t.angleDeg,t.yMm]),[["A2","center",90,-0.5]]);
  put(b,560,35);
  assert.equal(filmBoard172(b).gfx[0]!.widthMm,0.035);
  put(b,548,999);
  put(b,668,999);
  assert.deepEqual(filmBoard172(b).gfx,[]);
  assert.deepEqual(filmBoard172(b).texts,[]);
});

test("工艺片保持带状态 RECT 的后继、SHAPE 的弧弦孔和完整父链", () => {
  const b = filmSource([0xfd01,0xfd0c,0xee01]);
  put(b,0x78,93);
  put(b,512,0xfd0a0224,93,91,90);
  put(b,0x54,110,111);
  put(b,568,0xee010228,111,110,110,0,0,0,115,112,0,1);
  put(b,620,21,112,113,111,0,0,0,0,1000,0);
  put(b,668,21,113,114,111,0,0,1000,0,0,1000);
  put(b,716,21,114,111,111,0,0,0,1000,0,0);
  put(b,764,0xee010034,115,111,111,0,116);
  put(b,804,1,116,117,115,0,0,100,200,300,200);
  [200,200,100].forEach((value,i) => {
    const bits = Buffer.alloc(8);
    bits.writeDoubleLE(value);
    put(b,844+i*8,bits.readUInt32LE(4),bits.readUInt32LE());
  });
  put(b,896,22,117,115,115,0,0,300,200,100,200);
  const figures = run(b).drawings;
  assert.deepEqual(figures.map(g => g.pts.length),[4,3]);
  assert.deepEqual(figures[1]!.holes![0]!.map(p => p.isArc),[true,false]);
  // 拒绝断链、错父键、两直线折返和不闭合的弦。
  for (const [at,n] of [[520,93],[524,110],[804,21],[908,111],[928,101]] as const) {
    const bad = Buffer.from(b);
    put(bad,at,n);
    assert.equal(run(bad).drawings.length,1);
  }
});

test("空钢网槽不按名称展开，也不缩放铜 FIG22", () => {
  const b = Buffer.alloc(768);
  put(b,192,0x2d,101);
  put(b,232,102);
  put(b,288,0x32,102,0,0,0,101,101,0,103);
  put(b,384,0x0d,103,201,0,0,0,104);
  put(b,480,0x1c,104,0,202);
  put(b,528,1<<16);
  const names = new Map([[201,"1"],[202,"S315P4S130"]]);
  const index = new NativeIndex(b,names,192);
  index.owners.set(101,100);
  const outline = [[0,0],[1,0],[0,1]].map(([xMm,yMm]) => ({...emptyPt(),xMm:xMm!,yMm:yMm!}));
  const layers = [{layerIndex:0,sizeXMm:1,sizeYMm:1,figType:22,outline}];
  const reader = {read: () => ({xMm:1,yMm:1,drillMm:0,figType:22,hasCopper:true,layers})};
  for (const name of ["S315P4S130","R40_120P2S40","other"]) {
    names.set(202,name);
    const [pin] = readPins(index,{units,notes:[]} as unknown as AllegroBoard,reader);
    assert.equal(pin!.stackName,name);
    assert.deepEqual(pin!.layerGeometries.map(g => g.layerIndex),[0]);
  }
});

test("LINE 只接收唯一回指本父键的段，重复同父拒绝整链", () => {
  const b = placedSource();
  const read = () => silkLines16(b,{units},192,new Set([92]),new Map());
  const original = read();
  assert.equal(original.length,1);
  // 即使另一个载荷含相同的段头与段键，也必须保留原有向弧。
  put(b,512,0x16,94,96,96);
  assert.deepEqual(read(),original);
  put(b,600,0x16,94,93,93);
  assert.deepEqual(read(),[]);
});

test("模式 2 的闭合边框和独立填充线按源宽成组提交", () => {
  const b = Buffer.alloc(1024);
  put(b,0,0x131504);
  put(b,0x54,100,101);
  put(b,192,0xf1010028,101,100,100,0,0,0,0,110,120,2);
  put(b,256,0x15,110,111,101,0,25,0,0,500,0);
  put(b,296,0x16,111,112,101,0,25,500,0,0,500);
  put(b,336,0x17,112,101,101,0,25,0,500,0,0);
  // 填充线独立于外框，保留每段实际端点。
  put(b,384,0xf1010020,120,101,121);
  put(b,424,0x15,121,122,120,0,30,0,100,400,100);
  put(b,464,0x15,122,120,120,0,35,0,200,300,200);
  const read = () => drawingShapes16(b,192,{units},new Set(),
    new Map([[0xf101,{use:"silk",onBottom:false,widthMm:0.15}]]));
  const paths = read();
  assert.deepEqual(paths.map(g=>g.widthMm),[0.025,0.025,0.025,0.03,0.035]);
  assert.ok(paths.every(g=>!g.closed && !g.filled && g.pts.length===2));
  assert.deepEqual(paths[4]!.pts.map(p=>[p.xMm,p.yMm]),[[0,0.2],[0.3,0.2]]);
  // 异层、错父、自环、开口、缺线均不能退化成实填或部分出片。
  for (const [at,value] of [[384,0xf0010020],[392,99],[472,122],[368,1],[396,120]] as const) {
    const old = b.readUInt32LE(at);
    put(b,at,value);
    assert.deepEqual(read(),[]);
    put(b,at,old);
  }
});

test("文字链能区分 PIN 首键、属性键、先出现的 STR 键和真实重键", () => {
  const b = placedSource();
  put(b,0xd4,119,120);
  put(b,512,0x80036,120,119,1);
  put(b,548,500,400,100);
  put(b,600,0xfa0d0030,95,92,96,0,0x01010001,-500,300);
  put(b,660,0xfa0d0031,96,95,-500,300,3<<16);
  b.write("C*",684);
  const read = () => readOutlineText16(b,192,units,[],new Set([92]),new Map([["SILK_BOTTOM",0.12]])).map(t=>t.text);
  // 实例 PIN 首键的下一字是文字首键。只有 PIN 回指正确才能排除假包装。
  put(b,296,0x21510030,95,0,99);
  put(b,768,0xc0032,0x21510030,0,0,0,92,92);
  assert.deepEqual(read(),["C*"]);
  put(b,792,93);
  assert.deepEqual(read(),[]);
  // 属性键后面恰好是下一包装的键。
  put(b,296,0,0x16e20030);
  put(b,832,0x1990003,0x16e20030,95,3,11);
  assert.deepEqual(read(),["C*"]);
  // 字串位于包装之前，须核对回指、图层和原点。
  put(b,300,95);
  put(b,832,0,0,0,0,0);
  put(b,612,0x19830030);
  b.copy(b,456,660,688);
  put(b,460,0x19830030);
  assert.deepEqual(read(),["C*"]);
  b.copy(b,864,600,640);
  assert.deepEqual(read(),[]);
});

test("17.2 SHAPE 按父键解析轮廓段，同父重键拒绝整链", () => {
  const b = Buffer.alloc(768);
  put(b,0,0x140400);
  put(b,0x74,100,101);
  put(b,192,0xfd090028,101,100,100,0,0,0,0,0,0,110);
  put(b,256,0x15,110,111,101,0,0,0,0,0,500,0);
  put(b,304,0x16,111,112,101,0,0,0,500,0,0,500);
  put(b,352,0x17,112,101,101,0,0,0,0,500,0,0);
  const read = () => drawingShapes16(b,192,{units},new Set(),
    new Map([[0xfd09,{use:"assembly",onBottom:false,widthMm:0.15,process:true}]]));
  const original = read();
  assert.equal(original.length,1);
  assert.equal(original[0]!.pts.length,3);
  put(b,416,1,111,111,0);
  put(b,512,0x16,111,112,102);
  assert.deepEqual(read(),original);
  put(b,524,101);
  assert.deepEqual(read(),[]);
});

test("17.2 段的 next 低字与 LINE 类型重合时必须按放置回指解链", () => {
  const b = Buffer.alloc(768);
  put(b, 0, 0x140400);
  put(b, 192, 0x1002d, 92, 91);
  put(b, 192 + 44, 93);
  put(b, 256, 0xfa0d0014, 93, 92, 92, 0, 0, 94);
  const view = {use:"silk" as const, onBottom:true, widthMm:0.2, boardLayers:new Set([0xfa0d])};
  const read = () => silkLines16(b, {units}, 192, new Set([92]), new Map(), [], new Map(), view);
  // 仅重新编号第二段。第一段的 next 和 parent 连读时会出现伪 LINE 头。
  for (const next of [95, 0x12340014]) {
    put(b, 320, 0x15, 94, next, 93, 0, 0, 200, 0, 0, 1000, 0);
    put(b, 384, 0x17, next, 93, 93, 0, 0, 200, 1000, 0, 1000, 1000);
    assert.deepEqual(read().map(line => line.pts.map(p => [p.xMm,p.yMm])), [[[0,0],[1,0],[1,1]]]);
  }
  // 第二条同键且同父的 LINE 仍是歧义，必须拒绝整条链。
  put(b, 512, 0xfa0d0014, 93, 92, 92, 0, 0, 94);
  assert.deepEqual(read(), []);
});

// 同层的其它 FILM 也可能声明板框，只有已选定铜片可以把它投影为铜。
test("17.2 同层未选中的铜片不贡献 OUTLINE 和笔宽", () => {
  const b = filmSource([0xfd01,6,12,18],104);
  put(b,0,0x140400);
  // 17.2 LINE 的首段键在 +24，段宽为零时使用所选铜片的笔宽。
  put(b,0x74,0,0);
  put(b,0x5c,110,111);
  put(b,600,0xfd010014,111,110,110,0,0,112);
  put(b,664,0x15,112,111,111,0,0,0,0,0,1000,0);
  const read = (outline: boolean) => {
    const board = { ...run(b).board,gfx:[],texts:[],vias:[] } as unknown as AllegroBoard;
    projectFilms172(b,192,board,[{name:"SELECTED",width:75,outline,negative:false,
      etchAfterPads:false,tooling:false,composite:false,pin:true,via:true}]);
    return board.gfx.filter(g=>g.use==="etch");
  };
  assert.equal(read(false).length,0);
  assert.deepEqual(read(true).map(g=>g.widthMm),[0.075]);
});

// 0xfd01 由两种布局的板级 LINE 表确定。非轴向起点无法由圆心与半径还原。
test("铜片 OUTLINE 的单弧保留起笔点和旋向，断开的段链不能出线", () => {
  for (const shift of [0,4]) for (const clockwise of [true,false]) {
    const buf=Buffer.alloc(640);
    put(buf,0,shift ? 0x140400 : 0x131504);
    put(buf,0x5c,90,91);
    put(buf,192,0xfd010014,91,90,90);
    put(buf,212+shift,92);
    put(buf,300,clockwise ? 0x40000001 : 1,92,91,91);
    put(buf,320+shift,0,300,-400,300,-400);
    const value=Buffer.alloc(8);
    value.writeDoubleLE(500);
    put(buf,356+shift,value.readUInt32LE(4),value.readUInt32LE(0));
    // 两种布局分别由直接铜片和独立 OUTLINE 投影。
    const film={use:"etch" as const,onBottom:false,widthMm:0.00254,copperLayer:0};
    const view=shift ? {...film,use:"outline" as const,boardLayers:new Set([0xfd01])} : undefined;
    const read=()=>silkLines16(buf,{units,filmOutlineByLayer:[false]},192,new Set(),new Map(),[film],new Map(),view);
    const [g]=read();
    assert.equal(g!.radiusMm,undefined);
    assert.equal(g!.widthMm,0.00254);
    assert.deepEqual(g!.pts.map(p=>[p.xMm,p.yMm]),[[0.3,-0.4],[0.3,-0.4]]);
    assert.equal(g!.pts[1]!.clockwise,clockwise);
    assert.equal(g!.pts[1]!.radiusMm,0.5);
    put(buf,308,93);
    assert.deepEqual(read(),[]);
  }
});

test("含 OUTLINE 的丝印仍按源面读取完整板级填充，不能把弧前的折线画到反面", () => {
  for (const bottom of [false, true]) {
    const code = bottom ? 0xf001 : 0xf101;
    const b = filmSource([code, 0xfd01, bottom ? 0xf609 : 0xf709, bottom ? 0xfa0d : 0xfb0d]);
    // 板级填充与板框属于不同链，三条边回到唯一父键。
    put(b, 0x54, 101, 102);
    put(b, 512, (code << 16) | 0x28, 102, 101, 101, 0, 0, 0, 0, 103, 0, 1);
    put(b, 600, 21, 103, 104, 102, 0, 0, 0, 0, 100, 0);
    put(b, 640, 22, 104, 105, 102, 0, 0, 100, 0, 0, 100);
    put(b, 680, 23, 105, 102, 102, 0, 0, 0, 100, 0, 0);
    const shapes = run(b).drawings;
    assert.deepEqual(shapes.map(g => [g.use, g.onBottom, g.filled, g.pts.length]), [["silk", bottom, true, 3]]);
    // 断链不可把残余直线闭合为填充。
    put(b, 688, 0);
    assert.equal(run(b).drawings.length, 0);
    // 同一条板级链上的实心矩形有独立类型，坐标为原生对角点。
    put(b, 512, (code << 16) | 0x0e, 102, 101, 101, 0, 0, 0, -100, 200, 300, 400);
    const [rect] = run(b).drawings;
    assert.equal(rect?.onBottom, bottom);
    assert.equal(rect?.filled, true);
    assert.deepEqual(rect?.pts.map(p => [Math.round(1000*p.xMm), Math.round(1000*p.yMm)]),
      [[-100,400],[300,400],[300,200],[-100,200]]);
  }
});
