import assert from "node:assert/strict";
import test from "node:test";
import { resolveArcJunctions16 } from "../src/allegro/arcJunctions16.js";
import { emptyPt, type AllegroBoard, type AllegroPoly, type AllegroPt } from "../src/allegro/types.js";

// 合成轮廓以整数表示板格。起点不带入边，最后一个同位点才描述闭合段。
const pt=(xMm:number,yMm:number)=>({...emptyPt(),xMm,yMm});
const arc=(x:number,y:number,clockwise=false)=>({...pt(x,y),isArc:true,clockwise,radiusMm:5});
const major=()=>[pt(0,-5),arc(-5,0),pt(0,-5)];
const branch=()=>[pt(0,-5),arc(3,-4),pt(3,6),pt(0,-5)];
// 将两张不同来源的 ACTUAL 放在同一张后画正片中，单独改变一个前提。
function island(base:number,pts:AllegroPt[],holes=[[pt(0,0),pt(1,1),pt(1,0),pt(0,0)]]) {
  return {sourceKey:base+100,sourceBaseKey:base,layerIndex:0,netName:"GND",pts,holes} as AllegroPoly;
}
function solve(pours:AllegroPoly[],negative=false,after=true) {
  resolveArcJunctions16({units:{rawToMm:(n:number)=>n},pours,
    plotNegByLayer:[negative,false],etchAfterPadsByLayer:[after,true]} as unknown as AllegroBoard);
}
const edges=(r:AllegroPt[])=>r.map(p=>[p.xMm,p.yMm,p.isArc?(p.clockwise?2:3):1]);

test("16.x 同向外弧即使有真实交点，也不能从局部接点推断外环拆分",()=>{
  const raw=major(),a=island(1,raw),b=island(2,branch());
  solve([a,b]);
  assert.equal(a.pts,raw);
  assert.deepEqual(b.pts,branch());
});

test("16.x 孔边反向使用邻岛外环，轮廓切在首点和其他位置应相同",()=>{
  const a=pt(3,6),b=pt(3,-4),c=arc(0,-5,true);
  for(const contour of [[a,b,c,a],[b,c,a,b]]) {
    const raw=[major()],p=island(1,[pt(8,8),pt(9,8),pt(8,9),pt(8,8)],raw);
    solve([p,island(2,contour)]);
    assert.equal(p.sourceHoles,raw);
    assert.deepEqual(edges(p.holes[0]!),[[0,-5,1],[3,-4,3],[3,4,1],[-5,0,3],[0,-5,1]]);
    assert.deepEqual(contour.find(e=>e.isArc)?.clockwise,true);
  }
});

test("16.x 闭合缝若是弧或带宽边，不能当作零宽直边重建孔",()=>{
  for (const end of [arc(3,-4),{...pt(3,-4),widthMm:1}]) {
    const raw=[major()],p=island(1,[],raw);
    solve([p,island(2,[pt(3,-4),arc(0,-5,true),pt(3,6),end])]);
    assert.equal(p.holes,raw);
  }
});

// 逆向边从 (3,-4) 出发，上一条直边在 (3,4) 与孔弧第二次相交。
// 将上端点移到 (7,-1) 得到严格相切，移到 (3,1) 则只有延长线相交。
const reverse=(x=3,y=6)=>[pt(x,y),pt(3,-4),arc(0,-5,true),pt(x,y)];
test("16.x 相切、延长线、开环、同 BASE、多解和不同层网均保留原始孔",()=>{
  for(const peers of [
    [island(2,reverse(7,-1))],[island(2,reverse(3,1))],
    [island(2,reverse().slice(0,-1))],[island(1,reverse())],[island(0,reverse())],
    [island(2,reverse()),island(3,reverse())],
    [{...island(2,reverse()),layerIndex:1}],[{...island(2,reverse()),netName:"VCC"}]
  ]) {
    const raw=[major()],p=island(1,[],raw);
    solve([p,...peers]);
    assert.equal(p.holes,raw);
  }
});

test("16.x 负片和非后画层不参与孔边接续",()=>{
  for(const [negative,after] of [[true,true],[false,false]]) {
    const raw=[major()],p=island(1,[],raw);
    solve([p,island(2,reverse())],negative,after);
    assert.equal(p.holes,raw);
  }
});

test("16.x 尾端反向支路独立求交，交换实铜次序保持孔边方向",()=>{
  // 尾端沿主弧到达 (3,-4)，随后沿反向直线返回 (3,4)。
  const tail=[pt(-5,0),arc(3,4,true),pt(3,-6),pt(-5,0)];
  const head=[pt(1,-6),pt(0,-5),pt(1,-6)];
  for(const order of [true,false]){
    const p=island(1,head,[major()]),q=island(2,tail);
    solve(order?[p,q]:[q,p]);
    assert.deepEqual(edges(p.holes[0]!),[[0,-5,1],[3,-4,3],[3,4,1],[-5,0,3],[0,-5,1]]);
  }
});

// 两个样板各自只取一条孔弧及相邻岛的入边。单位为源板格，避免被 Gerber 格上取整掩盖。
test("16.x 两条有限圆弧相交时在交点更换圆心，不替换为直弦",()=>{
  const a=pt(36647973,38956004);
  const c={...arc(36647973,39169796,true),cxMm:36550000,cyMm:39062900,radiusMm:145001.5984222243};
  const u=pt(36408221,39031750),v=pt(36409985,39025200);
  const q={...arc(a.xMm,a.yMm),cxMm:36550000.01204562,cyMm:39062900.2342146,radiusMm:145001.76294780293};
  const origin=[a,c,a],p=island(1,[],[origin]);
  solve([p,island(2,[u,v,q,u])]);
  // 两段都沿孔的原始方向，第一段借用邻岛支撑圆，第二段回到原圆。
  const out=p.holes[0]!;
  assert.equal(out.length,4);
  assert.deepEqual(out.slice(1,3).map(x=>[x.isArc,x.clockwise,x.cxMm]),[[true,true,q.cxMm],[true,true,c.cxMm]]);
  assert.deepEqual([Math.round(out[1]!.xMm/100),Math.round(out[1]!.yMm/100)],[364416,389666]);
  assert.equal(p.sourceHoles?.[0],origin);
});

test("16.x 同一孔弧的首尾按扫向分别求交，保留两侧短直边",()=>{
  const a=pt(54465421,59186041),z=pt(54465421,59369459);
  const c={...arc(z.xMm,z.yMm,true),cxMm:54366350,cyMm:59277750,radiusMm:135002.23598889023};
  const u=pt(54393293,59145287),v=pt(54399926,59146990);
  const w=pt(54399926,59408510),t=pt(54393293,59410213);
  const rim=(p:AllegroPt,cyMm:number)=>({...arc(p.xMm,p.yMm),cxMm:54366350.45741846,cyMm,radiusMm:135002.06060396624});
  const p=island(1,[],[[a,c,a]]);
  solve([p,island(2,[u,v,rim(a,59277750.23595754),z,rim(w,59277749.76404246),t,u])]);
  // 分别检查入、出两处板格及中段半径，避免误将相交后的短直边并入弧段。
  const r=p.holes[0]!;
  assert.deepEqual(edges(r).map(e=>e[2]),[1,2,1,2,1,2,1]);
  assert.deepEqual([r[2]!,r[3]!].map(q=>[Math.round(q.xMm/100),Math.round(q.yMm/100)]),
    [[543997,591469],[543997,594086]]);
  assert.equal(r[3]!.radiusMm,c.radiusMm);
});
