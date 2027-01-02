import assert from "node:assert/strict";
import test from "node:test";
import { internallyTangent } from "../src/allegro/containedDisk";
import { normalizeCoveredAllegroVoids } from "../src/allegro/coveredVoids";
import { emptyPt, type AllegroBoard, type AllegroPt } from "../src/allegro/types";

const point = (xMm:number,yMm:number) => ({...emptyPt(),xMm,yMm});
const box = (r:number) => [point(-r,-r),point(r,-r),point(r,r),point(-r,r)];
function slot() {
  // 到达点持有弧属性。两弧均顺时针，下弧从右到左，上弧从左到右。
  return [point(1,-1),{...point(-1,-1),isArc:true,clockwise:true,cyMm:-1,radiusMm:1},
    point(-1,1),{...point(1,1),isArc:true,clockwise:true,cyMm:1,radiusMm:1}];
}

function fixture(hole: AllegroPt[]) {
  const cover = box(5);
  // 外环的上边改为远离孔的局部弧，两段公切线仍在孔的左右。
  cover.splice(3,0,point(1,5),{...point(-1,5),isArc:true,cyMm:5,radiusMm:1});
  return {notes:[],plotNegByLayer:[false],pours:[
    {netName:"GND",layerIndex:0,sourceKey:1,pts:box(9),holes:[hole]},
    {netName:"GND",layerIndex:0,sourceKey:2,pts:cover,holes:[]},
  ]} as unknown as AllegroBoard;
}

/** 与原生整圆的三段弧表达一致，最后一段回到首点。 */
function disk(r:number, x=0) {
  return [0,1,2,0].map(i => {
    const angle = 2*Math.PI*i/3;
    return {...point(x+r*Math.cos(angle),r*Math.sin(angle)), isArc:true, cxMm:x, radiusMm:r};
  });
}

test("同网直边贯穿两个半圆时仅保留未覆盖侧的长圆弧段", () => {
  for (const reverse of [true,false]) {
    const ring = slot();
    if (reverse) ring.push({...ring[0]!});
    const board = fixture(ring), [owner,cover] = board.pours;
    cover!.pts = [point(-5,-5),point(0.6,-5),point(0.6,5),point(-5,5)];
    if (reverse) board.pours.reverse();
    normalizeCoveredAllegroVoids(board);
    const trimmed = owner!.holes[0]!;
    assert.equal(trimmed.length,ring.length);
    assert.deepEqual(trimmed.slice(0,4).map(p => [p.xMm,p.yMm]),[[1,-1],[0.6,-1.8],[0.6,1.8],[1,1]]);
    assert.deepEqual(trimmed.filter(p => p.isArc).map(p => [p.cyMm,p.radiusMm,p.clockwise]),
      [[-1,1,true],[1,1,true]]);
    assert.equal(owner!.sourceHoles![0],ring);
    normalizeCoveredAllegroVoids(board);
    assert.deepEqual(owner!.holes,[trimmed]);
  }
});

test("相切、多边切入、覆盖岛有孔或参与网络不同时不裁剪长圆", () => {
  for (const mode of ["tangent","short","void","other","negative","second"]) {
    const ring=slot(), board=fixture(ring), cover=board.pours[1]!;
    const x=mode==="tangent" ? 1 : 0.6;
    const y=mode==="short" ? 1.8 : 5;
    cover.pts=[point(-5,-5),point(x,-5),point(x,y),point(-5,y)];
    if (mode==="void") cover.holes.push(box(0.25));
    if (mode==="other") cover.netName="PWR";
    if (mode==="negative") board.plotNegByLayer[0]=true;
    if (mode==="second") board.pours.push({...cover,sourceKey:3});
    normalizeCoveredAllegroVoids(board);
    assert.equal(board.pours[0]!.holes[0],ring,mode);
  }
});

test("同心孔取交集只改变 ACTUAL，保留中心避让和各自的原始环",()=>{
  for (const reverse of [true,false]) {
    const original=disk(2), small=disk(1), b=fixture(original);
    const [owner,other]=b.pours;
    other!.holes=[small];
    if (reverse) b.pours.reverse();
    normalizeCoveredAllegroVoids(b);
    assert.deepEqual(owner!.holes,[small]);
    // 替换后的内孔归本岛所有，后续编辑不能联动另一个岛。
    assert.notEqual(owner!.holes[0],small);
    assert.deepEqual(owner!.sourceHoles,[original]);
    assert.equal(other!.holes[0],small);
    normalizeCoveredAllegroVoids(b);
    assert.deepEqual(owner!.sourceHoles,[original]);
    assert.equal(b.pours.length,2);
  }
});

test("异网、异层、反相、偏心及环带不完整时均保留大孔",()=>{
  const cases:((b:AllegroBoard)=>void)[]=[
    b=>{b.pours[1]!.netName="PWR";},
    b=>{b.pours[1]!.layerIndex=1; b.plotNegByLayer.push(false);},
    b=>{b.plotNegByLayer[0]=true;},
    b=>{b.pours[1]!.sourceKey=1;},
    // 即使仅相差 1 nm，偏心孔也不能按同心圆求交。
    b=>{b.pours[1]!.holes=[disk(1,0.000001)];},
    b=>{b.pours[1]!.holes.push(disk(0.1,1.6));},
    b=>{b.pours[1]!.pts=box(2);},
    b=>{b.pours[1]!.holes[0]![2]!.clockwise=true;},
    b=>{b.pours[1]!.holes[0]![2]!.xMm+=0.000001;},
    b=>{b.pours[1]!.holes[0]!.forEach(p=>p.widthMm=0.1);},
  ];
  for (const change of cases) {
    const original=disk(2), b=fixture(original);
    b.pours[1]!.holes=[disk(1)];
    change(b);
    normalizeCoveredAllegroVoids(b);
    assert.equal(b.pours[0]!.holes[0],original);
    assert.equal(b.pours[0]!.sourceHoles,undefined);
  }
});

