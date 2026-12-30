import test from "node:test";
import assert from "node:assert/strict";
import { filmFrameFaces } from "../src/allegro/filmFrames";
import { normalizeNestedFaces } from "../src/allegro/nestedFaces";
import { photoplotInchDigits } from "../src/allegro/artworkSuppress";
import { emptyPt, type AllegroBoard, type AllegroGfx, type AllegroPt } from "../src/allegro/types";

const pt=(xMm:number,yMm:number)=>({...emptyPt(),xMm,yMm});
const rect=(l:number,b:number,r:number,t:number)=>[pt(l,b),pt(l,t),pt(r,t),pt(r,b)];
// 鞋带公式只用于不含弧的测试夹具。正反绕向应给出相同的材料面积。
function area(r:AllegroPt[]) {
  return Math.abs(r.reduce((s,p,i)=>{
    const q=r[(i+1)%r.length]!;
    return s+p.xMm*q.yMm-q.xMm*p.yMm;
  },0))/2;
}

test("铜片附加面按正交边分带，内孔局部透明，保留凹角和多孔",()=>{
  const shape:AllegroGfx={layerIndex:3,use:"etch",filled:true,
    pts:[pt(0,0),pt(0,8),pt(4,8),pt(4,6),pt(10,6),pt(10,0)],
    holes:[rect(2,2,3,4),rect(5,1,9,5)]};
  const faces=filmFrameFaces(shape);
  assert.equal(faces.reduce((sum,g)=>sum+area(g.pts),0),68-2-16);
  assert.ok(faces.every(g=>!g.holes?.length && g.layerIndex===3));
  assert.equal(shape.holes?.length,2);
  // 斜边不能靠外接矩形代替。
  shape.pts[0]=pt(1,0);
  assert.equal(filmFrameFaces(shape)[0],shape);
});

test("同心整圆环分成半环后仍使用反向内弧，偏心孔保持原样",()=>{
  const circle=(r:number)=>({...pt(r,0),isArc:true,clockwise:true,radiusMm:r});
  const g:AllegroGfx={layerIndex:0,filled:true,pts:[circle(3)],holes:[[circle(1)]]};
  const halves=filmFrameFaces(g);
  assert.equal(halves.length,2);
  for(const h of halves) assert.deepEqual(h.pts.filter(p=>p.isArc).map(p=>[p.radiusMm,p.clockwise]),[[3,true],[1,false]]);
  g.holes![0]![0]!.cxMm=1;
  assert.equal(filmFrameFaces(g)[0],g);
});

function nested() {
  const pours=[0,2,4].map((inset,i)=>{
    const pts=rect(inset,inset,10-inset,10-inset);
    pts.push(pts[0]!);
    const holes=i===2 ? [] : [rect(inset+1,inset+1,9-inset,9-inset)];
    return {pts,holes,layerIndex:1,netName:"N"+i,sourceKey:i+1,
      sourceOuter:pts,sourceHoles:holes};
  });
  return {plotNegByLayer:[false,true],pours} as unknown as AllegroBoard;
}

test("多级负片只分中间岛 ACTUAL，原始 BASE、永久孔、网络和材料总面积保持不变",()=>{
  for(const reverse of [false,true]) {
    const board=nested(), [outer,middle,last]=board.pours;
    if(reverse) middle!.holes[0]!.reverse();
    normalizeNestedFaces(board);
    assert.equal(board.pours.length,4);
    assert.equal(board.pours[0],outer);
    assert.equal(board.pours.at(-1),last);
    const pieces=board.pours.slice(1,3);
    assert.equal(pieces.reduce((s,p)=>s+area(p.pts),0),36-16);
    for(const p of pieces) {
      assert.equal(p.netName,"N1");
      assert.equal(p.sourceOuter,middle!.sourceOuter);
      assert.equal(p.sourceHoles,middle!.sourceHoles);
      assert.equal(p.holes.length,0);
      assert.deepEqual(p.pts[0],p.pts.at(-1));
    }
    // 分解幂等。再执行一次不能继续拆分或吞掉嵌套岛。
    normalizeNestedFaces(board);
    assert.equal(board.pours.length,4);
  }
});

test("正片、跨层、缺少来源或多孔时保留原始岛",()=>{
  for (const change of [(b:AllegroBoard)=>{b.plotNegByLayer[1]=false;},
    (b:AllegroBoard)=>{b.pours[2]!.layerIndex=0;},
    (b:AllegroBoard)=>{delete b.pours[1]!.sourceOuter;},
    (b:AllegroBoard)=>{b.pours[1]!.holes.push(rect(2.2,2.2,2.4,2.4));}]) {
    const b=nested();
    change(b);
    const orig=[...b.pours];
    normalizeNestedFaces(b);
    assert.deepEqual(b.pours,orig);
  }
});

test("英寸坐标精度必须来自一致的 OUTPUT-UNITS 和 FORMAT",()=>{
  const log="OUTPUT-UNITS INCHES\r\nFORMAT 3.5\r\n";
  assert.equal(photoplotInchDigits(log+log),5);
  for (const body of ["",log+"OUTPUT-UNITS MM",log+"FORMAT 2.4",log.replace("3.5","3.6")])
    assert.equal(photoplotInchDigits(body),0);
});
