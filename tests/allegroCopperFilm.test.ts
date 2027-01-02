import assert from "node:assert/strict";
import test from "node:test";
import { emptyPt, type AllegroGfx } from "../src/allegro/types";
import { copperFilms, resolveOutlinePens } from "../src/allegro/copperFilm";
import { copperPlotOptions, filmYesFlagsForLayers } from "../src/allegro/artworkSuppress";
import { AllegroUnits } from "../src/allegro/units";
import { silkFilm16 } from "../src/allegro/silkFilm16";

const start = 0x100;
const names = new Map([[41,"plane-a"],[42,"drawing"],[43,"Other"]]);
const layers = ["TOP","SIG9"];

/** Build a typed sentinel chain with unrelated record keys and a real group backlink. */
function fixture(rows: number[][], inline: boolean | number = false) {
  const b = Buffer.alloc(start+rows.length*256);
  const put = (offset:number, value:number) => b.writeUInt32LE(value,offset);
  put(0, inline === true ? 0x130c03 : inline === false ? 0x131504 : inline);
  put(0xac,99);
  put(0xb0,100);
  rows.forEach((codes,i) => {
    const film = start+256*i, group = 200+i, first = 300+16*i;
    put(film,0x03010038);
    put(film+4,100+i);
    put(film+8,i === rows.length-1 ? 99 : 101+i);
    put(film+12,group);
    if (inline) b.write("plane-a",film+16); else put(film+16,41+i);
    put(film+(inline ? 36 : 24),750);
    put(film+64,0x39);
    put(film+68,group);
    put(film+72,100+i);
    put(film+76,first);
    codes.forEach((code,j) => {
      const at = film+80+j*16;
      put(at,code*65536+0x3a);
      put(at+4,first+j);
      put(at+8,j === codes.length-1 ? group : first+j+1);
    });
  });
  return b;
}

const copper = [0x112,0x10c,0x106];
const read = (b: Buffer) => copperFilms(b,start,names,layers);

test("负片板框只按本层最后一个盘类确定后置阶段，独立于 ETCH",()=>{
  for (const inline of [false,true]) {
    const late = read(fixture([[0x106,0x10c,0x112,0xfd01]],inline))[1]!;
    assert.equal(late.etchAfterPads,false);
    assert.equal(late.outlineAfterPads,true);
    for (const kind of [0x112,0x10c])
      assert.equal(read(fixture([[kind,0xfd01,0x106]],inline))[1]?.outlineAfterPads,true);
    // 无盘、无板框、夹在两类盘中或正片，都不应写入这个阶段。
    for (const codes of [[0x106,0xfd01],copper,[0x112,0xfd01,0x10c,0x106],[0xfd01,...copper]])
      assert.equal(read(fixture([codes],inline))[1]?.outlineAfterPads,undefined);
    const positive=fixture([[...copper,0xfd01]],inline);
    positive.writeUInt32LE(0x01000038,start);
    assert.equal(read(positive)[1]?.outlineAfterPads,undefined);
  }
});

test("铜片可以只声明 ETCH 与 VIA CLASS，缺席的 PIN 不得补进该层", () => {
  const film = read(fixture([[0x112, 0x106]]))[1];
  assert.equal(film?.pin, false);
  assert.equal(film?.via, true);
  assert.equal(film?.name, "PLANE-A");
});

test("FILM 以内嵌名或字符串键定位，保留物理层、绘制次序、笔宽和极性", () => {
  for (const inline of [true,false,0x130402]) {
    const b = fixture([[0xfd01,...copper,0xfa01]],inline);
    assert.deepEqual(read(b),[undefined,{drawingFormats:[0xfa01],name:"PLANE-A",width:750,etchAfterPads:true,
      negative:true,outline:true,tooling:true,composite:false,pin:true,via:true}]);
  }
  const reversed = fixture([[...copper].reverse()]);
  reversed.writeUInt32LE(0x01000038,start);
  assert.equal(read(reversed)[1]!.etchAfterPads,false);
  assert.equal(read(reversed)[1]!.negative,false);
});