test("同网实铜完整覆盖长圆时仅整理 ACTUAL，闭合边和横向长圆一致",()=>{
  const a=slot(), b=slot();
  // 改变起点并显式闭合，避免把重复首点计算为第五条边。
  b.push(b.shift()!);
  b.unshift({...b.at(-1)!,isArc:false});
  const horizontal=a.map(p=>({...p,xMm:-p.yMm,yMm:p.xMm,cxMm:-p.cyMm,cyMm:p.cxMm}));
  for(const hole of [a,b,horizontal]) {
    const board=fixture(hole);
    normalizeCoveredAllegroVoids(board);
    assert.equal(board.pours[0]!.holes.length,0);
    assert.equal(board.pours[0]!.sourceHoles![0],hole);
    assert.equal(board.pours.length,2);
  }
});

test("支撑圆、内孔或边界可能接触时保留开窗，负片和异网不参与证明",()=>{
  // 四条边本身不能证明开窗是长圆，还要核对两条弧的方向和半径。
  const cases:((b:AllegroBoard)=>void)[]=[
    b=>{b.pours[1]!.pts[4]!.radiusMm=3;},
    b=>{b.pours[1]!.holes.push(box(0.25));},
    b=>{b.pours[1]!.pts=box(2);},
    b=>{b.pours[1]!.netName="PWR";},
    b=>{b.plotNegByLayer[0]=true;},
    b=>{b.pours[0]!.holes[0]![1]!.clockwise=false;},
    b=>{b.pours[0]!.holes[0]![1]!.radiusMm=0.5;},
  ];
  for(const change of cases) {
    const b=fixture(slot());
    change(b);
    normalizeCoveredAllegroVoids(b);
    assert.equal(b.pours[0]!.holes.length,1);
  }
});

test("同网直边横贯矩形时保留未覆盖侧，跨岛与绕向无关",()=>{
  for (const reverse of [true,false]) {
    const ring=box(2), board=fixture(ring), [owner,cover]=board.pours;
    cover!.pts=[point(-4,1),point(4,1),point(4,4),point(-4,4)];
    if (reverse) { cover!.pts.reverse(); board.pours.reverse(); }
    normalizeCoveredAllegroVoids(board);
    assert.deepEqual(owner!.holes[0]!.map(p=>p.yMm),[-2,-2,1,1]);
    assert.equal(owner!.sourceHoles![0],ring);
    normalizeCoveredAllegroVoids(board);
    assert.deepEqual(owner!.holes[0]!.map(p=>p.yMm),[-2,-2,1,1]);
  }
});

test("覆盖岛内孔、多边切入和接触端点都不能证明矩形的差集",()=>{
  for (const mode of ["inner","corner","touch","foreign","negative","stroke"]) {
    const ring=box(2), board=fixture(ring), cover=board.pours[1]!;
    const x=mode==="touch" ? 2 : mode==="corner" ? 1 : 4;
    cover.pts=[point(-4,1),point(x,1),point(x,4),point(-4,4)];
    if (mode==="inner") cover.holes.push(box(1.5));
    if (mode==="foreign") cover.netName="VCC";
    if (mode==="negative") board.plotNegByLayer[0]=true;
    if (mode==="stroke") ring[0]!.widthMm=0.05;
    normalizeCoveredAllegroVoids(board);
    assert.equal(board.pours[0]!.holes[0],ring,mode);
  }
});

test("开窗弧按同网直边的两个真交点顺序分段，保留弧向与原网格",()=>{
  for (const mode of ["cut","reverse","tangent","miss","negative","foreign","arc","hole"]) {
    // 半圆从左至右顺时针经过上方，两条竖边与其相交于 (±3,4)。
    const ring=[point(-5,0),{...point(5,0),isArc:true,clockwise:true,radiusMm:5},
      point(5,-1),point(-5,-1)];
    if (mode==="reverse") {
      ring[1]!.clockwise=false;
      ring[0]!.xMm=5;ring[1]!.xMm=-5;
      ring[2]!.xMm=-5;ring[3]!.xMm=5;
    }
    const board=fixture(ring), [owner,cover]=board.pours;
    Object.assign(board,{units:{rawToMm:(v:number)=>v/100}});
    const x=mode==="tangent" ? 5 : 3, top=mode==="miss" ? 2 : 6;
    // 相切用例的底边放在半圆以下，避免底边自身又穿过两次圆弧。
    const bottom=mode==="tangent" ? -2 : 1;
    cover!.pts=[point(-x,bottom),point(x,bottom),point(x,top),point(-x,top)];
    if (mode==="negative") board.plotNegByLayer[0]=true;
    if (mode==="arc") Object.assign(cover!.pts[1]!,{isArc:true,cyMm:bottom,radiusMm:x});
    if (mode==="hole") cover!.holes.push(box(1).map(p=>({...p,yMm:p.yMm+4})));
    if (mode==="foreign") cover!.netName="VCC";
    normalizeCoveredAllegroVoids(board);
    if (mode!=="cut" && mode!=="reverse") {
      assert.equal(owner!.holes[0],ring,mode);
      continue;
    }
    const split=owner!.holes[0]!;
    const first=mode==="cut" ? -3 : 3;
    assert.equal(split.length,6);
    assert.deepEqual(split.slice(1,3).map(p=>[p.xMm,p.yMm]),[[first,4],[-first,4]]);
    assert.ok(split.slice(1,4).every(p=>p.isArc && p.radiusMm===5 && p.clockwise===(mode==="cut")));
    assert.equal(owner!.sourceHoles![0],ring);
    normalizeCoveredAllegroVoids(board);
    assert.deepEqual(owner!.holes[0],split);
  }
});

/** 同网岛上边沿圆弧凹入，直边分别在 x=±4 进入和离开半径 5 的孔。 */
function notchBoard() {
  const b=fixture(disk(5));
  // 显式 BOUNDARY 关联的实铜覆过另一个独立岛的整圆孔。
  b.pours[1]!.sourceBaseKey=3;
  Object.assign(b,{units:{rawToMm:(v:number)=>v/100}});
  b.pours[1]!.pts=[point(-7,-7),point(-7,-3),point(-3,-3),
    {...point(3,-3),isArc:true,radiusMm:Math.sqrt(18)},point(7,-3),point(7,-7),point(-7,-7)];
  return b;
}

