import assert from "node:assert/strict";
import test from "node:test";
import { readDrillSymbols172 } from "../src/allegro/drillSymbols172";
import type { AllegroBoard } from "../src/allegro/types";
import { AllegroUnits } from "../src/allegro/units";
import { writeGfx } from "../src/allegro/write/gfx";
import { renderGraphicPaths } from "../src/export/gerbvGraphicPaths";

// 构造居中的双圆孔。钻径 1 mm、净距 0.4 mm，符号外框尺寸故意与钻径不同。
function source(angle: number, member=0x307, edit?: (d:Buffer)=>void) {
  const d=Buffer.alloc(512);
  const set=(i:number,v:number)=>d.writeUInt32LE(v,i);
  set(0,0x140400);
  set(200,0x0d); set(204,51); set(224,52);
  const base=300;
  for (const [at,n] of [[0,0x1c],[4,52],[28,0x290004],[40,0x10002],[56,4],[60,4],[64,10],
    [92,8],[96,8],[100,4]] as const) set(base+at,n);
  edit?.(d);
  const board={ units:new AllegroUnits(3,10),gfx:[],texts:[],vias:[],copperCount:2,
    manufacturingSubNames:["","","","NCLEGEND-SLOTS"],
    pads:[{sourcePinKey:51,sourceInstKey:53,xMm:0,yMm:0,angleDeg:0,drillMm:1}],
    comps:[{key:53,xMm:-2,yMm:1,onBottom:false,angleDeg:angle}],
  } as unknown as AllegroBoard;
  readDrillSymbols172(d,200,board,new Set([member]),0,{copperLayer:1});
  return board;
}

test("NC 双孔先按实际钻径展开孔心，再按放置角度旋转。孔标自身仍水平",()=>{
  const centers=(angle:number)=>source(angle).gfx.filter((_g,i)=>i%2===0).map(g=>[g.drillXMm,g.drillYMm]);
  assert.deepEqual(centers(0),[[-2,0.3],[-2,1.7]]);
  assert.deepEqual(centers(90),[[-1.3,1],[-2.7,1]]);
  const gfx=source(90).gfx;
  assert.ok(gfx.every(g=>g.use==="etch" && g.widthMm===0 && g.layerIndex===1));
  assert.equal(gfx[0]!.pts[0]!.yMm,gfx[0]!.pts[1]!.yMm);
  assert.equal(new Set(gfx.map(g=>g.drillGroup)).size,2);
});

test("错误的制造子类、断链、未确认的阵列或独立工具字不发布为铜片孔标",()=>{
  assert.equal(source(0,0x207).gfx.length,0);
  assert.equal(source(0,0x309).gfx.length,0);
  for (const [at,n] of [[224,54],[340,0x20002],[404,65],[348,3],[360,1]] as const) {
    assert.equal(source(0,0x307,d=>d.writeUInt32LE(n,at)).gfx.length,0);
  }
});

test("正式 NC 对象树在原铜层成组闪绘，断开的零笔宽组不能补成有宽度的铜线",()=>{
  type Row=Record<string,string>;
  const tables:Record<string,Row[]>={};
  const rows=(key:string)=>tables[key]??=[];
  let seq=0;
  const nextId=()=>String(++seq);
  const edit={nextId,table:(key:string)=>({add:(r:Row)=>rows(key).push(r)}),
    addNode(object_id:string,parent_node_id="0"){
      const id=nextId(); rows("object_node").push({id,object_id,parent_node_id});return id;
    }};
  writeGfx({src:source(0),edit,copper:2,stats:{lineWritten:0}} as unknown as Parameters<typeof writeGfx>[0]);
  assert.equal(rows("graphic_path").length,4);
  assert.ok(rows("graphic_path").every(r=>r.layer_id==="1" && r.line_width_mm==="0"));
  const render=()=>{
    const events:unknown[][]=[];
    const ensure=(lid:number)=>({
      addFlashDrillPaths(...args:unknown[]){events.push([lid,...args]);return true;},
      addLine(){assert.fail("零笔宽 NC 不能回退到普通描边");}
    });
    renderGraphicPaths({proj:{rows},ensure,isCopperKeepoutPlot:()=>false,exportProfile:{vendor:"allegro"},
      planeNegLayerIds:new Set(),altiumNegPlaneIds:new Set(),plottedDrillLabels:new Set(),pins:{owners:new Map()}} as unknown as Parameters<typeof renderGraphicPaths>[0]);
    return events;
  };
  assert.deepEqual(render().map(args=>args.slice(0,4)),[[1,-2,0.3,0],[1,-2,1.7,0]]);
  rows("graphic_path_segment")[0]!.seq_no="3";
  assert.equal(render().length,1);
});