test("组合图不覆盖独立铜片，重复候选、混层、断链及父键错误不提供部分结果", () => {
  assert.equal(read(fixture([copper,[...copper,0xfd09]]))[1]?.name,"PLANE-A");
  assert.equal(read(fixture([copper,copper]))[1],undefined);
  assert.equal(copperFilms(fixture([copper,copper]),start,names,["TOP","drawing"])[1]?.name,"DRAWING");
  for (const codes of [[0x112,12,0x106],[...copper,0x106],[0x112,0x10c]]) {
    assert.equal(read(fixture([codes]))[1],undefined);
  }
  assert.equal(read(fixture([copper.slice(1)]))[1]?.via, false);
  for (const [at,key] of [[8,100],[72,101],[88,999],[120,300]] as const) {
    const b = fixture([copper]);
    b.writeUInt32LE(key,start+at);
    assert.equal(read(b)[1],undefined);
  }
  assert.equal(read(fixture([copper]).subarray(0,start+120))[1],undefined);
});

test("抑制和热闪替代按原始片名和极性绑定，不能靠子类尾号或相似名称借用", () => {
  const films = read(fixture([copper]));
  const body = 'PROCESSING FILM < plane-a >\nPlot negative YES\nSuppress unconnected internal pads DYNAMIC\n' +
    'No thermal flash for padstack "P", regular pad used.\n';
  const options = (s:string) => copperPlotOptions(s,films)[1]!;
  assert.ok(options(body).dynamic && options(body).suppress);
  assert.ok(options(body).pins.regularReliefs.has("P"));
  for (const s of [body+body,body.replace("YES","NO"),body.replace("plane-a","plane_a"),""]) {
    assert.equal(options(s).suppress,false);
    assert.equal(options(s).pins.regularReliefs.size,0);
  }
  assert.deepEqual(filmYesFlagsForLayers(["TOP","SIG9","GND"],new Set(["L2","L3_GND"])),[false,false,false]);
});

test("铜片图签由完整的成员链决定，内置子类和任意已登记子类可共用", () => {
  const group = [0xfd01,...copper,0xfc04,0x104];
  const resolve = (b: Buffer, formats = ["unused","custom"]) => {
    const board = {comps:[], copperCount:2, plotNegByLayer:[false,true], filmOutlineByLayer:[false,true],
      drawingSubNames:formats, units:new AllegroUnits(3,1000)};
    return [...(silkFilm16(b,start,board,new Map(),read(b)).processFilms?.values() ?? [])]
      .filter(f => f?.use === "etch");
  };
  for (const inline of [false,true]) {
    const films = resolve(fixture([group],inline));
    assert.equal(films.length,1);
    assert.equal(films[0]?.copperLayer,1);
    assert.equal(films[0]?.widthMm,0.75);
    assert.deepEqual([...films[0]!.boardLayers!],[0xfc04,0x104]);
  }
  // DISPLAY_TOP 和 DISPLAY_BOTTOM 都能叠印到另一面铜片。不能因此接纳未知用户子类。
  for (const code of [0xf209,0xf109]) {
    const members=[code,0x104,...copper];
    const result=resolve(fixture([members]));
    assert.equal(result.length,1);
    assert.equal(result[0]?.copperLayer,1);
    assert.deepEqual(result[0]?.boardLayers,new Set([code,0x104]));
    assert.deepEqual(resolve(fixture([[0x309,...members]])),[]);
    assert.deepEqual(resolve(fixture([[...members,0x309]])),[]);
    assert.deepEqual(resolve(fixture([members]),[]),[]);
    assert.deepEqual(resolve(fixture([members],true)),[]);
  }
  // 角标和图签可独立于 OUTLINE 组成完整的板外图形，成员次序不影响归属。
  for (const codes of [[0xfa01, ...copper, 0xfc04], [0xfc04, ...copper, 0xfa01]]) {
    const result = resolve(fixture([codes]));
    assert.equal(result.length, 1);
    assert.equal(result[0]!.copperLayer, 1);
    assert.deepEqual(result[0]!.boardLayers, new Set([0xfa01, 0xfc04]));
    const withBar = resolve(fixture([[...codes, 0xfc01]]));
    assert.deepEqual(withBar[0]?.boardLayers, new Set([0xfa01, 0xfc04, 0xfc01]));
    assert.deepEqual(resolve(fixture([[...codes, 0x201]])), []);
    assert.deepEqual(resolve(fixture([[...codes, 0xfa01]])), []);
  }
  // 已投影角标只关闭当前层的共享文字入口。含未登记子类的片仍保留原标志。
  // 0x201 是未登记的 BOARD 子类，整片无法交给逐片投影。
  // 以两面都启用角标为起点，同时验证另一面的状态不被改写。
  // 直接检查投影后的标志，防止相同笔宽的重复文字被栅格并集掩盖。
  for (const extra of [[],[0x201]]) {
    const data=fixture([[0xfa01,...copper,...extra]]);
    const board={comps:[],copperCount:2,plotNegByLayer:[false,true],filmOutlineByLayer:[false,false],
      filmToolingByLayer:[true,true],units:new AllegroUnits(3,1000)};
    silkFilm16(data,start,board,new Map(),read(data));
    assert.deepEqual(board.filmToolingByLayer,[true,!!extra.length]);
  }
  const toolingOnly = resolve(fixture([[0xfa01, ...copper]]));
  assert.equal(toolingOnly.length, 1);
  assert.deepEqual(toolingOnly[0]!.boardLayers, new Set([0xfa01]));
  // DRAWING FORMAT 可不依附 OUTLINE。成员须在本板 DRAWING FORMAT 表中登记。
  const titled = resolve(fixture([[...copper, 0x4]]), ["TITLE_TOP"]);
  assert.equal(titled.length, 1);
  assert.deepEqual(titled[0]!.boardLayers, new Set([0x4]));
  const plated = resolve(fixture([[0xfd01, ...copper, 0xfc01]]));
  assert.equal(plated.length, 1);
  assert.deepEqual(plated[0]!.boardLayers, new Set([0xfc01]));
  const filmOutline = resolve(fixture([[...copper, 0xfc04]]));
  assert.equal(filmOutline.length, 1);
  assert.deepEqual(filmOutline[0]!.boardLayers, new Set([0xfc04]));
  // 0xfb01 是内置 BOARD GEOMETRY 子类，不能因为用户子类表没有这一项就丢掉同片 OUTLINE50。
  const notes = {comps:[], copperCount:2, plotNegByLayer:[false,true], filmOutlineByLayer:[false,false],
    boardSubNames:["", "", "OUTLINE50"], drawingSubNames:[], units:new AllegroUnits(3,1000)};
  const noted = [...(silkFilm16(fixture([[...copper, 0xfb01, 0x201]]), start, notes, new Map(),
    read(fixture([[...copper, 0xfb01, 0x201]]))).processFilms?.values() ?? [])].filter(f => f?.use === "etch");
  assert.equal(noted.length, 1);
  assert.deepEqual(noted[0]!.boardLayers, new Set([0xfb01, 0x201]));
  assert.deepEqual(resolve(fixture([[...copper, 0xfb01, 0x301]])), []);
  // 未登记、混层、断链、重复候选和混合图均不得发布部分标签。
  assert.deepEqual(resolve(fixture([group]),["custom"]),[]);
  for (const bad of [[group,group],[group,copper],[[...group,0xf709]],[[...group,0x104]],
      [[0xfd01,0x112,0xc,0x106,0xfc04]]]) assert.deepEqual(resolve(fixture(bad)),[]);
  const broken=fixture([group]);
  broken.writeUInt32LE(0,start+80+5*16+8);
  assert.deepEqual(resolve(broken),[]);
});