test("同网实铜切入整圆时保留两段直边、源弧和剩余孔弧，BASE 独立",()=>{
  for (const reverse of [false,true]) {
    const b=notchBoard(), [owner,cover]=b.pours;
    const original=owner!.holes[0]!, contour=cover!.pts;
    if (reverse) b.pours.reverse();
    normalizeCoveredAllegroVoids(b);
    const actual=owner!.holes[0]!;
    assert.deepEqual(actual.map(p=>[p.xMm,p.yMm,p.isArc]),
      [[-4,-3,true],[-3,-3,false],[3,-3,true],[4,-3,false],[-4,-3,true]]);
    assert.equal(actual[2]!.radiusMm,Math.sqrt(18));
    assert.equal(actual.at(-1)!.radiusMm,5);
    assert.equal(owner!.sourceHoles![0],original);
    assert.equal(cover!.pts,contour);
  }
});

test("直线切入和切出量化到内侧弧端时保留到达弧及另一段切口",()=>{
  for (const reverse of [false,true]) {
    const b=notchBoard(),[owner,cover]=b.pours;
    // 原板每格 0.01 mm。交点严格落在边的内部，量化后才与端点重合。
    // 此处不能先将半径归整为 5，否则正交穿越会被误当成端点接触。
    const original=disk(5.002);
    owner!.holes=[original];
    // 左凹边的两个真交点量化到原弧两端，右臂另有两处独立交点。底部在孔外相连。
    cover!.pts=[point(-7,-7),point(-7,7),point(-4,7),point(-4,3),
      {...point(-4,-3),isArc:true,radiusMm:5},point(-4,-6),point(3,-6),
      point(3,6),point(7,6),point(7,-7),point(-7,-7)];
    if (reverse) b.pours.reverse();
    normalizeCoveredAllegroVoids(b);
    const result=owner!.holes[0]!;
    assert.deepEqual(result.map(p=>[p.xMm,p.yMm,p.isArc]),
      [[-4,3,true],[-4,-3,true],[3,-4,true],[3,4,false],[-4,3,true]]);
    // 入口由孔弧抵达，出口由兄弟岛的凹弧抵达。省掉直边也必须保留两个不同的支撑圆。
    assert.deepEqual(result.filter(p=>p.isArc).map(p=>p.radiusMm),[5.002,5,5.002,5.002]);
    assert.equal(owner!.sourceHoles![0],original);
  }
});

test("两个真实交点量化到同一点时不能生成零长裁剪路径",()=>{
  const b=notchBoard(),[owner,cover]=b.pours;
  // 两交点的横坐标符号相反，绝对值均不足半格。此时不能用量化点的符号区分出入口。
  const original=disk(5.000001);
  owner!.holes=[original];
  cover!.pts=[point(-7,-7),point(-7,-5),point(7,-5),point(7,-7),point(-7,-7)];
  normalizeCoveredAllegroVoids(b);
  // 原圆允许在交点分段，但不能插入零长直线，也不能将两个交点分别写入。
  const ring=owner!.holes[0]!;
  assert.ok(ring.every(p=>p.isArc && p.radiusMm===5.000001));
  assert.ok(ring.slice(1).every((p,i)=>p.xMm!==ring[i]!.xMm || p.yMm!==ring[i]!.yMm));
  assert.ok(!b.notes.some(t=>t.includes("裁圆孔 1")));
});

test("内孔干涉、负片、异网、多重裁剪和非零笔宽保留原生整圆",()=>{
  for (const mode of ["hole","negative","foreign","otherLayer","two","stroke","touch"]) {
    const b=notchBoard(), [owner,cover]=b.pours;
    const ring=owner!.holes[0]!;
    if (mode==="hole") cover!.holes=[box(1)];
    if (mode==="negative") b.plotNegByLayer[0]=true;
    if (mode==="foreign") cover!.netName="VCC";
    if (mode==="otherLayer") cover!.layerIndex=1;
    if (mode==="two") b.pours.push({...cover!,sourceKey:4});
    if (mode==="stroke") cover!.pts[3]!.widthMm=0.2;
    if (mode==="touch") cover!.pts[2]=point(-4,-3);
    normalizeCoveredAllegroVoids(b);
    assert.equal(owner!.holes[0],ring,mode);
  }
});

test("两个实铜外弧在共同网格交点处分段，保持两侧圆心与原始编辑边界",()=>{
  const b=notchBoard(),[left,right]=b.pours;
  left!.holes=[];
  left!.pts=[point(0,-5),{...point(0,5),isArc:true,radiusMm:5},
    point(0,7),point(12,7),point(12,-7),point(0,-7),point(0,-5)];
  right!.pts=[point(6,5),{...point(6,-5),isArc:true,cxMm:6,radiusMm:5},
    point(6,-7),point(-6,-7),point(-6,7),point(6,7),point(6,5)];
  const base=b.pours.map(p=>p.pts);
  normalizeCoveredAllegroVoids(b);
  for (const [i,p] of b.pours.entries()) {
    const xy=p.pts.filter(t=>t.isArc).map(t=>[t.xMm,t.yMm,t.cxMm,t.radiusMm]);
    assert.deepEqual(xy,i ? [[3,4,6,5],[3,-4,6,5],[6,-5,6,5]] :
      [[3,-4,0,5],[3,4,0,5],[0,5,0,5]]);
    assert.equal(p.sourceOuter,base[i]);
  }
});

