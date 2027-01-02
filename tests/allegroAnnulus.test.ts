import assert from "node:assert/strict";
import test from "node:test";
import { readPadGeom17 } from "../src/allegro/padGeom17";
import { AllegroUnits } from "../src/allegro/units";
import { emitAnnularPad } from "../src/export/gerbvPadRegion";
import type { GerbvImage } from "../src/export/gerbvNative";

test("17.2 Donut uses the Z1 diameter and stores two independent directed circles", () => {
  const data = Buffer.alloc(2560), start = 256;
  data.writeUInt32LE(0x140400);
  data.writeUInt32LE(0x1c, start);
  data.writeUInt32LE(3, start + 44);
  // 此记录每毫米 10000 格。FIG 25 的 X/Y 是外径，Z1 给出内径。
  const slot = start + 0x3fc;
  data.writeUInt32LE(25, slot);
  data.writeUInt32LE(40000, slot + 8);
  data.writeUInt32LE(40000, slot + 12);
  data.writeUInt32LE(26000, slot + 16);
  const read = () => readPadGeom17(data, start, new AllegroUnits(3, 10000), 3, new Map())!.layers[0]!;
  const layer = read();
  assert.equal(layer.sourceFigType, 25);
  // 镜像前外环逆时针、孔环顺时针，逐象限核验起点和方向。
  for (const [circle, r, cw] of [[layer.outline, 2, false], [layer.holeOutline!, 1.3, true]] as const) {
    assert.equal(circle.length, 4);
    assert.ok(circle.every(p => p.isArc && p.radiusMm === r && p.clockwise === cw));
    assert.deepEqual(circle.map(p => [p.xMm, p.yMm]), [[r,0],[0,cw?-r:r],[-r,0],[0,cw?r:-r]]);
  }
  data.writeUInt32LE(40000, slot + 16);
  assert.equal(read().holeOutline, undefined);
});

test("annulus emits a single aperture and rejects broken or displaced hole arcs", () => {
  function ring(rad: number, cw: boolean) {
    const y = cw ? -rad : rad;
    const p = [[rad,0],[0,y],[-rad,0],[0,-y]];
    return p.map(([x1,y1], seq) => {
      const [x2,y2] = p[(seq + 1) % 4]!;
      return { st:2, cx:0, cy:0, seq, x1,y1,x2,y2,rad,cw };
    });
  }
  const calls: number[][] = [];
  const img = { addFlashAnnulus: (...args: number[]) => calls.push(args) } as unknown as GerbvImage;
  // 工程端用纳米半径，写出端用毫米直径。镜像后的整环仍只闪一次。
  const pad = { x: -4000000, y: 2400000, angle: 90, mirrored: true,
    customSegments: ring(2000000,true), customHoleSegments: ring(800000,false) };
  emitAnnularPad(img, pad);
  assert.deepEqual(calls, [[-4, 2.4, 4, 1.6]]);
  // 圆心只偏一个工程单位也必须拒绝，不能静默丢孔或按容差补圆。
  pad.customHoleSegments[0]!.cx++;
  assert.throws(() => emitAnnularPad(img, pad));
  pad.customHoleSegments = ring(800000,false).slice(1);
  assert.throws(() => emitAnnularPad(img, pad));
  assert.equal(calls.length,1);
});