test("BOARD 与 DRAWING FORMAT 按独立子类表验证并保留完整成员码", () => {
  const data = fixture([[...copper,0xfd01,0x104,0x201,0xfc04]]);
  const pick = (boardSubNames: string[]) => {
    const board = {comps:[], copperCount:2, plotNegByLayer:[false,true], filmOutlineByLayer:[false,true],
      boardSubNames, drawingSubNames:["A","B","C"], units:new AllegroUnits(3,1000)};
    const films = silkFilm16(data,start,board,new Map(),read(data)).processFilms;
    return [...(films?.values() ?? [])].find(f => f?.use === "etch")?.boardLayers;
  };
  assert.deepEqual(pick(["A","B","any"]),new Set([0x104,0x201,0xfc04]));
  assert.equal(pick(["A","B"]),undefined);
  assert.equal(pick(["A","B",""]),undefined);
});

test("不同铜片的板框按各自制片笔宽展开，保留显式宽度、开链和闭合弧", () => {
  const b = fixture([[0xfd01, 18, 12, 6], [0xfd01, ...copper]]);
  const films = read(b);
  const first = emptyPt(), end = { ...emptyPt(), xMm: 3 };
  const close = { ...emptyPt(), isArc: true, cxMm: 1.5, radiusMm: 1.5, clockwise: true };
  const shape = { layerIndex: 0xfd, netName: "", holes: [], lineWidthMm: 0, pts: [first, end, close] };
  const explicit = { ...shape, lineWidthMm: 0.2, pts: [first, end] };
  const board = { units: new AllegroUnits(3, 1000), gfx: [] as AllegroGfx[],
    filmOutlineByLayer: [true, true], filmOutlines: [shape, explicit] };
  // 同宽仍走共享路径，不能重复落图。
  resolveOutlinePens(board, films);
  assert.equal(board.gfx.length, 0);
  assert.deepEqual(board.filmOutlineByLayer, [true, true]);
  assert.deepEqual(board.filmOutlines.map(p => p.lineWidthMm), [0.75, 0.2]);
  assert.equal(shape.lineWidthMm, 0);
  board.filmOutlines = [shape, explicit];
  b.writeUInt32LE(125, start + 256 + 24);
  resolveOutlinePens(board, read(b));
  assert.deepEqual(board.gfx.map(p => [p.layerIndex, p.widthMm, p.closed]),
    [[0, 0.75, true], [0, 0.2, false], [1, 0.125, true], [1, 0.2, false]]);
  assert.deepEqual(board.gfx[0]!.pts, [end, close]);
  assert.deepEqual(board.gfx[1]!.pts, [first, end]);
  assert.deepEqual(board.filmOutlineByLayer, [false, false]);
  assert.deepEqual(shape.pts, [first, end, close]);
  resolveOutlinePens(board, read(b));
  assert.equal(board.gfx.length, 4);
  // 明示零宽不绘制未定义笔宽，但仍应保留指定线宽。
  board.gfx.length = 0;
  board.filmOutlineByLayer = [true, true];
  b.writeUInt32LE(0, start + 256 + 24);
  resolveOutlinePens(board, read(b));
  assert.deepEqual(board.gfx.map(p => [p.layerIndex, p.widthMm]), [[0, 0.75], [0, 0.2], [1, 0.2]]);
});

