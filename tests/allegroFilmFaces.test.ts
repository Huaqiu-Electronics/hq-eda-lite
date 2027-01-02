import test from "node:test";
import assert from "node:assert/strict";
import { filmFrameFaces } from "../src/allegro/filmFrames";
import { resolvePourOrder } from "../src/allegro/pourOrder";
import { declaredNegativeDepths } from "../src/export/gerbvPhotoplot";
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

// 三个网络各自持有独立原环和源键。最内层同时落在前两个孔中。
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

test("负片按完整祖先链记录顺序，保留中间 ACTUAL、孔、网络和 BASE",()=>{
  for (const reverse of [false,true]) {
    const board=nested(), middle=board.pours[1]!;
    if (reverse) {
      middle.holes[0]!.reverse();
      board.pours.reverse();
    }
    const original=board.pours.map(p=>({...p}));
    for (let k=0;k<2;k++) {
      normalizeNestedFaces(board);
      const orders=[...resolvePourOrder(board)];
      assert.deepEqual(orders,reverse ? [3,2,1] : [1,2,3]);
      assert.deepEqual(declaredNegativeDepths(orders),reverse ? [2,1,0] : [0,1,2]);
      // 只允许新增顺序，不能添加分割线或改写原环。
      assert.deepEqual(board.pours.map(({negativeOrder,...rest})=>rest),original);
      assert.equal(board.pours[1]!.pts,middle.pts);
      assert.equal(board.pours[1]!.holes,middle.holes);
    }
  }
});

test("五级负片和四个旁岛按包含链分批，最内侧弧与孔边相切时整层不声明",()=>{
  const square=(r:number)=>rect(-r,-r,r,r);
  const pours=[20,13,9,5,2].map((r,i)=>({
    layerIndex:1,netName:"P"+i,sourceKey:i+1,pts:square(r),holes:i===4 ? [] : [square(r-1)],
  }));
  // 旁岛分布在外层孔的四角，和第二级主岛同批，不能按记录先后递增。
  for (const x of [-16,16]) for (const y of [-16,16]) {
    pours.push({layerIndex:1,netName:"S",sourceKey:pours.length+1,
      pts:rect(x-1,y-1,x+1,y+1),holes:[]});
  }
  const inner=pours[4]!.pts;
  const board={plotNegByLayer:[false,true],pours:pours.reverse()} as unknown as AllegroBoard;
  // 顺时针上半圆从左到右，端点都在宿主孔内，弧顶先留出一个单位的间隙。
  inner[1]=pt(-2,1);
  inner[2]={...pt(2,1),isArc:true,clockwise:true,cyMm:1,radiusMm:2};
  normalizeNestedFaces(board);
  assert.deepEqual([...resolvePourOrder(board)],[2,2,2,2,5,4,3,2,1]);
  // 将弧顶移到 y=4。只检查顶点或只看弦都会错误地接受这条包含链。
  inner[1]!.yMm=2;
  inner[2]!.cyMm=inner[2]!.yMm=2;
  normalizeNestedFaces(board);
  assert.ok(board.pours.every(p=>!p.negativeOrder));
});

test("非负片、跨层、无源键、带宽边和并列宿主均不发布多级次序",()=>{
  for (const change of [(b:AllegroBoard)=>{b.plotNegByLayer[1]=false;},
    (b:AllegroBoard)=>{b.pours[2]!.layerIndex=0;},
    (b:AllegroBoard)=>{delete b.pours[1]!.sourceKey;},
    (b:AllegroBoard)=>{b.pours[1]!.holes[0]![1]!.widthMm=0.1;},
    (b:AllegroBoard)=>{b.pours.push({...b.pours[0]!,sourceKey:42});},
    (b:AllegroBoard)=>{b.pours[1]!.holes.push(rect(3.5,3.5,6.5,6.5));}]) {
    const b=nested();
    change(b);
    normalizeNestedFaces(b);
    assert.ok(b.pours.every(p=>!p.negativeOrder));
  }
});

test("负片保留独立永久孔，取消负片后清除旧层次",()=>{
  const b=nested(), middle=b.pours[1]!;
  // 第二个孔位于内层岛外，不增加该岛的宿主数量。
  middle.holes.push(rect(2.2,2.2,2.4,2.4));
  const holes=structuredClone(middle.holes);
  normalizeNestedFaces(b);
  assert.deepEqual([...resolvePourOrder(b)],[1,2,3]);
  assert.deepEqual(middle.holes,holes);
  // 同一个 board 可能再次进入规范化，不能沿用此前的负片次序。
  b.plotNegByLayer[1]=false;
  normalizeNestedFaces(b);
  assert.deepEqual([...resolvePourOrder(b)],[0,0,0]);
});

test("凹孔可能容纳所有顶点却被一条长边穿出，不能据顶点确定负片层次",()=>{
  const b=nested();
  // 内层岛的上边跨越两段凹口。任一有限边无法分离都须拒绝整条链。
  b.pours[1]!.holes[0]=[pt(3,3),pt(3,7),pt(4.5,7),pt(4.5,5),pt(5.5,5),pt(5.5,7),pt(7,7),pt(7,3)];
  normalizeNestedFaces(b);
  assert.ok(b.pours.every(p=>!p.negativeOrder));
});

test("同批独立岛使用相同层次，空值、跳号和无效层次保留兼容路径",()=>{
  // 最高层次必须等于出现过的层次数量，等深兄弟岛可以重复。
  assert.deepEqual(declaredNegativeDepths([2,1,2,3,2]),[1,0,1,2,1]);
  for (const a of [[],[0,2],[1,3,3],[1,2.5,2],[1,-1,2]]) assert.equal(declaredNegativeDepths(a),undefined);
});

test("英寸坐标精度必须来自一致的 OUTPUT-UNITS 和 FORMAT",()=>{
  const log="OUTPUT-UNITS INCHES\r\nFORMAT 3.5\r\n";
  assert.equal(photoplotInchDigits(log+log),5);
  for (const body of ["",log+"OUTPUT-UNITS MM",log+"FORMAT 2.4",log.replace("3.5","3.6")])
    assert.equal(photoplotInchDigits(body),0);
});
