import assert from "node:assert/strict";
import test from "node:test";
import { makeSegLayout } from "../src/allegro/scanLayout.js";
import { AllegroUnits } from "../src/allegro/units.js";
import { scanBranches17, scanSegments17 } from "../src/allegro/trackScan17";
import { shapeNetLink } from "../src/allegro/polyScan.js";

test("ETCH SHAPE uses only its parent branch even when other words name valid networks", () => {
  const data = Buffer.alloc(80);
  const branches = new Map([[12, "SIGNAL"], [13, ""], [20, "GND"]]);
  // +8 can be the next branch. Neither the successor nor the bounds declare ownership.
  for (const offset of [8,64,68]) data.writeUInt32LE(20,offset);
  data.writeUInt32LE(12,12);
  assert.deepEqual(shapeNetLink(data,0,branches), { name: "SIGNAL", linked: true });
  data.writeUInt32LE(13,12);
  assert.deepEqual(shapeNetLink(data,0,branches), { name: "", linked: true });
  data.writeUInt32LE(14,12);
  assert.deepEqual(shapeNetLink(data,0,branches), { name: "", linked: false });
});

test("Allegro branch identity requires the complete record header", () => {
  const records = Buffer.alloc(128);
  const branchKey = 0x01010023;
  const wrongNetKey = 0x15a219b0;
  const netKey = 0x15a29fc8;
  // A payload can look like a BRANCH and reuse its key before the real record.
  records.writeUInt32LE(0x00002904, 0);
  records.writeUInt32LE(branchKey, 4);
  records.writeUInt32LE(wrongNetKey, 12);
  // The source branch header is 04 00 00 00; its owner is at +12.
  records.writeUInt32LE(0x00000004, 64);
  records.writeUInt32LE(branchKey, 68);
  records.writeUInt32LE(netKey, 76);
  const nets = new Map([[wrongNetKey, "SPI2_SCLK"], [netKey, "V3_3D"]]);
  assert.deepEqual(scanBranches17(records, nets), new Map([[branchKey, "V3_3D"]]));
});

test("17.2 imports only the declared PIN–SHAPE bridge even outside the placement box", () => {
  const data = Buffer.alloc(512);
  const put = (at: number, ...fields: number[]) =>
    fields.forEach((value,i) => data.writeUInt32LE(value,at+4*i));
  put(0,0x140400);
  put(64,0x060005,41,0,42,0x8020);
  put(100,43,0,0,44,0,45);
  put(144,0x060028,43,0,42);
  put(224,0x800c0032,44,0,42);
  // Both endpoint lists refer back to this TRACK. The island starts with
  // a contact record. Its other endpoint is independent of the island list.
  put(176,47);
  put(256,41);
  put(416,0x060009,47);
  put(444,88,99,0,43,41);
  // The declared segment has positive width but is below the byte scan limit.
  put(320,0x15,45,41,41,0,0,10,1000,500,3000,500);
  // The detached segment names the same parent and lies inside the box.
  put(368,0x15,46,41,41,0,0,30,5,5,25,5);
  const box = { xMin:0,yMin:0,xMax:50,yMax:50,coreXMin:0,coreYMin:0,
    coreXMax:50,coreYMax:50,fromPlace:true };
  const read = () => scanSegments17(data,new Map([[41,0]]),new Map([[41,"N"]]),
    box,makeSegLayout(false),new AllegroUnits(3,1000));
  for (const pair of [[43,44],[44,43]] as const) {
    put(100,pair[0]); put(112,pair[1]);
    assert.deepEqual(read().map(s => [s.sourceKey,s.widthMm,s.netName]),[[45,0.01,"N"]]);
  }
  // Only CONTACT shifts in 25.1. The obsolete position proves no connection.
  put(0,0x160100);
  assert.deepEqual(read().map(s => s.sourceKey),[46]);
  put(444,0,88,99,0,43,41);
  assert.deepEqual(read().map(s => s.sourceKey),[45]);
  put(464,47); // A cycle cannot grant special width handling.
  assert.deepEqual(read().map(s => s.sourceKey),[46]);
  put(0,0x140400);
  put(444,88,99,0,43,41,0);
  // Contact reached from both ends of the same island: require one successor.
  put(444,43,41);
  assert.deepEqual(read().map(s => s.sourceKey),[45]);
  put(448,99);
  assert.deepEqual(read().map(s => s.sourceKey),[46]);
  put(444,88,99);
  // Missing reverse link, foreign owner, cycles after the requested TRACK,
  // duplicate contact or cross-type collision revoke special bridge handling.
  for (const [at,value] of [[176,0],[256,0],[416,0x060209],[456,55],[460,0],[460,47],
                           [104,41],[116,47],[420,41]] as const) {
    const old = data.readUInt32LE(at);
    put(at,value);
    assert.deepEqual(read().map(s => s.sourceKey),[46],String(at));
    put(at,old);
  }
  put(464,0x060009,47);
  assert.deepEqual(read().map(s => s.sourceKey),[46]);
  put(464,0,0);
  // An unowned TRACK, wrong branch, different layer or broken tail proves nothing.
  for (const [at,value] of [[80,0],[236,88],[144,0x01060028],[328,99],[120,0]] as const) {
    const previous = data.readUInt32LE(at);
    put(at,value);
    assert.deepEqual(read().map(s => s.sourceKey),[46]);
    put(at,previous);
  }
});

test("17.2 follows TRACK head and next keys without moving other paths", () => {
  const data = Buffer.alloc(512);
  const put = (at: number, ...fields: number[]) =>
    fields.forEach((value,i) => data.writeUInt32LE(value,at+4*i));
  put(0,0x140400);
  put(64,0x060005,100,0,33);
  put(120,53);
  // The tail occurs first in the file. A second TRACK is interleaved.
  put(144,0x060005,101,0,33);
  put(200,11);
  put(224,0x15,12,100,100,0,0,60,200,300,500,300);
  put(288,0x17,11,101,101,0,0,60,500,300,500,400);
  put(352,0x15,53,12,100,0,0,40,100,300,200,300);
  const box = { xMin:0,yMin:0,xMax:800,yMax:800,coreXMin:0,coreYMin:0,
    coreXMax:800,coreYMax:800,fromPlace:true };
  const read = () => scanSegments17(data,new Map([[100,0],[101,0]]),new Map(),
    box,makeSegLayout(false),new AllegroUnits(3,1000)).map(s => s.sourceKey);
  assert.deepEqual(read(),[53,11,12]);
  // A cycle, missing record, early terminator or discontinuity leaves all
  // original slots intact, even when endpoints appear to suggest a join.
  for (const [at,value] of [[232,53],[360,77],[360,100],[236,101],[388,230],[120,0]] as const) {
    const old = data.readUInt32LE(at);
    put(at,value);
    assert.deepEqual(read(),[12,11,53],String(at));
    put(at,old);
  }
});