test("共享轮廓无法表示的细笔画保留实际制片宽度和单弧方向，零笔宽不出图", () => {
  const data = fixture([[0xfd01,18,12,6],[0xfd01,...copper]]);
  const point = { ...emptyPt(), xMm: 3, yMm: 4 };
  const turn = { ...point, isArc: true, radiusMm: 5, clockwise: true };
  const path = { layerIndex: 0xfd, netName: "", holes: [], lineWidthMm: 0, pts: [point,turn] };
  function project(raw: number, width = 0) {
    for (const at of [start,start+256]) data.writeUInt32LE(raw, at+24);
    const board = { units: new AllegroUnits(3,1000), gfx: [] as AllegroGfx[],
      filmOutlineByLayer: [true,true], filmOutlines: [{...path,lineWidthMm:width}] };
    resolveOutlinePens(board, read(data));
    return board;
  }
  // 此夹具每毫米 1000 个数据库单位。3 表示 0.003 mm，10 恰好等于共享描边的下限。
  const b = project(3);
  assert.deepEqual(b.filmOutlineByLayer,[false,false]);
  assert.deepEqual(b.gfx.map(g=>[g.layerIndex,g.widthMm,g.closed,g.pts]),[[0,0.003,false,path.pts],[1,0.003,false,path.pts]]);
  // 胶片未定义笔宽为零时，仍保留 LINE 显式给出的 0.002 mm。
  assert.deepEqual(project(0,0.002).gfx.map(g=>g.widthMm),[0.002,0.002]);
  assert.equal(project(0).gfx.length,0);
  assert.equal(project(10).gfx.length,0);
});

test("16.5 多组 VIA CLASS 沿唯一正片的声明顺序展开，不替代独立铜片", () => {
  const multi=[0xfd12,0xfc12,0x112,0x12,0xfd0e,0x106,0xfd01];
  const make=(rows:number[][])=>{
    const b=fixture(rows,0x131003);
    for (let i=0;i<rows.length;++i) b.writeUInt32LE(0x38,start+256*i);
    return b;
  };
  const f=read(make([multi]))[1]!;
  assert.equal(f.pin,false);
  assert.deepEqual(f.viaMembers,[-1,-2,1,0]);
  assert.deepEqual(f.drawingFormats,[0xfd0e]);
  // 负片、跨 ETCH、成员越界、同片重复、混入 PIN 或跨阶段都没有归并依据。
  const neg=make([multi]);
  neg.writeUInt32LE(0x10038,start);
  assert.equal(read(neg)[1],undefined);
  for (const extra of [6,0x212,0x12,0x10c]) assert.equal(read(make([[extra,...multi]]))[1],undefined);
  assert.equal(read(make([[0x112,0x106,0x12]]))[1],undefined);
  assert.equal(read(make([multi,multi]))[1],undefined);
  assert.equal(read(make([multi,copper]))[1]!.pin,true);
});
