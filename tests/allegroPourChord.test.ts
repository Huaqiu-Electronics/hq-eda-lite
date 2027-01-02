import assert from "node:assert/strict";
import test from "node:test";
import { NativeIndex } from "../src/allegro/objects";
import { AllegroUnits } from "../src/allegro/units";
import { renderGraphicPaths } from "../src/export/gerbvGraphicPaths";
import { writeGfx } from "../src/allegro/write/gfx";
import { allRouteKeepouts16, readBoundaryRing } from "../src/allegro/ring16";
import { etchCircle } from "../src/allegro/polyScan";
import { renderGerbvCopperPours } from "../src/export/gerbvCopperPours";
import { GERBER_EXPORT_PROFILES } from "../src/export/gerberExportProfile";
import type { GerbvSession } from "../src/export/gerbvSession";
import { writePours } from "../src/allegro/write/pours";
import type { WriteCtx } from "../src/allegro/write/context";

// ROUTE_KEEPOUT/ALL 位于板级表或已放置实例中。空槽、库定义、断链均不能污染铜层。
test("16.x 全层布线禁布保留原始轮廓并单独写入禁布层", () => {
  const data = Buffer.alloc(704), units = new AllegroUnits(3, 1000);
  const put = (at: number, ...words: number[]) => words.forEach((w, i) => data.writeUInt32LE(w, at + i * 4));
  put(0, 0x131504);
  put(0x54, 75);
  put(128, 0xfd0f0028, 90, 75, 75);
  put(160, 101, 0, 1);
  // 直段回指 SHAPE，最后的下一键回到同一实体。
  put(208, 0x15, 101, 102, 90, 0, 0, 0, 0, 2000, 0);
  put(252, 0x16, 102, 103, 90, 0, 0, 2000, 0, 0, 1000);
  put(296, 0x17, 103, 90, 90, 0, 0, 0, 1000, 0, 0);
  // FDEF 77 指向无位号的机械实例 76。只接受放置链中的实例键。
  put(400, 0x2b, 77, 88);
  put(436, 76);
  put(480, 0x2d, 76, 77, 0);
  const index = new NativeIndex(data, new Map([[88, "MECH"]]), 112);
  const read = () => allRouteKeepouts16(data, 112, units, index.owners);
  const gfx = read();
  assert.deepEqual(gfx[0]?.pts.map(p => [p.xMm,p.yMm]), [[0,0],[2,0],[0,1]]);
  let id = 0;
  const rows: Record<string,Record<string,string>[]> = {};
  const edit = {nextId:()=>String(++id), addNode:()=>{}, table:(name:string)=>({
    add:(row:Record<string,string>) => (rows[name]??=[]).push(row) })};
  writeGfx({edit,src:{gfx,texts:[],comps:[]},copper:2,stats:{filledWritten:0}} as unknown as WriteCtx);
  assert.deepEqual(rows.area_figure?.map(r => [r.layer_id, r.figure_type, r.usage_raw]),
    [["5000","2","ALLEGRO_ROUTE_KEEPOUT:fd"]]);
  assert.equal(rows.area_figure_segment?.length,3);
  // 同一轮廓可由实例持有。换成定义、其他 class、单层、排线或有孔面时拒绝实填。
  put(128, 0xfd0f0228);
  assert.equal(read().length,1);
  put(140, 76);
  assert.equal(read().length,1);
  for (const [at, value] of [[140,77],[128,0xfd0f0428],[128,0xfd130028],[128,0x000f0028],[168,2],[156,5],
      [264,88],[304,101],[332,2],[272,100],[208,1]] as const) {
    const original = data.readUInt32LE(at);
    put(at,value);
    assert.equal(read().length,0);
    put(at,original);
  }
});