test("两个独立源形之间只保留原有分段，静态直边不改写原生整圆",()=>{
  for (const mode of ["unlinked","self","straight"]) {
    const b=notchBoard(), [owner,cover]=b.pours;
    // BASE 自指无法证明动态岛归属。即使轮廓相交，也不应让静态面参与动态裁孔。
    cover!.sourceBaseKey=mode==="self" ? cover!.sourceKey : undefined;
    if (mode==="straight") cover!.pts[3]=point(3,-3);
    const ring=owner!.holes[0]!;
    normalizeCoveredAllegroVoids(b);
    assert.ok(owner!.holes[0]!.every(p=>p.isArc && p.radiusMm===5));
    if (mode!=="straight") assert.equal(owner!.holes[0],ring);
    assert.ok(!b.notes.some(t=>t.includes("裁圆孔")));
  }
});

/** 贯穿两圆的狭缝。两个独立窗口分别由上下直线段和两侧圆弧围合。 */
function pairedWindows() {
  const h=[point(-3,-0.6),point(-3,0.6),point(3,0.6),point(3,-0.6),point(-3,-0.6)];
  const b=fixture(h);
  Object.assign(b,{units:{rawToMm:(v:number)=>v/1000}});
  b.pours[0]!.sourceBaseKey=3;
  b.pours[1]!.holes=[disk(1,-1.5),disk(1,1.5)];
  return b;
}

test("同网岛对开窗取交，保留多个弧线闭环和各自 BASE，不依赖输入顺序",()=>{
  for (const reverse of [false,true]) {
    const b=pairedWindows(), [owner,other]=b.pours;
    const original=b.pours.map(p=>p.holes);
    if(reverse) b.pours.reverse();
    normalizeCoveredAllegroVoids(b);
    for (const [i,p] of [owner!,other!].entries()) {
      assert.equal(p.sourceHoles,original[i]);
      assert.equal(p.holes.length,2);
      for(const [j,h] of p.holes.entries()) {
        assert.deepEqual(h[0],h.at(-1));
        const edges=h.slice(1);
        assert.equal(edges.filter(q=>!q.isArc).length,2);
        assert.ok(edges.filter(q=>q.isArc).every(q=>q.radiusMm===1 && q.cxMm===(j ? 1.5 : -1.5)));
        assert.ok(edges.every(q=>Math.abs(q.yMm)<=0.6));
        const ends=edges.filter(q=>Math.abs(q.yMm)===0.6).map(q=>Math.round(10*q.xMm));
        assert.deepEqual(ends.sort((x,y)=>x-y),j ? [7,7,23,23] : [-23,-23,-7,-7]);
      }
    }
  }
});

test("负片、异网、缺少动态关联、带笔宽或覆盖不完整时不对公共窗口求交",()=>{
  for (const mode of ["negative","foreign","unlinked","stroke","partial","two"]) {
    const b=pairedWindows(), [p,q]=b.pours;
    if(mode==="negative") b.plotNegByLayer[0]=true;
    if(mode==="foreign") q!.netName="VCC";
    if(mode==="unlinked") p!.sourceBaseKey=undefined;
    if(mode==="stroke") p!.holes[0]![1]!.widthMm=0.1;
    if(mode==="partial") q!.pts=box(2);
    if(mode==="two") b.pours.push({...q!,sourceKey:4});
    const before=p!.holes[0];
    normalizeCoveredAllegroVoids(b);
    assert.equal(p!.holes.length,1,mode);
    assert.equal(p!.holes[0],before,mode);
  }
});

test("同心孔的邻孔外包重叠时按真实圆弧判定，保留相交的第二窗口",()=>{
  for(const x of [1.8,1.6]) {
    const b=fixture(disk(2)),[p,q]=b.pours;
    p!.sourceBaseKey=3;
    Object.assign(b,{units:{rawToMm:(v:number)=>v/1000}});
    // x=y=1.8 时中心距大于半径和，x=y=1.6 时有两个真交点。
    const near=disk(0.4,x).map(p=>({...p,cyMm:x,yMm:p.yMm+x}));
    q!.holes=[disk(1),near];
    normalizeCoveredAllegroVoids(b);
    assert.equal(p!.holes.length,x===1.8 ? 1 : 2);
    assert.ok(p!.holes[0]!.every(h=>h.radiusMm===1));
    if(x===1.6) assert.deepEqual([...new Set(p!.holes[1]!.map(h=>h.radiusMm))].sort(),[0.4,2]);
    assert.equal(p!.sourceHoles![0]![0]!.radiusMm,2);
  }
});

/** 两段反向直径上的同向半圆，首点不带入边。 */
function halves(r:number,clockwise=false) {
  const edge=(y:number)=>({...point(0,y),isArc:true,clockwise,radiusMm:r});
  return [point(0,r),edge(-r),edge(r)];
}

test("同网独立圆环覆盖同心开窗时保留中心孔及原 BASE，材料顺序不影响结果",()=>{
  for (const reverse of [false,true]) {
    const hole=disk(2), board=fixture(hole);
    const [owner,other]=board.pours;
    // 外环和内孔方向可以相反，但同一个环内的两条弧必须同向。
    other!.pts=halves(3,true);
    other!.holes=[halves(1)];
    if (reverse) board.pours.reverse();
    normalizeCoveredAllegroVoids(board);
    // 裁小的整周孔不接管独立铜环的原生半圆，两岛各自保留来源。
    assert.equal(owner!.holes[0]!.length,4);
    assert.ok(owner!.holes[0]!.every(p=>p.isArc && p.radiusMm===1 && !p.clockwise));
    assert.deepEqual(other!.holes,[halves(1)]);
    assert.deepEqual(owner!.sourceHoles,[hole]);
    assert.notEqual(owner!.holes[0],other!.holes[0]);
    assert.equal(board.pours.length,2);
  }
});

