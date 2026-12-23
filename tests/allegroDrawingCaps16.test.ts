import { BoardEdit } from "../src/board/boardEdit.js";
import { buildEmptyHqpcbx } from "../src/kicad/skeleton.js";
import { writeGfx } from "../src/allegro/write/gfx.js";
import { emptyStats, type WriteCtx } from "../src/allegro/write/context.js";
import test from "node:test";
import assert from "node:assert/strict";
import { emptyPt, type AllegroGfx } from "../src/allegro/types.js";
import { mergeDrawingCaps } from "../src/allegro/drawingCaps16.js";
import { drawingShapes16 } from "../src/allegro/drawingShapes16.js";
import { AllegroUnits } from "../src/allegro/units.js";

const p=(xMm:number,yMm:number)=>({...emptyPt(),xMm,yMm});
const arc=(y:number,radiusMm:number,clockwise=true)=>({...p(0,y),isArc:true,radiusMm,clockwise});
const box=(left:number,right:number,low:number,high:number)=>[
  p(left,low),p(right,low),p(right,high),p(left,high)
];
function face(pts:AllegroGfx["pts"],holes:AllegroGfx["pts"][]=[]):AllegroGfx {
  return {layerIndex:0,use:"assembly",onBottom:true,pts,holes,widthMm:0,closed:true,filled:true};
}
// 上端点向右沿顺时针半圆至下端点，弦右边是开窗。
const circle=face([arc(10,10)],[[p(0,8),arc(-8,8)]]);
test("弦穿过直边实填，保留整圆、弓形弧及独立内孔",()=>{
  const ink=face(box(-1,4,-2,2),[box(1,2,-1,1)]);
  const merged=mergeDrawingCaps([ink,circle])!;
  assert.deepEqual(merged.pts,[arc(-10,10)]);
  assert.equal(merged.holes!.length,2);
  const hole=merged.holes![1]!;
  assert.deepEqual(hole,[p(0,8),arc(-8,8),p(0,-2),p(4,-2),p(4,2),p(0,2)]);
  // 交换链顺序和原环方向不改变出片。
  const inverse=face([arc(10,10)],[[arc(8,8,false),p(0,-8)]]);
  assert.deepEqual(mergeDrawingCaps([inverse,face([...ink.pts].reverse(),ink.holes)]),merged);
  assert.equal(circle.holes![0]!.length,2);
});

test("同一弦的多次穿越可以形成额外闭环",()=>{
  const u=face([p(-2,-3),p(3,-3),p(3,3),p(-2,3),p(-2,2),p(2,2),p(2,-2),p(-2,-2)]);
  const result=mergeDrawingCaps([circle,u])!;
  assert.deepEqual(result.holes!.map(h=>h.length),[6,4]);
  assert.equal(result.holes!.flat().filter(v=>v.isArc).length,1);
});

test("相切、顶点落弦、孤岛及重叠面保留原链",()=>{
  for (const poly of [box(0,1,1,2),box(1,2,1,2),box(-1,8,0,1)]) {
    assert.equal(mergeDrawingCaps([circle,face(poly)]),undefined);
  }
  assert.equal(mergeDrawingCaps([circle,face(box(-2,3,-1,1)),face(box(-3,1,-2,2))]),undefined);
});

test("板级同层面按父链归并，异层即使共享输出片也不能合并",()=>{
  const data=Buffer.alloc(1100);
  function put(at:number,...words:number[]) {
    words.forEach((w,i)=>data.writeUInt32LE(w>>>0,at+i*4));
  }
  function edge(at:number,id:number,next:number,owner:number,y:number,r:number) {
    put(at,0x40000001,id,next,owner,0,0,0,y,0,-r);
    const buf=Buffer.alloc(8);
    buf.writeDoubleLE(r);
    put(at+56,buf.readUInt32LE(4),buf.readUInt32LE());
  }
  // 两个 SHAPE 分别为带弓形孔的圆和穿过弦的矩形。
  put(0,0x131504);
  put(0x54,101,102);
  put(192,0xf0010028,102,103,101,0,0,0,110,120,0,1);
  put(272,0xf0010028,103,101,101,0,0,0,0,130,0,1);
  put(352,0xf0010034,110,102,102,0,121);
  edge(400,120,102,102,-10000,10000);
  edge(500,121,122,110,8000,8000);
  put(600,0x17,122,110,110,0,0,0,-8000,0,8000);
  const pts=box(-1000,4000,-2000,2000);
  pts.forEach((a,i)=>{
    const b=pts[(i+1)%4]!;
    put(652+i*40,0x16,130+i,i===3?103:131+i,103,0,0,a.xMm,a.yMm,b.xMm,b.yMm);
  });
  const film={use:"assembly" as const,onBottom:true,widthMm:0,process:true};
  const read=()=>drawingShapes16(data,192,{units:new AllegroUnits(3,1000)},new Set(),
    new Map([[0xf001,film],[0xf101,film]]));
  assert.deepEqual(read().map(g=>g.holes!.map(h=>h.length)),[[6]]);
  put(272,0xf1010028);
  assert.equal(read().length,2);
});

test("小方形没有圆心和半径声明时按四条直边写入正式段表",()=>{
  const edit=new BoardEdit(buildEmptyHqpcbx(2));
  // 不带 holes 的普通实填也必须保留原形，覆盖历史上按尺寸转为圆闪的路径。
  const square=face(box(-0.25,0.25,-0.25,0.25));
  delete square.holes;
  square.filmMember16=true;
  const src={gfx:[square]} as WriteCtx["src"];
  writeGfx({edit,board:edit,src,copper:2,nets:{netIdByName:new Map()},stats:emptyStats()});
  const segs=edit.rows("area_figure_segment");
  assert.equal(segs.length,4);
  assert.ok(segs.every(s=>s.segment_type==="1"));
  // 四条首尾相接的边构成唯一外环，不能从等宽高推定曲率。
  assert.equal(new Set(segs.map(s=>s.contour_id)).size,1);
  assert.equal(edit.rows("area_figure")[0]!.source_shape_type,"3");
});