// 两个独立孔共享端点数，弧从不同端开始。按轮廓键核对 BASE 和 ACTUAL，防止跨岛拼边。
test("铜岛保留弧弦孔的闭合边和方向，拒绝两条重合直线", () => {
  let id = 0;
  const rows: Record<string, Record<string,string>[]> = {};
  const edit = {
    nextId: () => String(++id),
    addNode: () => String(++id),
    table: (table: string) => ({add: (row: Record<string,string>) => (rows[table] ??= []).push(row)}),
  };
  const pt = (xMm: number, yMm: number) => ({xMm, yMm, isArc:false});
  const arc = (xMm: number, cxMm: number) =>
    ({xMm, yMm:2, cxMm, cyMm:2, isArc:true, clockwise:true, radiusMm:1});
  const holes = [
    [pt(1,2), pt(3,2), arc(1,2)],
    [pt(5,2), arc(7,6), pt(5,2)],
    [pt(8,2), pt(9,2), pt(8,2)],
  ];
  const pts = [pt(0,0), pt(10,0), pt(10,4), pt(0,4), pt(0,0)];
  const src = {units:new AllegroUnits(3,1000), outlines:[], filmOutlines:[],
    pours:[{layerIndex:0, netName:"", pts, holes}]};
  writePours({edit, src, copper:2, stats:{notes:[]}} as unknown as WriteCtx);
  const byHole = rows.copper_pour_contour!.filter(c => c.contour_type === "2").map(c =>
    rows.copper_pour_segment!.filter(s => s.contour_id === c.id));
  // 起点及终点双向闭合，弧数据始终属于到达端。
  assert.deepEqual(byHole.map(list => list.map(s=>s.segment_type).join("")), ["12","21","","12","21",""]);
  for (const list of byHole.filter(list => list.length)) {
    assert.equal(list[0]!.x1, list[1]!.x2);
    assert.equal(list[1]!.x1, list[0]!.x2);
    assert.equal(list.find(s=>s.segment_type==="2")!.sweep_angle_deg, "-180");
  }
});


// 每个圆只对应一条工程路径。不得在不同物理层间去重，或把零宽铜片替换成丝印默认值。
test("铜片描边圆保留圆心、直径、笔宽和所属层", () => {
  const rows: Record<string,string>[]=[];
  const edit={nextId:()=>String(rows.length+1),addNode:()=>{},table:(name:string)=>{
    assert.equal(name,"graphic_path");
    return {add:(row:Record<string,string>)=>rows.push(row)};
  }};
  const circle={use:"etch",radiusMm:1.6,closed:true,filled:false,pts:[{xMm:4,yMm:-3}]};
  const gfx=[0.1,0.2,0].map((widthMm,i)=>({...circle,widthMm,layerIndex:i%2}));
  writeGfx({edit,src:{gfx,texts:[],comps:[]},copper:2,stats:{lineWritten:0}} as unknown as WriteCtx);
  assert.deepEqual(rows.map(r=>r.line_width_mm),["100000","200000"]);
  assert.notEqual(rows[0]!.layer_id,rows[1]!.layer_id);
  for (const row of rows) {
    assert.equal(row.source_shape_type,"4");
    assert.equal(row.width_mm,"3200000");
    assert.equal(row.height_mm,row.width_mm);
    assert.equal(row.origin_x_mm,"4000000");
    assert.equal(row.origin_y_mm,"-3000000");
  }
});

// 两条长圆切线及其端帽。偏离整格的圆心不能因为距离很小就被移回直径上。
test("轴向直径共用端点的纳米值，非半圆保留独立圆心", () => {
  let id = 0;
  const segments: Record<string,string>[] = [];
  const edit = {
    nextId: () => String(++id), addNode: () => String(++id),
    table: (name: string) => ({add: (row: Record<string,string>) => {
      if (name === "copper_pour_segment" && row.segment_type === "2") segments.push(row);
    }}),
  };
  const units = new AllegroUnits(1,10000);
  const pt = (x: number, y: number) => ({xMm:units.rawToMm(x),yMm:units.rawToMm(y),isArc:false});
  const cap = (x: number, y: number, cy: number) => ({
    ...pt(x,y), isArc:true, clockwise:true, radiusMm:units.rawToMm(150002),
    cxMm:units.rawToMm(60341900), cyMm:cy*units.rawToMm(1),
  });
  const pts = [pt(60191898,11025905),cap(60491902,11025905,11025905),
    pt(60491902,10625905),cap(60191898,10625905,10625904),pt(60191898,11025905)];
  const src = {units,outlines:[],filmOutlines:[],pours:[{layerIndex:0, netName:"", pts, holes:[]}]};
  writePours({edit, src, copper:2, stats:{notes:[]}} as unknown as WriteCtx);
  assert.equal(segments.length,4);
  for (let i=0; i<segments.length; i+=2) {
    assert.equal(segments[i]!.cy,segments[i]!.y1);
    assert.equal(segments[i]!.sweep_angle_deg,"-180");
    assert.notEqual(segments[i+1]!.cy,segments[i+1]!.y1);
    assert.notEqual(segments[i+1]!.sweep_angle_deg,"-180");
  }
});