test("偏心、断弧、反向折返、额外开窗及不同物理归属不能证明圆环覆盖",()=>{
  const cases:((b:AllegroBoard)=>void)[]=[
    b=>{b.pours[1]!.netName="VCC";},
    b=>{b.pours[1]!.layerIndex=1;},
    b=>{b.plotNegByLayer[0]=true;},
    b=>{b.pours[1]!.sourceKey=1;},
    b=>{b.pours[1]!.pts=halves(1.5);},
    b=>{b.pours[1]!.pts[1]!.clockwise=true;},
    // 即便在正式存储单位只偏离 1 nm，也不把弦端点吸附到直径上。
    b=>{b.pours[1]!.pts[1]!.xMm=0.000001;},
    b=>{b.pours[1]!.pts[2]!.yMm-=0.000001;},
    b=>{b.pours[1]!.holes.push(disk(0.1,1.4));},
    b=>{b.pours[1]!.holes[0]![1]!.widthMm=0.1;},
    b=>{for (const p of b.pours[1]!.holes[0]!) { p.xMm+=0.000001; p.cxMm+=0.000001; }},
  ];
  for (const edit of cases) {
    const hole=disk(2), b=fixture(hole);
    b.pours[1]!.pts=halves(3);
    b.pours[1]!.holes=[halves(1)];
    edit(b);
    normalizeCoveredAllegroVoids(b);
    assert.deepEqual(b.pours[0]!.holes,[hole]);
  }
});

test("斜边外包重叠时依整数投影证明同心开窗覆盖，接触或穿越则保留原孔", () => {
  for (const reverse of [false,true]) for (const flip of [1,-1]) {
    // 斜边为 x + flip*y = c。大孔外包支撑值为 4 mm，在一个存储单位两侧分别验证。
    for (const c of [4.000001,4,3.999999,2]) {
      const large=disk(2), small=disk(1), b=fixture(large);
      const [owner,other]=b.pours;
      other!.holes=[small];
      other!.pts=[point(-5,-5*flip),point(5,-5*flip),point(5,(c-5)*flip),
        point(c-5,5*flip),point(-5,5*flip)];
      if (reverse) other!.pts.reverse();
      normalizeCoveredAllegroVoids(b);
      assert.deepEqual(owner!.holes,[c>4 ? small : large]);
      assert.equal(other!.holes[0],small);
      if (c>4) assert.equal(owner!.sourceHoles![0],large);
    }
  }
});

test("ETCH 后画的无孔岛独立曝光，带孔岛仍须先裁孔",()=>{
  for (const after of [false,true]) for (const withWindow of [false,true]) {
    const b=notchBoard(), [owner,cover]=b.pours;
    b.etchAfterPadsByLayer=[after];
    // 额外孔处于目标圆及其外包之外，覆盖轮廓保持不变。
    if (withWindow) cover!.holes.push(disk(0.1,6).map(p=>({...p,yMm:p.yMm-6,cyMm:-6})));
    normalizeCoveredAllegroVoids(b);
    const out=owner!.holes[0]!;
    assert.equal(out.every(p=>p.isArc && p.radiusMm===5),after && !withWindow);
    assert.equal(out.some(p=>p.isArc && p.radiusMm===Math.sqrt(18)),!after || withWindow);
  }
});

test("后画无孔岛不与先曝光的外弧互相分段，保留带孔岛交点",()=>{
  for (const after of [false,true]) for (const empty of [false,true]) {
    const b=notchBoard(), [owner,cover]=b.pours;
    b.etchAfterPadsByLayer=[after];
    owner!.pts=disk(5);
    owner!.holes=[disk(0.5)];
    if (!empty) cover!.holes.push(disk(0.1,6).map(p=>({...p,yMm:p.yMm-6,cyMm:-6})));
    const count=owner!.pts.length;
    normalizeCoveredAllegroVoids(b);
    assert.equal(owner!.pts.length>count,!after || !empty);
  }
});

test("后画无孔岛仅在两外环真正穿越时用有限弦裁圆，保留编辑孔",()=>{
  for (const mode of ["cross","reverse","inside","touch","open","width","foreign","two"]) {
    const b=notchBoard(),[owner,cover]=b.pours;
    b.etchAfterPadsByLayer=[true];
    owner!.pts=[...box(9),point(-9,-9)];
    const original=owner!.holes[0]!;
    const end=mode==="inside"?7:mode==="touch"?9:12;
    cover!.pts=[point(-7,3),point(-7,end),point(7,end),point(7,3),point(-7,3)];
    if (mode==="reverse") b.pours.reverse();
    if (mode==="open") owner!.pts.pop();
    if (mode==="width") owner!.pts[2]!.widthMm=1;
    if (mode==="foreign") cover!.netName="VCC";
    if (mode==="two") b.pours.push({...cover!,sourceKey:9});
    normalizeCoveredAllegroVoids(b);
    const out=owner!.holes[0]!;
    if (mode==="cross" || mode==="reverse") {
      assert.deepEqual(out.map(p=>[p.xMm,p.yMm,p.isArc]),[[4,3,true],[-4,3,false],[4,3,true]]);
      assert.equal(out.at(-1)!.radiusMm,5);
      assert.equal(owner!.sourceHoles![0],original);
    } else assert.ok(out.every(p=>p.isArc && p.radiusMm===5),mode);
  }
});

test("两个偏心整周开窗只保留公共的两条圆弧，填满的孔与无法验证的孔分开处理",()=>{
  for (const mode of ["lens","filled","partial","two","foreign","stroke","reverse"]) {
    const b=fixture(disk(2,-1)),[p,q]=b.pours;
    Object.assign(b,{units:{rawToMm:(v:number)=>v/1000}});
    p!.sourceBaseKey=3;
    // 单弧外环的四分点是计算点。所有支撑圆均同心、同向且无笔宽。
    const r=mode==="partial" ? 3 : 6;
    q!.pts=[point(r,0),...[point(0,r),point(-r,0),point(0,-r),point(r,0)].map(pt=>
      ({...pt,isArc:true,singleCircle:true,radiusMm:r}))];
    q!.holes=[disk(mode==="filled" ? 0.5 : 2,mode==="filled" ? 3 : 1)];
    if(mode==="two") b.pours.push({...q!,sourceKey:4});
    if(mode==="foreign") q!.netName="VCC";
    if(mode==="stroke") q!.holes[0]![1]!.widthMm=1;
    if(mode==="reverse") b.pours.reverse();
    const before=p!.holes;
    normalizeCoveredAllegroVoids(b);
    if(mode==="filled") {
      assert.equal(p!.holes.length,0);
      assert.equal(p!.sourceHoles,before);
    } else if(mode==="lens" || mode==="reverse") {
      const ring=p!.holes[0]!;
      // 交点为 (0,±√3)，原生三等分点不应出现在实际弧之间。
      assert.deepEqual(ring.map(z=>[z.xMm,z.yMm,z.cxMm]),[[0,1.732,1],[0,-1.732,-1],[0,1.732,1]]);
      assert.ok(ring.every(z=>z.isArc && z.clockwise && z.radiusMm===2));
      assert.equal(p!.sourceHoles,before);
    } else assert.equal(p!.holes,before,mode);
  }
});

