import test from "node:test";
import assert from "node:assert/strict";
import { expandPullback, oneCycle, wholeCircle } from "../src/altium/planePullback";
import { barcodePlotter } from "../src/export/gerbvBarcode";
import { auToMmTrack } from "../src/altium/util";

type Point = [number, number];
const pts: Point[] = [[1000,0],[0,1000],[-1000,0],[0,-1000]];
const ring = pts.map((p,i) => ({p, kind:1, cx:0, cy:0, r:1000, sa:i*90, ea:(i+1)*90 % 360}));
function edges(points: Point[]) {
  const result = new Map<string,[string,string]>();
  for (const [i,p] of points.entries()) {
    const a = String(p), b = String(points[(i+1)%points.length]);
    result.set([a,b].sort().join("/"),[a,b]);
  }
  return result;
}

test("整圆证据需要全部旧边及无缺口的解析角区间", () => {
  const vertices: Point[] = [[1414,0],[0,1414],[-1414,0],[0,-1414]];
  const cache = edges(vertices);
  assert.ok(wholeCircle(ring,cache));
  assert.ok(!wholeCircle(ring.slice(1),cache));
  assert.ok(!wholeCircle(ring,edges([[1413,0],...vertices.slice(1)])));
  assert.ok(!wholeCircle(ring,edges(pts)));
  assert.ok(oneCycle(cache));
  assert.ok(!oneCycle(new Map([...cache, ...edges(pts)])));
  cache.delete(cache.keys().next().value!);
  assert.ok(!oneCycle(cache));
});

test("镜像挖槽仍取外切半径，缺失分辨率或端点冲突时拒绝展开", () => {
  const a = expandPullback(ring,10)!;
  const reversed = ring.map((v,i) => ({...v,p:pts[(i+1)%4]!})).reverse();
  const b = expandPullback(reversed,10)!;
  assert.deepEqual(a,b.reverse());
  assert.deepEqual(a.slice(0,3),[[1000,0],[1000,98],[961,291]]);
  assert.equal(expandPullback(ring,0),undefined);
  assert.equal(expandPullback([{...ring[0]!, p:[0,0]},...ring.slice(1)],10),undefined);
});

test("条码按完整的图纸双轴原点投影，缺轴时不猜原点", () => {
  const rows = [{key:"gerber_grid_nm",value:"254"},{key:"altium_sheet_x_mm",value:"1.1"}];
  const proj = {rows: () => rows} as Parameters<typeof barcodePlotter>[0];
  const origin = {x:12345,y:-67890};
  assert.equal(barcodePlotter(proj, origin),undefined);
  rows.push({key:"altium_sheet_y_mm",value:"2.2"});
  const apply = barcodePlotter(proj,origin)!;
  assert.deepEqual(apply((origin.x+1055)*0.00000254,(origin.y-1045)*0.00000254),
    [1.1+auToMmTrack(1055,254),2.2+auToMmTrack(-1045,254)]);
});