// 制片描边和填充铜区是两种独立实体。直接核验正式段表，避免后续绘图掩盖丢段。
test("制片轮廓的单段整圆保留方向和外包，重复直线不出段", () => {
  let id=0;
  const rows: Record<string,Record<string,string>[]>={};
  const edit={
    nextId:()=>String(++id),addNode:()=>String(++id),
    table:(name:string)=>({add:(r:Record<string,string>)=>(rows[name]??=[]).push(r)}),
  };
  const start={xMm:2,yMm:-1,isArc:false};
  const arc={...start,isArc:true,cxMm:1,cyMm:-1,radiusMm:1,clockwise:true};
  // 半径无效、圆心落在端点、缺少弧标记，均不能定义整圆。
  const filmOutlines=[arc,{...arc,clockwise:false},{...arc,radiusMm:0},{...arc,cxMm:2},start]
    .map(p=>({pts:[start,p],lineWidthMm:0.127}));
  const src={units:new AllegroUnits(3,1000),outlines:[],pours:[],filmOutlines};
  writePours({edit,src,copper:2,stats:{notes:[]}} as unknown as WriteCtx);
  const segments=rows.area_figure_segment!;
  assert.deepEqual(segments.map(s=>s.clockwise),["1","0"]);
  for (const s of segments) {
    assert.equal(s.segment_type,"2");
    assert.deepEqual([s.x1,s.y1,s.x2,s.y2],["2000000","-1000000","2000000","-1000000"]);
    assert.deepEqual([s.cx,s.cy,s.radius],["1000000","-1000000","1000000"]);
  }
  // 外包宽度为直径，制片笔宽独立保留。
  const f=rows.area_figure![0]!;
  assert.deepEqual([f.origin_x_mm,f.origin_y_mm,f.width_mm,f.height_mm,f.diameter_mm],
    ["0","-2000000","2000000","2000000","127000"]);
});

test("同轴长圆的反向半圆共享同一纳米轴，保留有意错开的圆心",()=>{
  let id=0;
  const rows:Record<string,Record<string,string>[]>={};
  const edit={nextId:()=>String(++id),addNode:()=>String(++id),
    table:(name:string)=>({add:(r:Record<string,string>)=>(rows[name]??=[]).push(r)})};
  const units=new AllegroUnits(1,1000);
  // 源中心与半径恰为半个微英寸格，两个起点则位于整数格。
  const point=(x:number,y:number)=>({xMm:units.rawToMm(x),yMm:units.rawToMm(y),isArc:false});
  const cap=(x:number,y:number,cx:number)=>({...point(x,y),isArc:true,clockwise:true,
    radiusMm:units.rawToMm(21718.5),cxMm:units.rawToMm(cx),cyMm:units.rawToMm(y)});
  const slot=(cx:number)=>[point(1909659,1522831),cap(1953096,1522831,1931377.5),
    point(1953096,1491335),cap(1909659,1491335,cx),point(1909659,1522831)];
  const src={units,outlines:[],filmOutlines:[],pours:[{layerIndex:0,netName:"",
    pts:[point(0,0),point(3000000,0),point(3000000,3000000),point(0,3000000)],
    holes:[slot(1931377.5),slot(1931378.5)]}]};
  writePours({edit,src,copper:2,stats:{notes:[]}} as unknown as WriteCtx);
  const arcs=rows.copper_pour_segment!.filter(r=>r.segment_type==="2");
  assert.equal(arcs.length,8);
  for (const base of [0,4]) {
    assert.equal(arcs[base]!.cx,arcs[base+1]!.cx);
    assert.notEqual(arcs[base+2]!.cx,arcs[base+3]!.cx);
    assert.equal(arcs[base]!.sweep_angle_deg,"-180");
  }
});

