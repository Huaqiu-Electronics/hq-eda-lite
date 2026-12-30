import assert from "node:assert/strict";
import test from "node:test";
import { AllegroUnits } from "../src/allegro/units";
import { writeGfx } from "../src/allegro/write/gfx";
import { writePours } from "../src/allegro/write/pours";
import type { WriteCtx } from "../src/allegro/write/context";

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
