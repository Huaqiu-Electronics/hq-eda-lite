import assert from "node:assert/strict";
import test from "node:test";
import { scanBranches17 } from "../src/allegro/trackScan17";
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