// 由制片成员解析的圆与直段共用正式线宽。覆盖原生圆弧和无圆弧接口时的离散输出。
test("BOARD_GEOMETRY 正式笔宽低于 0.01 mm 时仍按工程记录描边",()=>{
  const rows:Record<string,Record<string,string>[]>={};
  let id=0;
  const edit={nextId:()=>String(++id), addNode:()=>String(++id),
    table:(name:string)=>({add:(r:Record<string,string>)=>(rows[name]??=[]).push(r)})};
  const stroke={layerIndex:0,use:"etch",widthMm:0.00254,closed:false};
  const pt={xMm:1,yMm:2,isArc:false};
  const src={gfx:[{...stroke,pts:[pt,{...pt,xMm:2}]},{...stroke,pts:[pt],radiusMm:1}],
    texts:[],units:new AllegroUnits(1,10)};
  writeGfx({src,edit,copper:2,stats:{lineWritten:0}} as unknown as WriteCtx);
  assert.deepEqual(rows.graphic_path!.map(p=>p.line_width_mm),["2540","2540"]);
  for (const arcs of [true,false]) {
    const widths:number[]=[];
    const img={addLine:(...args:number[])=>widths.push(args[4]!),
      addArc:arcs ? (...args:number[])=>widths.push(args[6]!) : undefined};
    renderGraphicPaths({proj:{rows:(k:string)=>rows[k]??[]},ensure:()=>img,isCopperKeepoutPlot:()=>false,
      sampleOpts:{circleSegments:16},exportProfile:{vendor:"allegro"},planeNegLayerIds:new Set(),
      altiumNegPlaneIds:new Set(),pins:{owners:new Map()}} as unknown as Parameters<typeof renderGraphicPaths>[0]);
    assert.ok(widths.length>=2);
    assert.ok(widths.every(v=>v===0.00254));
  }
});

// 从单一源环分别生成 BASE 和 ACTUAL。两次入库不应变成两次曝光。
test("单弧实铜以有向整圆段往返，四条独立弧和有笔宽的弧保留分段", () => {
  const units = new AllegroUnits(3,1000);
  for (const clockwise of [false,true]) {
    let id = 0;
    const rows: Record<string,Record<string,string>[]> = {};
    const edit = {
      nextId: () => String(++id), addNode: () => String(++id),
      table: (name:string) => ({add:(row:Record<string,string>) => (rows[name] ??= []).push(row)}),
    };
    // 从正 Y 轴起笔，检查工程整圆的规范起点在正 X 轴上。
    const circle = (width:number) => etchCircle({next:7, parent:7, fileOff:0, isArc:true, exactRadius:true,
      sx:2000, sy:4000, ex:2000, ey:4000, centerX:2000, centerY:1000, radiusMm:3, width, clockwise},7,units)!;
    const full = circle(0);
    const independent = full.map(({singleCircle,...rest}) => rest);
    const partial = circle(0);
    partial[2]!.singleCircle = false;
    const pours = [full, independent, circle(20), partial].map(pts=>({pts,holes:[],layerIndex:0,netName:""}));
    const src = {units,pours,outlines:[],filmOutlines:[]};
    writePours({edit,src,copper:2,stats:{notes:[]}} as unknown as WriteCtx);
    const groups = rows.copper_pour_contour!.map(c=>rows.copper_pour_segment!.filter(s=>s.contour_id===c.id));
    assert.deepEqual(groups.map(g=>g.map(s=>s.segment_type).join("")),["3","3","2222","2222","2222","2222","2222","2222"]);
    for (const [r] of groups.slice(0,2)) {
      assert.deepEqual([r.x1,r.y1,r.x2,r.y2,r.cx,r.cy,r.radius,r.sweep_angle_deg].map(Number),
        [5000000,1000000,5000000,1000000,2000000,1000000,3000000,clockwise?-360:360]);
    }

    // 走正式铜段读取入口。图形表的椭圆采样不能把整周铜弧展开成一串直线。
    const calls: object[][] = [];
    const img = {appendRegionLpc(cmds:object[]){calls.push(cmds);}};
    const context = {
      proj:{rows:(name:string)=>rows[name]??[]}, copperLids:[Number(rows.copper_pour![0]!.layer_id)],
      planeLayerIds:new Set(),planeNegLayerIds:new Set(),altiumNegPlaneIds:new Set(),viaSuppressLayerIds:new Set(),
      etchAfterPadsLayerIds:new Set(),netNameById:new Map(),altiumSplitIslandsByLid:new Map(),
      exportProfile:GERBER_EXPORT_PROFILES.allegro,ensure:()=>img,tBench:process.hrtime.bigint(),
    };
    renderGerbvCopperPours(context as unknown as GerbvSession);
    assert.deepEqual(calls.map(c=>c.length).sort(),[2,5,5,5]);
    assert.deepEqual(calls.find(c=>c.length===2),[{t:"L",x:5,y:1},{t:"A",cx:2,cy:1,x:5,y:1,cw:clockwise}]);
  }
});

