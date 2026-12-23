import assert from "node:assert/strict";
import test from "node:test";
import { rectClearIndex } from "../src/export/gerbvRectClear";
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
