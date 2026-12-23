import assert from "node:assert/strict";
import test from "node:test";
import { etchRectangle } from "../src/allegro/polyScan.js";
import { AllegroUnits } from "../src/allegro/units.js";
import { mmToStore } from "../src/allegro/layers.js";
import { walkSegRing, type SegNode } from "../src/allegro/scanRing.js";

test("native arc centers retain half-DBU ties on both axes", () => {
  // 1.25 个原始单位为 317.5 nm。先把比例约成浮点数会得到 317.499…。
  const units = new AllegroUnits(1,100);
  const arc: SegNode = {
    next: 81, parent: 81, sx: 1, sy: 0, ex: 0, ey: 1, width: 0, fileOff: 0,
    isArc: true, clockwise: true, exactRadius: true, centerX: 1.25, centerY: 1.25,
    radiusMm: units.rawToMm(Math.hypot(0.25,1.25)),
  };
  const end = walkSegRing(11,81,new Map([[11,[arc]]]),units)!.arcs[1]!;
  assert.deepEqual([mmToStore(end.cxMm),mmToStore(end.cyMm)],[318,318]);
  assert.equal(end.radiusMm,arc.radiusMm);
  assert.equal(end.clockwise,true);
});

test("ETCH FRECT uses the first corner as anchor, including for negative angles", () => {
  const units = new AllegroUnits(3,1000);
  const data = Buffer.alloc(60);
  [1000,2000,4000,3000].forEach((v,i) => data.writeInt32LE(v,28+i*4));
  for (const [turn,x,y] of [[0,4,3],[90000,0,5],[180000,-2,1],[-90000,2,-1]] as const) {
    data.writeInt32LE(turn,56);
    const ring = etchRectangle(data,0,units,true)!;
    assert.deepEqual(ring[0],ring[4]);
    assert.deepEqual([ring[0]!.xMm,ring[0]!.yMm],[1,2]);
    assert.deepEqual([ring[2]!.xMm,ring[2]!.yMm],[x,y]);
  }
  // 16.x requires the full angle field. Other layouts do not read this slot.
  assert.equal(etchRectangle(data.subarray(0,59),0,units,true),undefined);
  assert.equal(etchRectangle(data,0,units,false)![2]!.xMm,4);
  data.writeInt32LE(1000,36);
  assert.equal(etchRectangle(data,0,units,true),undefined);
});