test("17.2 板框圆槽保留两条同向弧并拒绝折返、错父和断链", () => {
  const data=Buffer.alloc(192);
  const units=new AllegroUnits(3,1000);
  const edges=new Map([[8,16],[9,96]]);
  // 两条弧共享圆心与半径 1000，从相反端点出发。双精度数按高字在前写入。
  for (const at of [16,96]) {
    const x=at===16 ? 1000 : -1000;
    data.writeUInt32LE(1,at);
    data.writeUInt32LE(at===16 ? 8 : 9,at+4);
    data.writeUInt32LE(at===16 ? 9 : 7,at+8);
    data.writeUInt32LE(7,at+12);
    data.writeInt32LE(x,at+28);
    data.writeInt32LE(-x,at+36);
    data.writeUInt32LE(0x408f4000,at+60);
  }
  const read=() => readBoundaryRing(data,units,edges,7,8,"cutout",4,false);
  assert.equal(read()?.length,3);
  assert.equal(readBoundaryRing(data,units,edges,7,8,"outline",4,false),undefined);
  // 错方向、断尾、错父、半径不等和直线都不能拼成圆槽。
  for (const [at,value] of [[96,0x40000001],[104,8],[108,15],[156,0x408f4001],[96,21]]) {
    const old=data.readUInt32LE(at);
    data.writeUInt32LE(value,at);
    assert.equal(read(),undefined);
    data.writeUInt32LE(old,at);
  }
});

// 单弧 BOUNDARY 经显式父链关联，方向和起点均取自编辑边界。
test("16.x 与 17.2 圆形 BASE 只接纳回父且没有笔宽的单弧，永久孔和图形各走原路径", () => {
  for (const shift of [0,4] as const) for (const cw of [false,true]) {
    const units = new AllegroUnits(3,1000);
    const data = Buffer.alloc(84);
    const put = (at:number,n:number) => data.writeUInt32LE(n,at);
    put(0,cw ? 0x40000001 : 1);
    put(4,8); put(8,7); put(12,7);
    put(24+shift,1000); put(32+shift,1000);
    // ARC 半径 1000 的双精度高字在前。圆心和 Y 坐标为零。
    put(56+shift,0x408f4000);
    const read = (role:"outline"|"void",copper=true) =>
      readBoundaryRing(data,units,new Map([[8,0]]),7,8,role,shift,copper);
    const base = read("outline")!;
    assert.equal(base.length,5);
    assert.ok(base.slice(1).every(e=>e.singleCircle && e.clockwise===cw));
    assert.ok(read("void")!.every(e=>!e.singleCircle));
    assert.ok(read("outline",false)!.every(e=>!e.singleCircle));
    put(20+shift,1);
    assert.equal(read("outline"),undefined);
    put(20+shift,0); put(8,0);
    assert.equal(read("outline"),undefined);
  }
});
