import assert from "node:assert/strict";
import test from "node:test";
import { GERBER_EXPORT_PROFILES } from "../src/export/gerberExportProfile";
import { allegroCircleHole, planeFlashFromHole } from "../src/export/gerbvPourApertures";
import type { SegInput } from "../src/export/geomSample";

const exportProfile = GERBER_EXPORT_PROFILES.allegro;
const context = {exportProfile, sampleOpts:exportProfile.sample};

// 在非零圆心处分割圆，覆盖跨轴、半圆和首尾连接方向。
function ring(n:number, rad:number, cw=false):SegInput[] {
  const points = Array.from({length:n},(_,i)=>{
    const angle = (cw ? -1 : 1) * 2 * Math.PI * i/n;
    return [41+Math.round(rad*Math.cos(angle)), -29+Math.round(rad*Math.sin(angle))];
  });
  return points.map(([x1,y1],i)=>{
    const [x2,y2] = points[(i+1)%n]!;
    return {st:2,cx:41,cy:-29,x1,y1,x2,y2,rad,cw};
  });
}

test("完整同向弧环不受段数、起点、方向或孔径限制",()=>{
  for (const [n,r] of [[2,20],[3,432308],[16,8000000]]) {
    for (const cw of [false,true]) {
      const edges = ring(n,r,cw);
      edges.push(edges.shift()!);
      assert.deepEqual(planeFlashFromHole(edges,context),
        {x:41/1e6,y:-29/1e6,w:2*r/1e6,h:2*r/1e6,shape:"circle"});
    }
  }
});

test("热桥窄缺口不能被相同支撑圆或接近整圆的面积吞掉",()=>{
  const edges = ring(4,1000000);
  // 最后一段止于 +X 轴下方，窄桥的两条直边接回起点。
  const last = edges[3]!, { x2, y2 } = last;
  last.y2 -= 1000;
  last.x2 -= 1;
  const tip = {x: x2-200000, y:y2-500};
  edges.push({st:1,x1:last.x2,y1:last.y2,x2:tip.x,y2:tip.y},
             {st:1,x1:tip.x,y1:tip.y,x2,y2});
  assert.equal(planeFlashFromHole(edges,context),null);
});

test("排除折返、断口、零角、不同支撑圆和重复绕行",()=>{
  for (const change of [{cw:true},{cx:42},{rad:999999},{x2:42},{st:1}]) {
    const edges = ring(4,1000000);
    Object.assign(edges[0]!,change);
    assert.equal(planeFlashFromHole(edges,context),null);
  }
  // 每条弧都同向，首尾也闭合，仍须区分整周和多周。
  for (const cw of [false,true]) {
    const edges = ring(3,1000000,cw);
    assert.equal(allegroCircleHole([...edges,...edges]),null);
    edges[1]!.x1=edges[0]!.x2=edges[0]!.x1;
    edges[1]!.y1=edges[0]!.y2=edges[0]!.y1;
    assert.equal(allegroCircleHole(edges),null);
  }
});

test("正式双半圆保留两个有向区域段，同时保持解析孔内判断",()=>{
  for (const cw of [false,true]) {
    // 有向扫角来自 copper_pour_segment，两个方向都要保留独立的半圆。
    const arcs=ring(2,1905000,cw).map(e=>({...e,sweepAngleDeg:cw?-180:180}));
    assert.equal(planeFlashFromHole(arcs,context),null);
    assert.equal(allegroCircleHole(arcs)?.w,3.81);
    // 同心同半径的原生整周 VOID 拆成三个 120° 计算段，仍应能生成闪盘。
    const full=ring(3,1905000,cw).map(e=>({...e,sweepAngleDeg:cw?-120:120}));
    assert.equal(planeFlashFromHole(full,context)?.w,3.81);
  }
});