test("后画无孔岛裁开复合孔时同步拆分主外弧，未参与的岛保留独立曝光",()=>{
  for(const mode of ["through","reverse","onlyOuter","two","touch"]) {
    const b=notchBoard(),[p,q]=b.pours;
    b.etchAfterPadsByLayer=[true];
    // 主外弧和下方复合孔都被一条无孔实铜穿入。交点分别落在两条竖边和底边。
    p!.pts=[point(5,0),{...point(-5,0),isArc:true,radiusMm:5},point(-5,-5),point(5,-5),point(5,0)];
    p!.holes=[halves(2)];
    const y=mode==="onlyOuter"?3:mode==="touch"?2:-1;
    q!.pts=[point(-3,y),point(-3,7),point(3,7),point(3,y),point(-3,y)];
    if(mode==="reverse") b.pours.reverse();
    if(mode==="two") b.pours.push({...q!,sourceKey:4});
    const before=p!.pts,original=p!.holes;
    normalizeCoveredAllegroVoids(b);
    if(mode==="through" || mode==="reverse") {
      assert.equal(p!.sourceOuter,before);
      assert.equal(p!.sourceHoles,original);
      assert.deepEqual(p!.pts.slice(1,3).map(z=>[z.xMm,z.yMm]),[[3,4],[-3,4]]);
      const edges=p!.holes[0]!.slice(1);
      assert.equal(edges.filter(z=>!z.isArc).length,1);
      assert.deepEqual(edges.filter(z=>z.yMm===-1).map(z=>z.xMm).sort((a,b)=>a-b),[-1.73,1.73]);
    } else assert.equal(p!.pts,before,mode);
  }
});

test("同一复合孔被两个分离圆岛穿入时一次裁剪，原生整圆不留下四分断点",()=>{
  for(const mode of ["through","reverse","overlap","foreign","inside"]) {
    const b=notchBoard(),[p,q]=b.pours;
    b.etchAfterPadsByLayer=[true];
    const top=mode==="inside" ? 4 : 2.2;
    p!.pts=[point(-5,-5),point(5,-5),point(5,top),point(-5,top),point(-5,-5)];
    p!.holes=[halves(2)];
    // 两个原生整周分别切入两个半圆，四分点都不是实际交点。
    const circle=(x:number)=>{
      const r=0.65,y=2.05;
      return [point(x+r,y),...[point(x,y+r),point(x-r,y),point(x,y-r),point(x+r,y)].map(pt=>
        ({...pt,cxMm:x,cyMm:y,isArc:true,singleCircle:true,radiusMm:r}))];
    };
    q!.pts=circle(-1);
    b.pours.push({...q!,sourceKey:4,netName:mode==="foreign"?"VCC":"GND",pts:circle(mode==="overlap"?0.2:1)});
    if (mode==="reverse") b.pours.reverse();
    const original=p!.holes;
    normalizeCoveredAllegroVoids(b);
    if (mode==="overlap" || mode==="inside") assert.equal(p!.holes,original,mode);
    else {
      const edges=p!.holes[0]!.slice(1);
      assert.equal(p!.sourceHoles,original);
      assert.deepEqual(edges.filter(e=>e.radiusMm===0.65).map(e=>e.cxMm),mode==="foreign"?[-1]:[-1,1]);
      assert.ok(edges.every(e=>e.isArc && !e.singleCircle));
      assert.equal(edges.length,mode==="foreign"?4:6);
    }
  }
});

test("带孔同网岛裁边时保留公共圆孔，相切则保留原窗",()=>{
  for(const y of [6,1,1.75,1.9]) {
    const b=notchBoard(),[p,q]=b.pours;
    b.etchAfterPadsByLayer=[true];
    p!.pts=[point(-5,-5),point(5,-5),point(5,5),point(-5,5),point(-5,-5)];
    p!.holes=[halves(2)];
    q!.pts=[point(-3,-1),point(-3,7),point(3,7),point(3,-1),point(-3,-1)];
    q!.holes=[disk(0.25).map(e=>({...e,yMm:e.yMm+y,cyMm:y}))];
    const original=p!.holes;
    normalizeCoveredAllegroVoids(b);
    if (y===6 || y===1) {
      assert.equal(p!.holes.length,y===1?2:1);
      if(y===1) assert.deepEqual(p!.holes[1],q!.holes[0]);
      assert.equal(p!.sourceHoles,original);
      assert.equal(p!.holes[0]!.slice(1).filter(e=>!e.isArc).length,1);
    } else assert.equal(p!.holes,original);
  }
});

