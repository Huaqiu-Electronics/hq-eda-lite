import assert from "node:assert/strict";
import test from "node:test";
import { chordArc } from "../src/allegro/windowEdges";
import { normalizeCoveredAllegroVoids } from "../src/allegro/coveredVoids";
import { emptyPt, type AllegroBoard, type AllegroPt } from "../src/allegro/types";

const point = (xMm:number,yMm:number) => ({...emptyPt(),xMm,yMm});
const box = (r:number) => [point(-r,-r),point(r,-r),point(r,r),point(-r,r)];

function fixture(hole: AllegroPt[]) {
  const cover = box(5);
  // 外环的上边改为远离孔的局部弧，两段公切线仍在孔的左右。
  cover.splice(3,0,point(1,5),{...point(-1,5),isArc:true,cyMm:5,radiusMm:1});
  return {notes:[],plotNegByLayer:[false],pours:[
    {netName:"GND",layerIndex:0,sourceKey:1,pts:box(9),holes:[hole]},
    {netName:"GND",layerIndex:0,sourceKey:2,pts:cover,holes:[]},
  ]} as unknown as AllegroBoard;
}

/** 两个独立 BASE 的开窗共用底边的一部分，内侧开窗在上角有圆角。 */
function tangentWindows() {
  const wide=[...box(2),point(-2,-2)];
  const inner=[point(-1,-2),point(2,-2),point(2,1),
    {...point(1,2),isArc:true,cxMm:1,cyMm:1,radiusMm:1},point(-1,2),point(-1,-2)];
  const b=fixture(wide),[p,q]=b.pours;
  b.units={rawToMm:n=>n/10000} as AllegroBoard["units"];
  p!.sourceBaseKey=11;
  q!.sourceBaseKey=12;
  q!.holes=[inner];
  return {b,p:p!,q:q!,wide,inner};
}

test("同网共边孔按双向包含保留真弧，换起点或交换岛顺序不改变结果",()=>{
  for (const reverse of [false,true]) {
    const {b,p,q,wide,inner}=tangentWindows();
    if (reverse) {
      b.pours.reverse();
      wide.shift();
      wide.push({...wide[0]!});
    }
    normalizeCoveredAllegroVoids(b);
    assert.deepEqual(p.holes,[inner]);
    assert.equal(p.sourceHoles![0],wide);
    assert.equal(q.holes[0],inner);
    normalizeCoveredAllegroVoids(b);
    assert.deepEqual(p.holes,[inner]);
  }
});

test("共边孔若有外伸弧、反向接边、跨网、笔宽或负片，原孔不变",()=>{
  for (const mode of ["arc","opposite","net","width","negative","static"]) {
    const {b,p,q,wide,inner}=tangentWindows();
    // 同一组顶点改走大弧，弧中部伸到大孔外，不能只比较顶点。
    if (mode==="arc") Object.assign(inner[3]!,{cxMm:2,cyMm:2});
    if (mode==="opposite") q.holes=[[point(-1,-2),point(-1,-3),point(1,-3),point(1,-2),point(-1,-2)]];
    if (mode==="net") q.netName="VCC";
    if (mode==="width") inner[2]!.widthMm=0.1;
    if (mode==="negative") b.plotNegByLayer[0]=true;
    if (mode==="static") {delete p.sourceBaseKey; delete q.sourceBaseKey;}
    normalizeCoveredAllegroVoids(b);
    assert.equal(p.holes[0],wide,mode);
  }
});

test("截圆入弧由正式弦的两端、半径和原圆心侧确定，不受顺逆时针影响",()=>{
  for (const sign of [-1,1]) for (const clockwise of [false,true]) {
    const b={...point(4,3),isArc:true,clockwise,radiusMm:5,cxMm:1.1,cyMm:3+sign*4};
    const q=chordArc(point(-2,3),b);
    assert.deepEqual(q,{...b,cxMm:1,cyMm:3+sign*4});
    // 退化、超径及未知侧保留源弧，不能反转圆心侧。
    assert.equal(chordArc(b,b),b);
    assert.equal(chordArc(point(-7,3),b),b);
    const ambiguous={...b,cyMm:3};
    assert.equal(chordArc(point(-2,3),ambiguous),ambiguous);
  }
});

test("一条实铜带截圆形成两个独立弓形，保留每个闭环和未经修改的 BASE",()=>{
  for (const reverse of [false,true]) {
    // 复用源整圆的三分点表示。实际切口由铜带和圆的交点决定，不能把三分点插回切口。
    const hole=[0,1,2,0].map(i=>{
      const a=i*2*Math.PI/3;
      return {...point(5*Math.cos(a),5*Math.sin(a)),isArc:true,radiusMm:5};
    });
    const board=fixture(hole),[owner,peer]=board.pours;
    board.units={rawToMm:v=>v/1000} as AllegroBoard["units"];
    peer!.sourceBaseKey=7;
    peer!.pts=[point(-3,-7),point(-3,7),point(3,7),point(3,-7),point(-3,-7)];
    if (reverse) board.pours.reverse();
    normalizeCoveredAllegroVoids(board);
    assert.equal(owner!.sourceHoles![0],hole);
    // 两侧各有一个 3-4-5 弓形，内外顺序改变后仍须成对存在。
    assert.equal(owner!.holes.length,2);
    assert.deepEqual(new Set(owner!.holes.map(h=>h[0]!.xMm)),new Set([-3,3]));
    for (const [a,b,c,...rest] of owner!.holes) {
      assert.deepEqual(rest,[]);
      assert.deepEqual(a,c);
      assert.equal(b!.isArc,false);
      assert.equal(a!.isArc,true);
      assert.equal(a!.radiusMm,5);
      assert.deepEqual([a!.cxMm,a!.cyMm],[0,0]);
      assert.deepEqual(new Set([a!.yMm,b!.yMm]),new Set([-4,4]));
    }
    // 同一条铜带再次遇到已分好的两个独立孔时，不得重复追加分量。
    const first=owner!.holes;
    normalizeCoveredAllegroVoids(board);
    assert.deepEqual(owner!.holes,first);
  }
});
