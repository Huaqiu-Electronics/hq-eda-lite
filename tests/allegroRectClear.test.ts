import assert from "node:assert/strict";
import test from "node:test";
import { rectClearIndex } from "../src/export/gerbvRectClear";
import { isOutlineOffset } from "../src/export/gerbvPourApertures";
import type { SegInput } from "../src/export/geomSample";

function box(l:number,b:number,r:number,t:number):SegInput[] {
  const pts = [[l,b],[r,b],[r,t],[l,t]];
  return pts.map(([x1,y1],i) => {
    const [x2,y2] = pts[(i+1)%4]!;
    return {st:1,x1,y1,x2,y2};
  });
}
const island = (ring:SegInput[],netId="1",lid=0) => ({netId,lid,outers:[ring]});
const rect=box(0,0,5,3), owner=island(box(-9,-9,9,9)), shared=island(box(-1,3,7,7));

test("矩形开窗只跨过相离外环，停在同层同网的完整共边处",()=>{
  const far=island(box(7,-3,9,5),"2");
  for(const touch of [shared,island(box(-1,-4,7,0)),island(box(5,-1,7,4)),island(box(-3,-1,0,4))])
    assert.equal(rectClearIndex(rect,[owner,far,touch,far],0),2);
  assert.equal(rectClearIndex(rect,[owner,island(rect,"2",1),shared],0),2);
});

test("相切、异网、跨入开窗、包围及弧支撑圆相交都保留原曝光位置",()=>{
  const arc=box(-1,4,7,7);
  Object.assign(arc[0]!,{st:2,cx:3,cy:4,rad:4});
  for(const block of [owner,island(arc),island(box(0,3,5,5)),island(box(1,1,3,5)),
    island(box(-1,0,7,6)),island(box(-1,3,7,7),"2")])
    assert.equal(rectClearIndex(rect,[owner,block,shared],0),0);
  assert.equal(rectClearIndex(rect,[owner,shared,owner],0),1);
});

test("板框等距外扩保留四条原边，与起点、方向和绝对尺寸无关",()=>{
  const frame = {minX:-12,minY:13,maxX:55,maxY:38};
  for (const d of [1, 100, 730005]) {
    const ring = box(-12-d,13-d,55+d,38+d);
    ring.push(ring.shift()!);
    assert.ok(isOutlineOffset(ring,frame));
    const reversed = ring.reverse().map(({x1,y1,x2,y2,st})=>({x1:x2,y1:y2,x2:x1,y2:y1,st}));
    assert.ok(isOutlineOffset(reversed,frame));
  }
});

test("同心不等距、偏移一 DBU、边相切、开链和曲边都不能证明板框外扩",()=>{
  const frame = {minX:0,minY:0,maxX:50,maxY:30};
  const gap = box(-4,-4,54,34), arc = box(-4,-4,54,34);
  gap[0]!.x2--;
  arc[1]!.st=2;
  // 即使四角的外包不变，也必须核对真实边型与端点连接。
  for (const edges of [box(-4,-3,54,33),box(-4,-4,55,34),box(0,0,50,30),
    box(1,1,49,29),gap,arc]) assert.equal(isOutlineOffset(edges,frame),false);
});