test("同网岛贯穿复合孔时保留两个独立弓形，反向遍历与异网对照",()=>{
  for (const mode of ["normal","reverse","foreign","negative"]) {
    const b=notchBoard(),[p,q]=b.pours;
    b.etchAfterPadsByLayer=[true];
    p!.pts=[...box(6),point(-6,-6)];
    p!.holes=[halves(5)];
    // 上下边与两条半圆各有两处真交点，原点附近的横带是实铜。
    q!.pts=[point(-8,-3),point(-8,3),point(8,3),point(8,-3),point(-8,-3)];
    if (mode==="reverse") b.pours.reverse();
    if (mode==="negative") b.plotNegByLayer[0]=true;
    if (mode==="foreign") q!.netName="PWR";
    const base=p!.holes;
    normalizeCoveredAllegroVoids(b);
    if (mode==="foreign" || mode==="negative") {
      assert.equal(p!.holes,base);
      continue;
    }
    assert.equal(p!.sourceHoles,base);
    assert.equal(p!.holes.length,2);
    for (const h of p!.holes) {
      assert.deepEqual(h[0],h.at(-1));
      assert.equal(h.slice(1).filter(e=>!e.isArc).length,1);
      assert.ok(h.every(e=>Math.sign(e.yMm)===Math.sign(h[0]!.yMm)));
    }
    assert.deepEqual(p!.holes.map(h=>Math.sign(h[0]!.yMm)).sort(),[-1,1]);
  }
});

test("原生弧和剩余孔弧独立闭合，不用圆闪覆盖两条不同的到达边",()=>{
  const b=notchBoard(),[p,q]=b.pours;
  p!.holes=[disk(5.002)];
  const base=p!.holes;
  // 真交点落在直边内部，量化后与相邻的弧端重合。
  q!.pts=[point(-7,-7),point(-7,7),point(-4,7),point(-4,3),
    {...point(-4,-3),isArc:true,radiusMm:5},point(-4,-7),point(-7,-7)];
  // 同心支撑圆没有两个独立交点，不能用量化后的弧端证明双弧交叠。
  normalizeCoveredAllegroVoids(b);
  assert.equal(p!.holes,base);
  q!.pts[4]={...q!.pts[4]!,cxMm:1,radiusMm:Math.sqrt(34)};
  normalizeCoveredAllegroVoids(b);
  assert.equal(p!.sourceHoles,base);
  assert.deepEqual(p!.holes[0]!.map(e=>[e.xMm,e.yMm,e.radiusMm]),[[-4,3,5.002],[-4,-3,Math.sqrt(34)],[-4,3,5.002]]);
});

test("内切以正式纳米为准，内外各偏一纳米均不成立",()=>{
  const a=disk(5)[0]!, b=disk(4,1)[0]!;
  assert.ok(internallyTangent(a,b));
  assert.ok(!internallyTangent(a,a));
  for (const delta of [-1e-6,1e-6]) assert.ok(!internallyTangent(a,{...b,cxMm:b.cxMm+delta}));
});

/** 两个相交的静态面分别提供三条边与第四条边。另有圆孔被无孔岛的左边截去圆弓。 */
function closedNotchBoard() {
  // 圆心在实铜边外，圆周却穿过该边两次，用来区分按圆心判断和实际裁弧。
  const h=disk(0.8,-3.5).map(p=>({...p,yMm:p.yMm-1,cyMm:-1}));
  const b=fixture(h),[peer,owner]=b.pours;
  b.units={rawToMm:n=>n/10000} as AllegroBoard["units"];
  b.etchAfterPadsByLayer=[true];
  peer!.pts=[point(-10,-5),point(-1,-5),point(-1,8),point(-10,8),point(-10,-5)];
  owner!.pts=[point(-3,0),point(1,0),point(1,4),point(-3,4),point(-3,6),
    point(3,6),point(3,-2),point(-3,-2),point(-3,0)];
  return {b,owner:owner!,peer:peer!};
}

test("跨岛封口保持两份 BASE，直边裁掉旧圆孔的覆盖部分",()=>{
  for (const reverse of [false,true]) {
    const {b,owner,peer}=closedNotchBoard();
    if (reverse) {
      b.pours.reverse();
      owner.pts.reverse();
      peer.pts.reverse();
    }
    // 记录对象引用，确认裁孔与替换外环不会原地修改源几何。
    const before=owner.pts,holes=peer.holes;
    normalizeCoveredAllegroVoids(b);
    assert.equal(owner.sourceOuter,before);
    assert.equal(peer.sourceHoles,holes);
    assert.deepEqual(owner.sourceHoles,[]);
    assert.equal(owner.holes.length,1);
    const rect=owner.holes[0]!;
    assert.deepEqual(rect[0],rect.at(-1));
    assert.deepEqual(new Set(rect.map(p=>p.xMm)),new Set([-1,1]));
    assert.deepEqual(new Set(rect.map(p=>p.yMm)),new Set([0,4]));
    // 旧圆孔变为一弦一弧，不能只改外环而误擦后画的同网实铜。
    const cap=peer.holes[0]!;
    assert.equal(cap.length,3);
    assert.ok(cap.every(p=>p.xMm===-3));
    assert.equal(cap.slice(1).filter(p=>p.isArc).length,1);
  }
});

test("同网凹口按轴交换及任意起笔求解，开口端不要求等长",()=>{
  const {b,owner,peer}=closedNotchBoard();
  peer.holes=[disk(0.5,-7)];
  owner.pts[3]!.xMm=-4;
  owner.pts[4]!.xMm=-4;
  // 把起笔点放到凹口内部，让三条相关边跨过数组末尾。
  owner.pts=[...owner.pts.slice(2,-1),...owner.pts.slice(0,3)].map(q=>({...q}));
  for (const p of b.pours) {
    for (const ring of [p.pts,...p.holes]) for (const q of ring) {
      [q.xMm,q.yMm]=[q.yMm,q.xMm];
      [q.cxMm,q.cyMm]=[q.cyMm,q.cxMm];
    }
  }
  normalizeCoveredAllegroVoids(b);
  assert.equal(owner.holes.length,1);
  assert.deepEqual(new Set(owner.holes[0]!.map(p=>p.xMm)),new Set([0,4]));
});

test("异网、负片、相切、第三岛或无法裁剪的孔均不能改变凹口",()=>{
  for (const mode of ["foreign","negative","contact","island","ambiguous","dynamic","early"]) {
    const {b,owner,peer}=closedNotchBoard();
    if (mode==="foreign") peer.netName="POWER";
    if (mode==="negative") b.plotNegByLayer[0]=true;
    // 边正好止于角点，无法证明两端都贯穿，不能沿其延长线闭孔。
    if (mode==="contact") peer.pts[2]!.yMm=4;
    if (mode==="dynamic") owner.sourceBaseKey=80;
    if (mode==="early") b.etchAfterPadsByLayer=[false];
    if (mode==="island") b.pours.push({...owner,sourceKey:8,pts:[...box(.1),point(-.1,-.1)]});
    // 旧矩形孔与实铜边相交，当前裁剪只证明了圆孔情形，必须整体回退。
    if (mode==="ambiguous") peer.holes=[box(1).map(p=>({...p,xMm:p.xMm-3,yMm:p.yMm-1.5}))];
    const before=owner.pts;
    normalizeCoveredAllegroVoids(b);
    assert.equal(owner.pts,before,mode);
    assert.deepEqual(owner.holes,[],mode);
  }
});

test("后画同网岛截断长圆端盖时保留相交弧，异网、负片、带孔和不确定曝光保持原孔",()=>{
  for (const mode of ["cross","other","negative","perforated","early","duplicate","tangent"]) {
    const h=slot(); h.push({...h[0]!});
    const b=fixture(h),p=b.pours[0]!,s=b.pours[1]!;
    b.units={rawToMm:(v:number)=>v/1000} as AllegroBoard["units"];
    b.etchAfterPadsByLayer=[mode!=="early"];
    const x=mode==="tangent"?3:2.5;
    // 顺时针实铜的左半圆切过孔的右侧公切线和上端盖。
    s.pts=[point(x,-1),{...point(x,3),isArc:true,clockwise:true,cxMm:x,cyMm:1,radiusMm:2},
      point(6,3),point(6,-1),point(x,-1)];
    if (mode==="other") s.netName="PWR";
    if (mode==="negative") b.plotNegByLayer[0]=true;
    if (mode==="perforated") s.holes.push(box(0.2));
    if (mode==="duplicate") b.pours.push({...s,sourceKey:3});
    normalizeCoveredAllegroVoids(b);
    if (mode!=="cross") { assert.equal(p.holes[0],h,mode); continue; }
    assert.equal(p.sourceHoles?.[0],h);
    const path=p.holes[0]!;
    assert.equal(path.length,6);
    assert.ok(path.some(v=>v.isArc && v.cxMm===x && v.radiusMm===2 && !v.clockwise));
    assert.ok(path.some(v=>v.xMm===0.65 && Math.round(v.yMm*1000)===1760));
  }
});

test("整圆裁剪只排除严格相离的邻岛圆孔，外接框角部重叠不等于孔相交",()=>{
  // 两圆半径和 6.25，中心纵差 5，横差为 3.75 时严格外切。
  for (const reverse of [true,false]) for (const mode of ["apart","tangent","overlap","stroke","broken","rounding"]) {
    const b=notchBoard(), [owner,cover]=b.pours;
    const before=owner!.holes[0]!;
    const x=mode==="tangent"?3.75:mode==="overlap"?3.74:mode==="rounding"?3.7500001:4.5;
    const inner=disk(1.25,x).map(p=>({...p,yMm:p.yMm-5,cyMm:-5,widthMm:mode==="stroke"?0.01:0}));
    if (mode==="broken") inner[1]!.cxMm+=0.1;
    cover!.holes=[inner];
    if (reverse) b.pours.reverse();
    normalizeCoveredAllegroVoids(b);
    if (mode==="apart") {
      // 两交点和公共边按原生轮廓发布，原始孔仍归原来的 BASE。
      assert.equal(owner!.sourceHoles![0],before);
      assert.deepEqual(owner!.holes[0]!.map(p=>[p.xMm,p.yMm]),[[-4,-3],[-3,-3],[3,-3],[4,-3],[-4,-3]]);
    } else {
      assert.equal(owner!.holes[0],before,mode);
    }
    // 兄弟岛的孔也会由同网实铜单独归一。原始快照必须保留其归属。
    assert.equal((cover!.sourceHoles ?? cover!.holes)[0],inner);
  }
});

test("后画同网无孔岛共享同向源边时裁圆，共点、反向、近边和弧弦不合并",()=>{
  for (const mode of ["shared","reorder","point","reverse","offset","arc","split","vertical"]) {
    const b=notchBoard(),[owner,peer]=b.pours;
    b.etchAfterPadsByLayer=[true];
    // 无孔岛的底边从右向左，完整受原边约束，另两条有限直边切入圆内。
    owner!.pts=[point(-9,-7),point(-9,9),point(9,9),point(9,-7),point(7,-7),point(-7,-7),point(-9,-7)];
    if (mode==="reorder") b.pours.reverse();
    if (mode==="point") owner!.pts[4]!.yMm=-8;
    if (mode==="split" || mode==="vertical") owner!.pts.splice(4,2,point(4,-7),point(-3,-7));
    if (mode==="vertical") for (const poly of b.pours) for(const p of poly.pts)
      [p.xMm,p.yMm]=[-p.yMm,p.xMm];
    if (mode==="reverse") owner!.pts.reverse();
    if (mode==="offset") for (const p of owner!.pts) p.yMm-=0.001;
    if (mode==="arc") Object.assign(owner!.pts[5]!,{isArc:true,radiusMm:7,cyMm:-7,clockwise:true});
    const original=owner!.holes[0]!, points=peer!.pts;
    normalizeCoveredAllegroVoids(b);
    if (mode==="vertical") assert.equal(owner!.holes[0]!.length,5);
    else if (mode==="shared" || mode==="reorder" || mode==="split") {
      assert.equal(owner!.sourceHoles![0],original);
      assert.deepEqual(owner!.holes[0]!.map(p=>[p.xMm,p.yMm]),[[-4,-3],[-3,-3],[3,-3],[4,-3],[-4,-3]]);
    } else assert.equal(owner!.holes[0],original,mode);
    assert.equal(peer!.pts,points);
  }
});
